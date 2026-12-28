import path from 'node:path';
import { loadConfig } from './config.mjs';
import { loadCredentials } from './credentials.mjs';
import { controlRequest, fetchControlInventory, refreshControlInventory } from './control.mjs';
import { fetchMarketSnapshot, fetchStatus } from './market.mjs';
import { annotateCandidate } from './screening.mjs';
import { safePriceCheck } from './pricing.mjs';
import { appendJsonl, ensureDir, localDate, nowIso, round, writeJson, writeText } from './util.mjs';
import { loadQualityRegistry, planQualityGate, saveQualityRegistry } from './quality-gate.mjs';

const DEFAULT_CHANNEL_QUALITY = Object.freeze({
  minSuccess24hRaw: 9800,
  minSuccess7dRaw: 9700,
  maxAvgTtftMs24h: 3000,
  minCalls24h: 1000,
  speedReferenceMs: 1500,
  weights: Object.freeze({ reliability: 0.5, speed: 0.25, cost: 0.25 }),
  note: '渠道健康综合分仅用于运营选路，不是官方模型智能/智商评测：可靠性取 24h 与 7d 滚动成功率中较差的一窗，速度看 24h 平均 TTFT，成本看目标价与预测主价之比。慢渠道（TTFT 超上限或缺失）和低成功率/小样本渠道直接排除，综合分不替代预算硬门槛或官方质量认证。',
});

/** Effective channel-health policy. Missing config falls back to the shipped defaults in config/default.json. */
export function resolveChannelQuality(config) {
  const raw = config?.routingGuard?.channelQuality;
  const pick = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const d = DEFAULT_CHANNEL_QUALITY;
  if (!raw || typeof raw !== 'object') return { ...d, weights: { ...d.weights } };
  return {
    minSuccess24hRaw: pick(raw.minSuccess24hRaw, d.minSuccess24hRaw),
    minSuccess7dRaw: pick(raw.minSuccess7dRaw, d.minSuccess7dRaw),
    maxAvgTtftMs24h: pick(raw.maxAvgTtftMs24h, d.maxAvgTtftMs24h),
    minCalls24h: pick(raw.minCalls24h, d.minCalls24h),
    speedReferenceMs: pick(raw.speedReferenceMs, d.speedReferenceMs),
    weights: {
      reliability: pick(raw.weights?.reliability, d.weights.reliability),
      speed: pick(raw.weights?.speed, d.weights.speed),
      cost: pick(raw.weights?.cost, d.weights.cost),
    },
    note: typeof raw.note === 'string' && raw.note ? raw.note : d.note,
  };
}

/**
 * Operational channel-health composite (0–100) for one budget-qualified, annotated candidate.
 * Returns null when ANY hard health filter fails. Missing, non-finite, zero or negative TTFT
 * fails closed (as do missing/too-low success or call samples). This is routing health only,
 * not an official model-intelligence score.
 */
export function scoreChannelQuality(c, config) {
  const q = resolveChannelQuality(config);
  const { successRate24hRaw, successRate7dRaw, avgTtftMs24h, calls24h } = c || {};
  if (!Number.isFinite(successRate24hRaw) || !Number.isFinite(successRate7dRaw)) return null;
  if (successRate24hRaw < q.minSuccess24hRaw || successRate7dRaw < q.minSuccess7dRaw) return null;
  if (!Number.isFinite(avgTtftMs24h) || avgTtftMs24h <= 0 || avgTtftMs24h > q.maxAvgTtftMs24h) return null;
  if (!Number.isFinite(calls24h) || calls24h < q.minCalls24h) return null;
  const primary = c.forecast?.primaryPer100mCny;
  const target = Number(config?.budget?.targetCostPer100mCny);
  if (!Number.isFinite(primary) || primary <= 0 || !Number.isFinite(target) || target <= 0) return null;
  const reliabilityPct = Math.min(successRate24hRaw, successRate7dRaw) / 100;
  const speed = 100 * Math.min(1, q.speedReferenceMs / avgTtftMs24h);
  const cost = 100 * Math.min(1, target / primary);
  const score = q.weights.reliability * reliabilityPct + q.weights.speed * speed + q.weights.cost * cost;
  const channelQualityScore = round(score, 3);
  if (!Number.isFinite(channelQualityScore)) return null;
  return {
    channelQualityScore, reliabilityPct, avgTtftMs24h, calls24h, successRate24hRaw, successRate7dRaw,
  };
}

/**
 * Budget is the hard constraint; quality/availability and concurrency are secondary.
 * Rank only active, stable, per-token USD listings whose zero-cache AND peak forecast
 * are within the hard cap. Budget never gets traded away: among those survivors, exclude
 * slow, low-success and thin-sample channels, then rank by the operational health composite
 * (reliability/speed/cost, descending score). Ties: lower primary price, higher worst-window
 * success, higher 24h calls, lower channelId.
 * Pick at most one channel per supplier first to diversify concurrency capacity,
 * then fill remaining slots from the same score-ordered list.
 */
export function rankBudgetChannels({ snapshot, model, exchangeRate, config }) {
  const profile = { outputShare: config.usageProfile.outputShare, cacheHitShare: 0 };
  const cap = Number(config.budget.maxCostPer100mCny);
  const maxChannels = Math.max(1, Number(config.routingGuard?.maxChannelsPerPool ?? 5));
  const budgetEligible = (snapshot?.rows || [])
    .filter((r) => r.model === model && r.listingAvailability === 1 && !r.supplierDisabled && !r.userDisabled && r.chargeType === 'per_token' && r.currency === 'USD' && r.unit === 'per_1m_tokens' && safePriceCheck(r))
    .map((row) => annotateCandidate(row, { exchangeRate, profile, budget: config.budget, config }))
    .filter((c) => c.metadataStable && c.priceQualified && c.forecast.primaryPer100mCny <= cap && c.forecast.peakStressPer100mCny <= cap);
  const eligible = budgetEligible
    .map((c) => {
      const health = scoreChannelQuality(c, config);
      return health ? { ...c, ...health } : null;
    })
    .filter(Boolean);
  const worstSuccess = (c) => Math.min(c.successRate24hRaw, c.successRate7dRaw);
  const compare = (a, b) => (b.channelQualityScore - a.channelQualityScore)
    || (a.forecast.primaryPer100mCny - b.forecast.primaryPer100mCny)
    || (worstSuccess(b) - worstSuccess(a))
    || (b.calls24h - a.calls24h)
    || (a.channelId - b.channelId);
  const ranked = [...eligible].sort(compare);
  const chosen = [];
  const supplierSeen = new Set();
  // Prefer distinct suppliers for real capacity isolation.
  for (const c of ranked) {
    if (chosen.length >= maxChannels) break;
    if (!supplierSeen.has(c.supplierId)) { chosen.push(c); supplierSeen.add(c.supplierId); }
  }
  // If there are fewer distinct suppliers than slots, fill with the next highest-scoring healthy channels.
  for (const c of ranked) {
    if (chosen.length >= maxChannels) break;
    if (!chosen.includes(c)) chosen.push(c);
  }
  chosen.sort(compare);
  return chosen.map((c, i) => ({
    channelId: c.channelId, listingId: c.listingId, model: c.model, supplierId: c.supplierId,
    priority: Math.max(0, 100 - 10 * i),
    pricePer100mCny: c.forecast.primaryPer100mCny, peakStressPer100mCny: c.forecast.peakStressPer100mCny,
    priceTier: c.priceTier, successRate24hRaw: c.successRate24hRaw, successRate7dRaw: c.successRate7dRaw,
    calls24h: c.calls24h, avgTtftMs24h: c.avgTtftMs24h,
    channelQualityScore: c.channelQualityScore, reliabilityPct: c.reliabilityPct,
  }));
}

export function liveRawChannels(pool) {
  return (pool?.channels || []).filter((c) => !c.removed_at).map((c) => ({
    channelId: c.channel_id, state: c.state, routeEffective: c.route_effective === true,
    priority: c.user_priority ?? null,
  }));
}

/** Active manual pins bypass the ordered pool, so they must pass the same budget/quality filters. */
export function auditActivePins(pins, allowedByModel) {
  return (pins || [])
    .filter((p) => p.status === 'active' && p.routeEffective === true)
    .map((p) => {
      const allowed = (allowedByModel.get(p.model) || []).some((c) => c.channelId === p.channelId);
      return {
        tokenId: p.tokenId, tokenName: p.tokenName, model: p.model, channelId: p.channelId,
        allowed, action: allowed ? 'ALLOWED' : 'WOULD_UNPIN',
      };
    });
}

export function isPoolCompliant(rawPool, desired) {
  const live = liveRawChannels(rawPool);
  if (rawPool.fallback_enabled !== false || rawPool.sort_strategy !== 'user_priority_desc') return false;
  if (live.length !== desired.length) return false;
  return desired.every((d) => live.some((c) => c.channelId === d.channelId && c.state === 'active'
    && c.routeEffective === true && c.priority === d.priority));
}

function poolSnapshot(rawPool) {
  return {
    configVersion: rawPool.config_version, channels: liveRawChannels(rawPool),
    fallbackEnabled: Boolean(rawPool.fallback_enabled), sortStrategy: rawPool.sort_strategy || null,
    healthStatus: rawPool.health_status || null,
  };
}

/** Keep the audit/report summary compact while preserving routing-health metrics when known. */
function summarizeChannelForReport(d) {
  const metrics = {};
  for (const key of ['channelQualityScore', 'reliabilityPct', 'successRate24hRaw', 'successRate7dRaw', 'avgTtftMs24h', 'calls24h']) {
    if (Number.isFinite(d[key])) metrics[key] = d[key];
  }
  return { channelId: d.channelId, priority: d.priority, pricePer100mCny: d.pricePer100mCny, supplierId: d.supplierId, ...metrics };
}

/**
 * Reconcile one pool to the computed budget-safe set. Uses the official API semantics:
 * PATCH /channels adds one eligible channel; DELETE removes undesired/over-budget members;
 * PUT /config atomically sets the full manual list, priority ordering and disables global smart fallback.
 */
export async function applyBudgetPoolUpdate({ config, creds, poolId, desired, request = controlRequest, mode = 'APPLY' }) {
  const base = `/api/subscriptions/${poolId}`;
  let raw = await request(config, creds, 'GET', base);
  const initialRaw = raw;
  const before = liveRawChannels(raw);
  const tokenId = raw.token_id; const tokenName = raw.token_name || ''; const model = raw.model_name;
  if (isPoolCompliant(raw, desired)) {
    return { status: 'UNCHANGED', poolId, tokenId, tokenName, model, verified: true, from: poolSnapshot(raw), to: poolSnapshot(raw), adds: [], removes: [],
      surviving: desired.map(summarizeChannelForReport) };
  }
  const desiredById = new Map(desired.map((d) => [d.channelId, d]));
  if (!desired.length) {
    const removals = [];
    const errors = [];
    for (const c of before) {
      try { await request(config, creds, 'DELETE', `${base}/channels/${c.channelId}`); removals.push(c.channelId); }
      catch (err) { errors.push({ channelId: c.channelId, message: String(err?.message || err).slice(0, 240), code: err?.code || null }); }
    }
    raw = await request(config, creds, 'GET', base);
    const remaining = liveRawChannels(raw);
    const verified = remaining.length === 0 && raw.fallback_enabled === false;
    const record = { at: nowIso(), action: 'BUDGET_FIRST_CONCURRENCY_GUARD', mode, poolId, tokenId, tokenName, model, status: 'NO_BUDGET_CHANNEL', from: { channels: before, configVersion: raw.config_version }, to: { channels: remaining, fallbackEnabled: raw.fallback_enabled, configVersion: raw.config_version }, removals, errors, reason: 'No active stable listing for this model is within the hard cap; removed over-budget members. Fail closed.', verified };
    appendJsonl(path.join(config.paths.state, 'route-actions.jsonl'), record);
    return record;
  }
  const adds = [];
  const surviving = [];
  const addErrors = [];
  for (const d of desired) {
    const existing = before.find((x) => x.channelId === d.channelId);
    if (existing) { surviving.push(d); continue; }
    try {
      await request(config, creds, 'PATCH', `${base}/channels`, { body: { channel_id: d.channelId } });
      adds.push(d.channelId); surviving.push(d);
    } catch (err) {
      addErrors.push({ channelId: d.channelId, code: err?.code || null, message: String(err?.message || err).slice(0, 220) });
    }
  }
  if (!surviving.length) {
    const record = { at: nowIso(), action: 'BUDGET_FIRST_CONCURRENCY_GUARD', mode, poolId, tokenId, tokenName, model, status: 'FAILED_NO_REPLACEMENT_ADDED', from: poolSnapshot(raw), to: poolSnapshot(raw), adds, removes: [], errors: addErrors, verified: false };
    appendJsonl(path.join(config.paths.state, 'route-actions.jsonl'), record);
    return record;
  }
  const removes = [];
  for (const c of before) {
    if (!surviving.some((d) => d.channelId === c.channelId)) {
      await request(config, creds, 'DELETE', `${base}/channels/${c.channelId}`);
      removes.push(c.channelId);
    }
  }
  raw = await request(config, creds, 'GET', base);
  await request(config, creds, 'PUT', `${base}/config`, {
    body: {
      expected_config_version: raw.config_version,
      channels: surviving.map((d) => ({ channel_id: d.channelId, priority: d.priority })),
      caps: raw.caps,
      sort_strategy: 'user_priority_desc',
      auto_pool_enabled: false,
      min_ratio: '',
      max_ratio: '',
      min_cache_hit_rate_bps: raw.min_cache_hit_rate_bps ?? null,
      fallback_enabled: false,
    },
  });
  const check = await request(config, creds, 'GET', base);
  const after = liveRawChannels(check);
  const verified = isPoolCompliant(check, surviving);
  const record = {
    at: nowIso(), action: 'BUDGET_FIRST_CONCURRENCY_GUARD', mode, poolId, tokenId, tokenName, model,
    status: verified ? 'UPDATED' : 'VERIFY_FAILED',
    from: poolSnapshot(initialRaw), adds, removes, addErrors,
    to: { configVersion: check.config_version, channels: after, fallbackEnabled: check.fallback_enabled, sortStrategy: check.sort_strategy, healthStatus: check.health_status, healthReason: check.health_reason },
    surviving: surviving.map(summarizeChannelForReport),
    reason: 'Budget-first: keep only active stable listings whose primary and peak forecast are ≤ hard cap. Use up to configured max channels for concurrency/failover; global smart fallback disabled.',
    verified,
  };
  appendJsonl(path.join(config.paths.state, 'route-actions.jsonl'), record);
  return record;
}

export function buildGuardMarkdown(report) {
  const L = [];
  L.push(`# A6API 预算优先路由守卫 — ${report.date} ${report.localTime}`);
  L.push('');
  L.push(`**结论：${report.summary.failed ? '有失败项，请检查' : (report.summary.changed ? `已调整 ${report.summary.changed} 个路由池` : '全部路由池符合预算优先策略')}**`);
  L.push('');
  L.push(`规则：先过预算硬门槛。仅保留活跃、稳定且零缓存/峰时压测预测均 ≤ **¥${report.capCny}/亿** 的渠道；预算合格后再按**可靠性/速度/成本综合分**从高到低选路，不再按纯价格排序。慢渠道（TTFT 超限或缺失）和低成功率/小样本渠道直接排除，不进入池。每个池最多 **${report.maxChannelsPerPool}** 个渠道，优先不同供应商以分散并发容量；**全局智能兜底关闭**，池内只在这些预算与健康均合格的渠道之间切换。`);
  const cq = report.channelQuality;
  if (cq) {
    const pct = (value) => `${Number((value * 100).toFixed(2))}%`;
    L.push(`- 渠道健康综合分（0–100，仅用于运营选路，不是官方模型智能/智商评测）：先过硬过滤：24h 成功率 ≥ ${(cq.minSuccess24hRaw / 100).toFixed(1)}%（原始值 ≥ ${cq.minSuccess24hRaw}）且 7d 成功率 ≥ ${(cq.minSuccess7dRaw / 100).toFixed(1)}%（原始值 ≥ ${cq.minSuccess7dRaw}），24h 平均 TTFT 必须有限、>0 且 ≤ ${cq.maxAvgTtftMs24h}ms（缺失/0 直接不合格），24h 调用样本 ≥ ${cq.minCalls24h}。入格候选的综合分 = 可靠性×${pct(cq.weights.reliability)} + 速度×${pct(cq.weights.speed)} + 成本×${pct(cq.weights.cost)}；可靠性 = min(24h 成功率, 7d 成功率)/100（取较差窗口百分比），速度 = 100×min(1, ${cq.speedReferenceMs}ms/TTFT)，成本 = 100×min(1, ¥${report.targetCny ?? '—'}/预测主价)。得分四舍五入到 3 位小数，按分数降序；同分依次取主价更低、较差窗口成功率更高、24h 调用更多、channelId 更小者。`);
  }
  L.push('');
  L.push(`- 生成时间：${report.generatedAt}`);
  L.push(`- USD→CNY：${report.exchangeRate}；输出占比假设：${(report.outputShare * 100).toFixed(2)}%；价格为主门槛，不是实付账单。`);
  L.push(`- 路由池：${report.summary.total}；已符合：${report.summary.unchanged}；本次更新：${report.summary.changed}；无合格候选（超预算或健康筛除）：${report.summary.noBudget}；失败：${report.summary.failed}。`);
  if (report.quality) L.push(`- 质量认证闸：已强制模型 ${report.quality.enforcedModels?.length || 0} 个（${report.quality.enforcedModels?.map((m) => `\`${m}\``).join('、') || '无'}）；仅预算临时模式 ${report.quality.bootstrapModels?.length || 0} 个${report.quality.bootstrapModels?.length ? `（${report.quality.bootstrapModels.join('、')}）` : ''}。`);
  L.push('');
  if (report.pools?.length) {
    L.push('| 池 | 令牌 | 模型 | 状态 | 渠道（优先级，预测 ¥/亿） | 兜底 | 健康 | 质量闸 |');
    L.push('|---:|---|---|---|---|---|---|---|');
    for (const p of report.pools) {
      const rows = p.surviving || p.to?.channels || p.desired || [];
      const channels = rows.map((c) => {
        const metrics = [];
        if (Number.isFinite(c.pricePer100mCny)) metrics.push(`¥${c.pricePer100mCny.toFixed(3)}`);
        if (Number.isFinite(c.successRate24hRaw) && Number.isFinite(c.successRate7dRaw)) metrics.push(`${(c.successRate24hRaw / 100).toFixed(1)}%/${(c.successRate7dRaw / 100).toFixed(1)}%`);
        if (Number.isFinite(c.avgTtftMs24h)) metrics.push(`${(c.avgTtftMs24h / 1000).toFixed(1)}s`);
        return `#${c.channelId ?? c.channel_id}${metrics.length ? `(${metrics.join(', ')})` : ''}${c.priority != null ? ` p${c.priority}` : ''}`;
      }).join('、') || '—';
      L.push(`| #${p.poolId} | ${String(p.tokenName || '').replace(/\|/g, '\\|')} (#${p.tokenId ?? '—'}) | \`${p.model || '—'}\` | ${p.status} | ${channels} | ${String(p.to?.fallbackEnabled ?? '—')} | ${p.to?.healthStatus || '—'} | ${p.qualityMode || '—'} |`);
    }
    L.push('');
  }
  if (report.pins?.length) {
    L.push('## 生效中的固定渠道（同样受硬闸约束）'); L.push('');
    for (const p of report.pins) {
      L.push(`- ${p.tokenName} (#${p.tokenId}) / \`${p.model}\` → #${p.channelId}：${p.allowed ? '符合当前预算/质量允许集合' : p.action === 'UNPINNED' ? '不符合，守卫已取消固定' : p.action === 'UNPIN_FAILED' ? '不符合且取消失败，需人工处理' : '不符合，正式运行将取消固定'}`);
    }
    L.push('');
  }
  if (report.problems?.length) {
    L.push('## 需要处理'); L.push('');
    for (const x of report.problems) L.push(`- ${x}`); L.push('');
  }
  if (report.notes?.length) {
    L.push('## 说明'); L.push('');
    for (const x of report.notes) L.push(`- ${x}`); L.push('');
  }
  return L.join('\n');
}

export function writeGuardReport(config, report) {
  ensureDir(config.paths.reports); ensureDir(config.paths.state);
  const md = buildGuardMarkdown(report);
  writeJson(path.join(config.paths.reports, 'routing-guard-latest.json'), report);
  writeText(path.join(config.paths.reports, 'routing-guard-latest.md'), md);
  writeJson(path.join(config.paths.state, 'routing-guard-latest.json'), report);
  return md;
}

export async function runBudgetGuard({ config = loadConfig(), creds = loadCredentials(), snapshot: snapshotIn = null, apply = false, log = () => {} } = {}) {
  const credsObj = creds;
  const status = await fetchStatus(config.baseUrl);
  const now = new Date();
  const date = localDate(now, config.timezone);
  const snapshot = snapshotIn || await fetchMarketSnapshot({
    baseUrl: config.baseUrl, apiKey: credsObj.apiKey,
    snapshotPath: path.join(config.paths.state, 'snapshots', `guard-${date}.json.gz`),
    pageSize: config.market.pageSize, log,
  });
  if (!snapshot.completeEnough || snapshot.coverage < (config.market.coverageMin ?? 0.98)) {
    throw new Error(`市场价格快照不完整（覆盖 ${(snapshot.coverage * 100).toFixed(2)}%），拒绝调整路由。`);
  }
  const inv = await fetchControlInventory({ config, creds: credsObj });
  // Certification registry is evidence only. This executor is the sole automatic route writer.
  let qualityRegistry = loadQualityRegistry(config);
  const budgetByModel = new Map();
  for (const model of new Set((inv.subscriptions || []).map((s) => s.model))) {
    budgetByModel.set(model, rankBudgetChannels({ snapshot, model, exchangeRate: status.usdExchangeRate, config }));
  }
  for (const [model, budgetDesired] of budgetByModel) {
    const preview = planQualityGate({ model, budgetDesired, registry: qualityRegistry, config, now });
    if (apply && preview.newlyActivated) {
      qualityRegistry.enforcedModels.push(model);
      saveQualityRegistry(config, qualityRegistry);
      log(`guard: quality certificates ready for ${model} (${preview.certifiedSuppliers} suppliers); persistent strict enforcement activated`);
    }
  }
  // A pin overrides pool order. Never let it bypass the budget hard cap or an
  // enforced quality gate. Removing an invalid pin returns traffic to the pool.
  const allowedByModel = new Map();
  for (const [model, budgetDesired] of budgetByModel) {
    const plan = planQualityGate({ model, budgetDesired, registry: qualityRegistry, config, now });
    allowedByModel.set(model, plan.desired);
  }
  const pinAudit = auditActivePins(inv.pins, allowedByModel);
  if (apply) {
    for (const p of pinAudit.filter((x) => !x.allowed)) {
      try {
        await controlRequest(config, credsObj, 'POST', '/api/marketplace/unpin', { body: { token_id: p.tokenId, model_name: p.model, channel_id: p.channelId } });
        const after = await fetchControlInventory({ config, creds: credsObj });
        const stillPinned = (after.pins || []).some((x) => x.tokenId === p.tokenId && x.model === p.model && x.channelId === p.channelId && x.status === 'active' && x.routeEffective === true);
        p.action = stillPinned ? 'UNPIN_FAILED' : 'UNPINNED';
        if (stillPinned) p.error = '回读仍为 active/routeEffective';
        appendJsonl(path.join(config.paths.state, 'route-actions.jsonl'), {
          at: nowIso(), tokenId: p.tokenId, model: p.model, action: 'unpin', channelId: p.channelId,
          reason: 'guard: active pin is outside the budget/quality allowed set', status: stillPinned ? 'FAILED' : 'APPLIED',
        });
      } catch (err) {
        p.action = 'UNPIN_FAILED';
        p.error = String(err?.message || err).slice(0, 220);
      }
      log(`guard: pin ${p.tokenName} / ${p.model} -> #${p.channelId} outside allowed set: ${p.action}`);
    }
  }
  const results = [];
  for (const s of inv.subscriptions || []) {
    const budgetDesired = budgetByModel.get(s.model) || [];
    const qualityPlan = planQualityGate({ model: s.model, budgetDesired, registry: qualityRegistry, config, now });
    const desired = qualityPlan.desired;
    let record;
    if (apply) {
      try {
        if (!desired.length && (s.channels || []).length === 0) {
          const verified = s.fallbackEnabled === false;
          record = { status: qualityPlan.enforced ? 'NO_CERTIFIED_CHANNEL' : 'NO_BUDGET_CHANNEL', poolId: s.id, tokenId: s.tokenId, tokenName: s.tokenName, model: s.model, to: { channels: [], fallbackEnabled: s.fallbackEnabled, healthStatus: s.healthStatus }, desired, verified, skip: true };
        } else {
          record = await applyBudgetPoolUpdate({ config, creds: credsObj, poolId: s.id, desired, mode: 'APPLY' });
          if (qualityPlan.enforced && record.status === 'NO_BUDGET_CHANNEL') {
            record.status = 'NO_CERTIFIED_CHANNEL';
            record.reason = 'Quality gate is enforced for this model but no currently active pool member has an approved, unexpired official certificate. Fail closed; do not fall back to budget-only channels.';
          }
        }
      }
      catch (err) {
        record = { status: 'FAILED', poolId: s.id, tokenId: s.tokenId, tokenName: s.tokenName, model: s.model, verified: false, error: String(err?.message || err).slice(0, 240), desired };
      }
    } else {
      const planned = (s.channels || []).map((c) => c.channelId).sort((a, b) => a - b).join(',') === desired.map((d) => d.channelId).sort((a, b) => a - b).join(',')
        && s.fallbackEnabled === false && s.sortStrategy === 'user_priority_desc';
      record = { status: planned ? 'COMPLIANT' : (desired.length ? 'WOULD_UPDATE' : (qualityPlan.enforced ? 'NO_CERTIFIED_CHANNEL' : 'NO_BUDGET_CHANNEL')), poolId: s.id, tokenId: s.tokenId, tokenName: s.tokenName, model: s.model, from: { channels: s.channels || [], fallbackEnabled: s.fallbackEnabled }, desired, verified: planned };
    }
    record.qualityMode = qualityPlan.mode;
    record.qualityEnforced = qualityPlan.enforced;
    record.qualityReady = qualityPlan.readyToEnforce;
    record.certifiedSuppliers = qualityPlan.certifiedSuppliers;
    if (record.status === 'UPDATED') log(`guard: updated pool #${s.id} ${s.tokenName} / ${s.model} -> ${(record.to?.channels || []).map((c) => '#' + c.channelId).join(',')}`);
    if (record.status === 'UNCHANGED') record.status = 'UNCHANGED';
    results.push(record);
  }
  const summary = {
    total: results.length,
    unchanged: results.filter((r) => ['UNCHANGED', 'COMPLIANT'].includes(r.status)).length,
    changed: results.filter((r) => r.status === 'UPDATED').length,
    noBudget: results.filter((r) => r.status === 'NO_BUDGET_CHANNEL').length,
    noCertified: results.filter((r) => r.status === 'NO_CERTIFIED_CHANNEL').length,
    failed: results.filter((r) => ['FAILED', 'VERIFY_FAILED', 'FAILED_NO_REPLACEMENT_ADDED'].includes(r.status)).length,
  };
  if (apply) {
    try { await refreshControlInventory({ config, creds: credsObj }); } catch { /* report still useful */ }
  }
  const poolTokenIds = new Set((inv.subscriptions || []).map((s) => s.tokenId));
  const tokensWithoutPools = (inv.tokens || []).filter((t) => t.status === 1 && !poolTokenIds.has(t.id)).map((t) => ({ tokenId: t.id, name: t.name, modelLimitsEnabled: t.modelLimitsEnabled, modelLimits: t.modelLimits }));
  const noBudgetModels = [...new Set(results.filter((r) => r.status === 'NO_BUDGET_CHANNEL').map((r) => r.model))];
  const enforcedModels = [...new Set(results.filter((r) => r.qualityEnforced).map((r) => r.model))];
  const bootstrapModels = [...new Set(results.filter((r) => !r.qualityEnforced).map((r) => r.model))];
  const problems = [];
  for (const r of results) {
    if (r.status === 'FAILED' || r.status === 'VERIFY_FAILED' || r.status === 'FAILED_NO_REPLACEMENT_ADDED') problems.push(`池 #${r.poolId} ${r.tokenName} / ${r.model}：${r.status} ${r.error || ''}`);
    if (r.status === 'NO_BUDGET_CHANNEL' && r.verified === false) problems.push(`池 #${r.poolId} ${r.tokenName} / ${r.model}：无合格候选且仍可能回退到平台智能路由（fallback 未关闭），需限制该模型调用。`);
    if ((r.addErrors || []).length) problems.push(`池 #${r.poolId} 添加渠道失败：${r.addErrors.map((e) => `#${e.channelId} ${e.code || e.message}`).join('；')}`);
    if (r.status === 'NO_CERTIFIED_CHANNEL') problems.push(`池 #${r.poolId} ${r.tokenName} / ${r.model}：质量闸已强制，但没有通过官方完整评测且未过期的合格渠道，已 fail-closed。`);
  }
  for (const p of pinAudit.filter((x) => !x.allowed)) {
    if (p.action === 'UNPIN_FAILED') problems.push(`固定渠道 ${p.tokenName} / ${p.model} → #${p.channelId} 不符合预算/质量允许集合，取消固定失败：${p.error || 'unknown'}`);
    else problems.push(`固定渠道 ${p.tokenName} / ${p.model} → #${p.channelId} 不符合预算/质量允许集合，${p.action === 'UNPINNED' ? '已取消固定，回到池内预算合格成员' : '正式运行将取消固定'}。`);
  }
  if (noBudgetModels.length) problems.push(`以下模型当前没有通过预算与渠道健康硬筛的可用渠道（已保持/改为 fail-closed；不添加超预算、慢或低成功率渠道）：${noBudgetModels.map((m) => `\`${m}\``).join('、')}。`);
  if (tokensWithoutPools.length) problems.push(`未建任何路由池的令牌仍走平台默认智能路由，预算守卫无法约束：${tokensWithoutPools.map((t) => `#${t.tokenId} ${t.name}`).join('、')}。`);
  if (bootstrapModels.length) problems.push(`以下模型仍处认证引导期，只执行预算守卫、尚未由官方质量闸强制（不宣称高智商）：${bootstrapModels.map((m) => `\`${m}\``).join('、')}。`);
  const notes = [
    '预算是硬门槛：只加/留预测≤硬上限的稳定渠道；智能兜底关闭，所有候选渠道不可用时请求报错，不会悄悄落到超预算渠道。',
    '选路健康分仅用于运营：预算硬门槛之后，再按可靠性（24h/7d 较差窗口成功率）、速度（24h 平均 TTFT）、成本（目标价相对预测主价）综合排序；慢、低成功率或样本不足的渠道被硬过滤排除，缺失 TTFT 不放行。该分数不是官方模型智能评测。',
    '质量是第二硬门槛：模型通过官方完整测试、达到事先批准的地板且证书有效后，才自动进入强制模式；强制模式下只允许“预算合格 ∩ 认证有效”的渠道，认证失效时 fail-closed，不退回仅预算模式。',
    '认证引导期未达到最低认证供应商数的模型仍是仅预算临时模式；原因是质量证据尚未齐，不代表已验证智商达标。',
    '价格预测基于公开挂牌 micros USD 与站点汇率，不是实付账单；实际扣费以 A6 日志为准。认证任务只写质量证据，不改路由。',
    '手动固定渠道会绕过池内顺序，因此同样受预算/质量硬闸约束：固定成员不再属于允许集合时，守卫会取消固定并回到预算合格的池内路由。',
  ];
  const report = {
    schema: 'a6ops.budget-guard.v1', generatedAt: nowIso(now), date, localTime: now.toISOString(), mode: apply ? 'APPLY' : 'DRY_RUN',
    exchangeRate: status.usdExchangeRate, outputShare: config.usageProfile.outputShare, capCny: config.budget.maxCostPer100mCny,
    targetCny: config.budget.targetCostPer100mCny, maxChannelsPerPool: config.routingGuard?.maxChannelsPerPool ?? 5,
    channelQuality: resolveChannelQuality(config),
    summary, quality: { enforcedModels, bootstrapModels, minCertifiedSuppliers: config.qualityGate?.minCertifiedSuppliers ?? null, enforcementState: 'persistent_once_activated' },
    pins: pinAudit,
    pools: results, tokensWithoutPools, problems, notes,
  };
  writeGuardReport(config, report);
  return report;
}
