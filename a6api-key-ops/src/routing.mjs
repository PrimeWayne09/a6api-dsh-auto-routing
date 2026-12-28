import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { loadCredentials } from './credentials.mjs';
import { ControlError, controlRequest } from './control.mjs';
import { appendJsonl, ensureDir, nowIso, readJson, writeJson, writeText } from './util.mjs';

const EPS = 1e-9;
const METRIC_TOL = 1e-12;

function completeSubject(subject, taskIds) {
  return Boolean(subject && subject.status === 'ok' && taskIds.every((id) => subject.tasks?.[id]?.ok && Number.isFinite(subject.tasks[id].value)));
}

function compareDay(evidence, challengerId) {
  const tasks = (evidence.tasks || []).map((t) => t.id);
  if (!tasks.length) return { ok: false, reason: 'no_tasks' };
  const incumbent = (evidence.candidates || []).filter((c) => (evidence.target?.incumbentChannels || []).includes(c.channelId));
  const active = incumbent.filter((c) => completeSubject(c, tasks));
  if (!active.length) return { ok: false, reason: 'incumbent_not_fully_evaluated' };
  const challenger = (evidence.candidates || []).find((c) => c.channelId === challengerId);
  if (!completeSubject(challenger, tasks)) return { ok: false, reason: 'challenger_not_fully_evaluated' };
  if (challenger.priceQualified !== true) return { ok: false, reason: 'challenger_over_budget' };
  const baseline = {};
  for (const id of tasks) baseline[id] = Math.max(...active.map((c) => c.tasks[id].value));
  const challengerValues = Object.fromEntries(tasks.map((x) => [x, challenger.tasks[x].value]));
  let strictlyBetter = false;
  for (const id of tasks) {
    const v = challenger.tasks[id].value;
    if (v + METRIC_TOL < baseline[id]) return { ok: false, reason: `regressed:${id}`, baseline, challenger: challengerValues };
    if (v > baseline[id] + METRIC_TOL) strictlyBetter = true;
  }
  if (!strictlyBetter) return { ok: false, reason: 'not_strictly_better', baseline };
  return { ok: true, reason: 'dominates_or_ties_all_and_better_one', baseline, challenger: challengerValues };
}

/**
 * Strict, conservative policy chosen by the user:
 * two consecutive independent days; challenger no worse than every active incumbent on every
 * official upstream metric, strictly better on at least one; still inside the price budget.
 */
export function decideRouteSwitch({ target, histories, today }) {
  const days = [...histories].filter((x) => x?.mode === 'route-evaluation' && x.target?.tokenId === target.tokenId && x.target?.model === target.model).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latest = days.find((x) => x.date === today);
  if (!latest) return { action: 'HOLD', reason: 'NO_EVIDENCE_TODAY', date: today, qualified: [] };
  const previousDate = new Date(`${today}T00:00:00Z`); previousDate.setUTCDate(previousDate.getUTCDate() - 1);
  const prevDate = previousDate.toISOString().slice(0, 10);
  const previous = days.find((x) => x.date === prevDate);
  if (!previous) return { action: 'HOLD', reason: 'NEED_TWO_CONSECUTIVE_DAYS', date: today, previousDate: prevDate, qualified: [] };
  const challengers = latest.target?.challengerChannels || [];
  const qualified = [];
  const rejected = [];
  for (const channelId of challengers) {
    const todayResult = compareDay(latest, channelId);
    const previousResult = compareDay(previous, channelId);
    const c = (latest.candidates || []).find((x) => x.channelId === channelId);
    if (todayResult.ok && previousResult.ok) qualified.push({ channelId, pricePer100mCny: c.pricePer100mCny ?? null, today: todayResult, previous: previousResult });
    else rejected.push({ channelId, today: todayResult.reason, previous: previousResult.reason });
  }
  qualified.sort((a, b) => (a.pricePer100mCny ?? Infinity) - (b.pricePer100mCny ?? Infinity) || a.channelId - b.channelId);
  if (!qualified.length) return { action: 'HOLD', reason: 'NO_CHALLENGER_PASSED', date: today, previousDate: prevDate, qualified, rejected };
  return { action: 'SWITCH', reason: 'TWO_DAY_NON_REGRESSION', date: today, previousDate: prevDate, selected: qualified[0], qualified, rejected };
}

export function loadRouteHistories(config, target) {
  const root = path.join(config.paths.runs, 'upstream');
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(`route-${target.tokenId}-`)) continue;
    const s = readJson(path.join(root, name, 'summary.json'), null);
    if (s?.mode === 'route-evaluation') out.push(s);
  }
  return out;
}

export function buildRoutingMarkdown({ decision, target, inventory, histories, action }) {
  const L = [];
  L.push(`# A6API 自动切流审计 — ${decision.date}`);
  L.push('');
  L.push(`对象：令牌 #${target.tokenId} / \`${target.model}\`；账户：\`${inventory?.account?.displayName || inventory?.account?.id || '—'}\`。`);
  L.push('');
  L.push(`**结论：${decision.action === 'SWITCH' ? `满足切换条件 → #${decision.selected.channelId}` : `保持原路由（${decision.reason}）`}**`);
  L.push('');
  if (decision.reason === 'NEED_TWO_CONSECUTIVE_DAYS') L.push(`今日已有上游证据，但缺少 ${decision.previousDate} 的独立证据；不会仅凭一天成绩切换。`);
  if (decision.reason === 'NO_EVIDENCE_TODAY') L.push('今天尚无该对象的官方上游评测证据，保持原路由。');
  if (decision.rejected?.length) L.push(`未通过候选：${decision.rejected.map((x) => `#${x.channelId}（今日 ${x.today}；前一日 ${x.previous}）`).join('；')}。`);
  L.push('');
  L.push('规则：挑战渠道必须连续两个独立日，在所有已跑官方上游指标上不低于所有可用的现役渠道，且至少一项严格更高；价格仍须符合预算。任何失败、缺失或指标退化都保持原路由。');
  L.push('');
  if (decision.qualified?.length) {
    L.push('| 通过候选 | 价格预测/亿 | 今日严格胜出项 | 前一日严格胜出项 |'); L.push('|---:|---:|---|---|');
    for (const q of decision.qualified) L.push(`| #${q.channelId} | ${q.pricePer100mCny ?? '—'} | ${Object.keys(q.today.baseline || {}).filter((k) => q.today.challenger[k] > q.today.baseline[k] + METRIC_TOL).join(', ')} | ${Object.keys(q.previous.baseline || {}).filter((k) => q.previous.challenger[k] > q.previous.baseline[k] + METRIC_TOL).join(', ')} |`);
    L.push('');
  }
  if (action) {
    L.push('## 执行结果'); L.push('');
    L.push(`- 状态：\`${action.status}\`；${action.message || ''}`);
    if (action.previousChannelId != null) L.push(`- 切换前固定：#${action.previousChannelId}；切换后：#${action.channelId}。`);
    L.push('');
  }
  L.push('说明：这里的分数是上游官方任务的每日小样本实测值，不是完整官方成绩；没有证据或样本不足时不会切流。');
  L.push('');
  return L.join('\n');
}

export function writeRoutingReport(config, payload, suffix = 'routing-latest') {
  ensureDir(config.paths.reports);
  writeJson(path.join(config.paths.reports, `${suffix}.json`), payload);
  const md = buildRoutingMarkdown(payload);
  writeText(path.join(config.paths.reports, `${suffix}.md`), md);
  return md;
}

async function readPins(config, creds, target) {
  const pins = await controlRequest(config, creds, 'GET', '/api/marketplace/pins', { query: { token_id: target.tokenId, model: target.model } });
  return (Array.isArray(pins) ? pins : []).filter((p) => p.token_id === target.tokenId && p.model_name === target.model);
}

async function pin(config, creds, target, channelId, fallback) {
  return controlRequest(config, creds, 'POST', '/api/marketplace/pin', { body: { token_id: target.tokenId, model_name: target.model, channel_id: channelId, fallback_to_smart_routing: fallback !== false } });
}

/** Execute only an already-proven decision. Re-reads control state, verifies, and rolls back on failed readback. */
export async function applyRouteDecision({ config = loadConfig(), creds = loadCredentials(), target, decision }) {
  if (decision.action !== 'SWITCH') return { status: 'NO_CHANGE', message: '规则未满足，不写入控制面。' };
  const channelId = decision.selected.channelId;
  const fallback = target.fallbackToSmartRouting !== false;
  const before = await readPins(config, creds, target);
  const previous = before.find((p) => p.route_effective && p.status === 'active') || null;
  if (previous?.channel_id === channelId) return { status: 'ALREADY_ACTIVE', channelId, message: '目标渠道已是生效固定，无需写入。' };
  const record = { at: nowIso(), tokenId: target.tokenId, model: target.model, action: 'pin', from: previous?.channel_id ?? null, to: channelId, decision };
  try {
    await pin(config, creds, target, channelId, fallback);
    const after = await readPins(config, creds, target);
    const now = after.find((p) => p.channel_id === channelId);
    if (!now || now.status !== 'active' || now.route_effective !== true) {
      // Roll back to the exact prior pin, or remove the newly created pin if there was none.
      try {
        if (previous) await pin(config, creds, target, previous.channel_id, previous.fallback_to_smart_routing !== false);
        else await controlRequest(config, creds, 'POST', '/api/marketplace/unpin', { body: { token_id: target.tokenId, model_name: target.model, channel_id: channelId } });
      } catch (rollbackErr) { record.rollbackError = String(rollbackErr?.message || rollbackErr).slice(0, 200); }
      record.status = 'ROLLED_BACK'; record.message = '写入后回读未生效，已尝试恢复原固定。';
    } else { record.status = 'APPLIED'; record.channelId = channelId; record.message = `已固定 #${channelId} 并回读确认 active / route_effective。`; }
  } catch (err) {
    record.status = 'FAILED'; record.message = String(err?.message || err).slice(0, 240);
    // A timeout may hide a committed write; reconcile and restore the previous effective route.
    try {
      const after = await readPins(config, creds, target);
      const now = after.find((p) => p.channel_id === channelId && p.status === 'active' && p.route_effective === true);
      if (now) {
        if (previous) await pin(config, creds, target, previous.channel_id, previous.fallback_to_smart_routing !== false);
        else await controlRequest(config, creds, 'POST', '/api/marketplace/unpin', { body: { token_id: target.tokenId, model_name: target.model, channel_id: channelId } });
        record.status = 'ROLLED_BACK'; record.message += '；回读发现写入已生效，已恢复原固定。';
      }
    } catch (rollbackErr) { record.rollbackError = String(rollbackErr?.message || rollbackErr).slice(0, 200); }
  }
  record.previousChannelId = previous?.channel_id ?? null;
  appendJsonl(path.join(config.paths.state, 'route-actions.jsonl'), record);
  return record;
}
