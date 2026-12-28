import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { loadCredentials } from './credentials.mjs';
import { ensureDir, fmtCny, nowIso, writeJson, writeText } from './util.mjs';

/**
 * A6API user-development API (system access token + New-Api-User), read-only helpers.
 * Never returns or logs forwarding-token secrets: token keys are deliberately omitted.
 */
export class ControlError extends Error {
  constructor(message, { status = 0, code = '', path = '' } = {}) {
    super(message);
    this.name = 'ControlError';
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

export function controlHeaders(creds) {
  if (!creds.accessToken || !/^\d+$/.test(String(creds.userId || ''))) {
    throw new ControlError('缺少系统访问令牌或十进制用户 ID；请在 ~/.dsh/.credentials.yaml 的 refs 配置 A6API_ACCESS_TOKEN 与 A6API_USER_ID。');
  }
  return {
    Accept: 'application/json',
    Authorization: String(creds.accessToken),
    'New-Api-User': String(creds.userId),
  };
}

export async function controlRequest(config, creds, method, apiPath, { query, body } = {}) {
  const headers = controlHeaders(creds);
  const url = new URL(apiPath, config.baseUrl);
  for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  } catch (err) {
    throw new ControlError(`控制面网络错误：${err?.name || 'fetch'}`, { path: apiPath });
  }
  let payload = null;
  try { payload = await res.json(); } catch { /* handled below */ }
  if (!res.ok || payload?.success !== true) {
    const code = payload?.code || payload?.error?.code || '';
    const msg = payload?.message || payload?.error?.message || `HTTP ${res.status}`;
    throw new ControlError(`控制面请求失败：${method} ${apiPath} → HTTP ${res.status} ${code || msg}`.slice(0, 320), { status: res.status, code, path: apiPath });
  }
  return payload.data;
}

function safeToken(t) {
  return {
    id: t.id, name: t.name, status: t.status, group: t.group || '',
    modelLimitsEnabled: Boolean(t.model_limits_enabled), modelLimits: t.model_limits || null,
    unlimitedQuota: Boolean(t.unlimited_quota), remainQuota: t.unlimited_quota ? null : t.remain_quota,
    usedQuota: t.used_quota, expiredTime: t.expired_time,
    routingEnabled: Boolean(t.routing_enabled), routingPreference: t.routing_preference || null,
    pricingStrategy: t.pricing_strategy || null, routingAllowFallback: t.routing_allow_fallback !== false,
  };
}

function safePool(s) {
  return {
    id: s.id, tokenId: s.token_id, tokenName: s.token_name, model: s.model_name,
    sortStrategy: s.sort_strategy, fallbackEnabled: Boolean(s.fallback_enabled),
    autoPoolEnabled: Boolean(s.auto_pool_enabled), healthStatus: s.health_status || null,
    healthReason: s.health_reason || null, configVersion: s.config_version,
    channels: (s.channels || []).filter((c) => !c.removed_at).map((c) => ({
      channelId: c.channel_id, channelName: c.channel_name || `Channel ID ${c.channel_id}`,
      state: c.state || null, routeEffective: c.route_effective !== false,
      userPriority: c.user_priority ?? null, currentPrice: c.current_price ?? null,
    })),
    updatedAt: s.updated_at || null,
  };
}

export async function fetchControlInventory({ config = loadConfig(), creds = loadCredentials(), now = new Date() } = {}) {
  controlHeaders(creds);
  const user = await controlRequest(config, creds, 'GET', '/api/user/self');
  const tokenData = await controlRequest(config, creds, 'GET', '/api/token/', { query: { p: 1, page_size: 100 } });
  const subData = await controlRequest(config, creds, 'GET', '/api/subscriptions', { query: { p: 1, page_size: 100 } });
  const pins = await controlRequest(config, creds, 'GET', '/api/marketplace/pins');
  const tokens = (tokenData.items || []).map(safeToken);
  const subscriptions = (subData.items || []).map(safePool);
  const safePins = (Array.isArray(pins) ? pins : []).map((p) => ({
    tokenId: p.token_id, tokenName: p.token_name, model: p.model_name, channelId: p.channel_id,
    channelName: p.channel_name, status: p.status, routeEffective: p.route_effective,
    fallbackToSmartRouting: p.fallback_to_smart_routing,
  }));
  const activeTokens = tokens.filter((t) => t.status === 1);
  const covered = new Set(subscriptions.map((s) => s.tokenId));
  const models = [...new Set(subscriptions.map((s) => s.model))].sort();
  return {
    schema: 'a6ops.control.inventory.v1', generatedAt: nowIso(now), baseUrl: config.baseUrl,
    account: { id: user.id, displayName: user.display_name || user.username || '', group: user.group || '', quota: user.quota, usedQuota: user.used_quota },
    summary: {
      tokens: tokens.length, activeTokens: activeTokens.length, subscriptions: subscriptions.length,
      pins: safePins.length, emptyPools: subscriptions.filter((s) => s.channels.length === 0).length,
      tokensWithPools: covered.size, tokensWithoutPools: activeTokens.filter((t) => !covered.has(t.id)).length, models,
    },
    tokens, subscriptions, pins: safePins,
  };
}

export function buildControlInventoryMarkdown(inv, { ledger } = {}) {
  const L = [];
  L.push(`# A6API 账户令牌与路由盘点 — ${String(inv.generatedAt).slice(0, 10)}`);
  L.push('');
  L.push(`账户：\`${inv.account.displayName || inv.account.id}\`；有效令牌 **${inv.summary.activeTokens}** / ${inv.summary.tokens}；路由池 **${inv.summary.subscriptions}**；固定渠道 **${inv.summary.pins}**。`);
  L.push('');
  L.push(`> 只读盘点。令牌密钥字段已剔除；此报告不是能力结论，也不修改任何生产路由。`);
  L.push('');
  L.push('## 令牌');
  L.push('');
  L.push('| 令牌 ID | 名称 | 状态 | 路由偏好 | 模型限制 | 路由池数 |');
  L.push('|---:|---|---|---|---|---:|');
  const counts = new Map();
  for (const s of inv.subscriptions) counts.set(s.tokenId, (counts.get(s.tokenId) || 0) + 1);
  for (const t of inv.tokens) {
    const lim = t.modelLimitsEnabled ? `\`${String(t.modelLimits || '').slice(0, 80)}\`` : '不限';
    L.push(`| ${t.id} | ${String(t.name || '').replace(/\|/g, '\\|')} | ${t.status === 1 ? '启用' : t.status} | ${t.routingPreference || '—'} | ${lim} | ${counts.get(t.id) || 0} |`);
  }
  L.push('');
  L.push('## 路由池');
  L.push('');
  L.push('| 池 ID | 令牌 | 模型 | 排序 | 手动渠道 | 自动池 | 兜底 | 健康 |');
  L.push('|---:|---|---|---|---|---|---|---|');
  for (const s of inv.subscriptions) {
    const ch = s.channels.length ? s.channels.map((c) => `#${c.channelId}${c.routeEffective ? '' : '(不可用)'}`).join('、') : '**空**';
    L.push(`| ${s.id} | ${String(s.tokenName || '').replace(/\|/g, '\\|')} (#${s.tokenId}) | \`${s.model}\` | ${s.sortStrategy} | ${ch} | ${s.autoPoolEnabled ? '开' : '关'} | ${s.fallbackEnabled ? '开' : '关'} | ${s.healthStatus || '—'} |`);
  }
  if (inv.pins.length) {
    L.push(''); L.push('## 固定渠道'); L.push('');
    for (const p of inv.pins) L.push(`- #${p.tokenId} ${p.tokenName} / \`${p.model}\` → #${p.channelId}（${p.status}）`);
  } else {
    L.push(''); L.push('当前没有固定渠道。'); 
  }
  if (ledger) { L.push(''); L.push(`探针账本：今日已承诺 ${fmtCny(ledger.committedCny, 6)} / ${fmtCny(ledger.capCny, 2)}，调用 ${ledger.calls} 次。`); }
  L.push(''); L.push('**下一步边界：** 盘点本身不切流。自动切换必须先有上游官方指标证据，并满足已确认的“相对现役不退化、连续两日”规则。');
  L.push('');
  return L.join('\n');
}

export function writeControlInventory(config, inv, { ledger } = {}) {
  ensureDir(config.paths.state); ensureDir(config.paths.reports);
  writeJson(path.join(config.paths.state, 'control-inventory.json'), inv);
  const md = buildControlInventoryMarkdown(inv, { ledger });
  writeText(path.join(config.paths.reports, 'control-inventory.md'), md);
  return md;
}

export async function refreshControlInventory({ config = loadConfig(), creds = loadCredentials(), ledger } = {}) {
  const inv = await fetchControlInventory({ config, creds });
  writeControlInventory(config, inv, { ledger });
  return inv;
}
