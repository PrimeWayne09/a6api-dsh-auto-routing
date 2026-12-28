import { fetchJson } from './http.mjs';
import { nowIso, readJsonGz, sleep, writeJsonGz } from './util.mjs';
import { safePriceCheck } from './pricing.mjs';

export const NON_CHAT_MODEL_RE = /(embed|embedding|rerank|whisper|tts|speech|audio|voice|image|img\b|dall-e|flux|sora|veo|video|kling|seedream|seedance|cogvideo|wan2|music|suno|upscale|moderation|ocr\b)/i;

const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const UNSUITABLE_DESC_RE = /(射出来|射精|色情|约炮|裸聊|成人视频|嫖|操逼)/i;

export function normalizeListing(raw) {
  return {
    listingId: Number(raw.listing_id),
    channelId: Number(raw.channel_id),
    model: String(raw.model_name || ''),
    supplierId: Number(raw.supplier_id || 0),
    supplierName: String(raw.supplier_name || raw.supplier_nickname || ''),
    channelName: String(raw.channel_name || ''),
    description: UNSUITABLE_DESC_RE.test(String(raw.description || ''))
      ? '（商家描述含不当用语，已隐去）'
      : String(raw.description || '').slice(0, 400),
    chargeType: String(raw.charge_type || ''),
    currency: String(raw.pricing_currency || ''),
    unit: String(raw.pricing_unit || ''),
    listingAvailability: Number(raw.listing_availability),
    supplierDisabled: raw.supplier_channel_disabled === true,
    userDisabled: raw.user_channel_disabled === true,
    priceMicros: {
      input: Number(raw.input_price_micros || 0),
      output: Number(raw.output_price_micros || 0),
      cacheRead: Number(raw.cache_read_price_micros || 0),
      cacheWrite: Number(raw.cache_write_price_micros || 0),
      perRequest: Number(raw.per_request_price_micros || 0),
    },
    peakFollow: raw.peak_follow === true,
    peakMultiplierBps: raw.peak_follow === true ? Number(raw.peak_multiplier_bps || 20000) : 10000,
    successRate24hRaw: numOrNull(raw.success_rate_24h),
    successRate7dRaw: numOrNull(raw.success_rate_7d),
    recentSuccessRateRaw: numOrNull(raw.recent_success_rate),
    calls24h: numOrNull(raw.calls_24h),
    sampleCount: numOrNull(raw.sample_count),
    cacheHitRate24h: numOrNull(raw.cache_hit_rate_24h),
    avgTtftMs24h: numOrNull(raw.avg_ttft_ms_24h ?? raw.p50_ttft_ms),
    recentP50Ms: numOrNull(raw.recent_p50_ms),
    throughputTps: numOrNull(raw.throughput_tps),
    systemReviewCount: numOrNull(raw.system_review_count),
    reviewRatingTenths: numOrNull(raw.review_rating_tenths),
    authenticityGuaranteed: raw.authenticity_guaranteed === true,
    modelDetectionSupported: raw.model_detection_supported === true,
    freeChatTestEnabled: raw.free_chat_test_enabled === true,
  };
}

export const listingKey = (row) => `${row.channelId}|${row.model}|${row.listingId}`;

export async function fetchStatus(baseUrl) {
  const j = await fetchJson(`${baseUrl}/api/status`, { timeoutMs: 30000, retries: 2 });
  const d = j.data || j;
  const usdExchangeRate = Number(d.usd_exchange_rate);
  const quotaPerUnit = Number(d.quota_per_unit);
  if (!(usdExchangeRate > 0) || !(quotaPerUnit > 0)) throw new Error('站点 status 缺少可用汇率/quota 口径');
  return {
    usdExchangeRate,
    quotaPerUnit,
    systemName: String(d.system_name || ''),
    version: String(d.version || ''),
    paymentFx: numOrNull(d.payment_fx_rate_cny_per_usd),
  };
}

export async function fetchModelIds(baseUrl, apiKey) {
  const j = await fetchJson(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${apiKey}` }, timeoutMs: 30000, retries: 2,
  });
  let a = j.data;
  if (!Array.isArray(a) && a && typeof a === 'object') a = Object.values(a);
  if (!Array.isArray(a)) throw new Error('模型列表响应结构无法识别');
  return a.map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean);
}

export async function fetchPeakSchedule(baseUrl) {
  try {
    const j = await fetchJson(`${baseUrl}/api/marketplace/peak-schedule`, { timeoutMs: 20000, retries: 1 });
    const d = j.data || {};
    return {
      enabled: d.enabled === true,
      active: d.active === true,
      multiplierBps: Number(d.multiplier_bps || 10000),
      periods: Array.isArray(d.periods) ? d.periods : [],
      weekdays: Array.isArray(d.weekdays) ? d.weekdays : [],
      nextSwitchAt: numOrNull(d.next_switch_at),
    };
  } catch {
    return { enabled: null, active: null, error: 'peak_schedule_unavailable' };
  }
}

/**
 * Fetch every public listing. Price/success metadata is read-only and free; no inference is sent.
 * Public market pagination is observed to cap at page_size=100 without dropping detailed metrics.
 */
export async function fetchMarketSnapshot({
  baseUrl, apiKey, snapshotPath, pageSize = 100, delayMs = 70, log = () => {},
}) {
  const started = Date.now();
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const url = (p) => `${baseUrl}/api/marketplace/public/channels/search?page=${p}&page_size=${pageSize}`;
  const first = await fetchJson(url(1), { headers, timeoutMs: 40000, retries: 3, retryDelayMs: 1000 });
  const d = first.data || {};
  if (!Array.isArray(d.items)) throw new Error('市场响应缺少 data.items');
  const total = Number(d.total);
  if (!Number.isFinite(total) || total <= 0) throw new Error('市场响应缺少有效 total');
  const pages = Math.ceil(total / pageSize);
  if (pages > 200) throw new Error(`市场分页数异常（${pages}）`);
  const map = new Map();
  const add = (items) => {
    for (const raw of items) {
      const row = normalizeListing(raw);
      if (!row.model || !Number.isSafeInteger(row.channelId) || row.channelId <= 0 || !Number.isSafeInteger(row.listingId)) continue;
      map.set(`${row.listingId}|${row.channelId}|${row.model}`, row);
    }
  };
  add(d.items);
  for (let p = 2; p <= pages; p++) {
    await sleep(delayMs);
    const page = await fetchJson(url(p), { headers, timeoutMs: 40000, retries: 3, retryDelayMs: 1000 });
    if (!Array.isArray(page.data?.items)) throw new Error(`市场第 ${p}/${pages} 页缺少 data.items`);
    add(page.data.items);
    if (p % 10 === 0 || p === pages) log(`  市场 ${Math.min(p * pageSize, total)}/${total}，去重 ${map.size}`);
  }
  const rows = [...map.values()];
  const coverage = total > 0 ? rows.length / total : 0;
  const snapshot = {
    schema: 'a6ops.market.v1',
    fetchedAt: nowIso(),
    snapshotGeneratedAt: numOrNull(d.snapshot_generated_at),
    elapsedMs: Date.now() - started,
    totalReported: total,
    pages,
    pageSize,
    uniqueListings: rows.length,
    coverage,
    completeEnough: coverage >= 0.98,
    rows,
  };
  if (snapshotPath && snapshot.completeEnough) writeJsonGz(snapshotPath, snapshot);
  return snapshot;
}

export function loadMarketSnapshot(file) {
  return readJsonGz(file);
}

export function activePriceListings(snapshot, modelIds) {
  const out = [];
  const stats = {
    total: snapshot.rows.length, inactive: 0, nonTextOrUnlisted: 0,
    unsupportedPricing: 0, zeroOrUnsafePrice: 0, priceable: 0,
  };
  for (const row of snapshot.rows) {
    if (row.supplierDisabled || row.userDisabled || row.listingAvailability !== 1) { stats.inactive++; continue; }
    if (!row.model || NON_CHAT_MODEL_RE.test(row.model) || (modelIds && modelIds.size && !modelIds.has(row.model))) {
      stats.nonTextOrUnlisted++; continue;
    }
    if (row.chargeType !== 'per_token' || row.currency !== 'USD' || row.unit !== 'per_1m_tokens') {
      stats.unsupportedPricing++; continue;
    }
    if (!safePriceCheck(row)) { stats.zeroOrUnsafePrice++; continue; }
    stats.priceable++;
    out.push(row);
  }
  return { rows: out, stats };
}

export function isStable(row, config) {
  return Number.isFinite(row.successRate24hRaw) && Number.isFinite(row.successRate7dRaw)
    && row.successRate24hRaw >= config.market.min24hSuccessRaw
    && row.successRate7dRaw >= config.market.min7dSuccessRaw;
}
