/**
 * Self-measured, stream-level channel speed probe.
 *
 * The marketplace's throughput/TTFT fields are only a hint. This module sends
 * the same small prompt through the candidate channel with stream=true, records
 * time-to-first-token (TTFT), sustained output tokens/s, end-to-end tokens/s,
 * failures/429s and bounded concurrency. Every paid request is reserved in the
 * existing daily probe ledger BEFORE sending and settled afterwards; no retries
 * are hidden in this measurement. This measures operational channel speed, not
 * model intelligence. Use it alongside official quality evidence and price.
 */
import fs from 'node:fs';
import path from 'node:path';
import { channelScopedKey } from './credentials.mjs';
import { estimateCallCostCny, reserveCallCostCny } from './pricing.mjs';
import { reserveProbe, reserveProbePaced, settleProbe, ledgerStatus } from './ledger.mjs';
import { fetchStatus, fetchMarketSnapshot } from './market.mjs';
import { rankBudgetChannels } from './budget-guard.mjs';
import { annotateCandidate } from './screening.mjs';
import { safePriceCheck } from './pricing.mjs';
import { appendJsonl, ensureDir, nowIso, round, writeJson, writeText } from './util.mjs';

export const DEFAULT_BENCH_PROMPT = '请写一段约300字的中文短文，介绍杭州西湖的四季景色，语言自然流畅。尽量写满篇幅，直接给正文。';

function median(values) {
  const xs = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function safeError(text) {
  return String(text || '').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]').slice(0, 360);
}

/** Parse an OpenAI-style SSE byte stream and retain only timing/usage metadata. */
export async function consumeSseStream(stream, { clock = () => Date.now(), requestStartedAt = clock() } = {}) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstTokenAt = null;
  let lastDeltaAt = null;
  let usage = null;
  let finishReason = null;
  let sawDone = false;
  let contentChars = 0;
  let reasoningChars = 0;
  let eventErrors = [];
  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') { sawDone = true; return; }
    let obj;
    try { obj = JSON.parse(data); } catch { eventErrors.push('unparsable_sse_json'); return; }
    if (obj?.error) { eventErrors.push(safeError(obj.error.message || obj.error)); return; }
    if (obj?.usage) usage = obj.usage;
    const choice = obj?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || choice.message || {};
    const text = typeof delta.content === 'string' ? delta.content : '';
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    const toolDelta = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
    const hasDelta = text.length > 0 || reasoning.length > 0 || toolDelta;
    const at = clock();
    if (hasDelta) {
      if (firstTokenAt === null) firstTokenAt = at;
      lastDeltaAt = at;
      contentChars += text.length;
      reasoningChars += reasoning.length;
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handleLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer);
  const endedAt = clock();
  const outputTokens = Number(usage?.completion_tokens);
  const promptTokens = Number(usage?.prompt_tokens);
  const hasUsage = Number.isFinite(outputTokens) && Number.isFinite(promptTokens) && outputTokens > 0;
  const hasFirst = firstTokenAt !== null;
  const complete = hasUsage && (sawDone || finishReason !== null) && eventErrors.length === 0;
  const ttftMs = hasFirst ? Math.max(0, firstTokenAt - requestStartedAt) : null;
  // Decode window = first visible/reasoning delta -> last non-empty delta.
  const windowMs = hasFirst && lastDeltaAt !== null ? Math.max(1, lastDeltaAt - firstTokenAt) : null;
  const totalMs = Math.max(1, endedAt - requestStartedAt);
  const decodeTps = complete && hasFirst && windowMs !== null ? outputTokens / (windowMs / 1000) : null;
  const endToEndTps = complete ? outputTokens / (totalMs / 1000) : null;
  return {
    firstTokenAt, lastDeltaAt, endedAt, ttftMs, totalMs, windowMs,
    usage: usage || null, outputTokens: hasUsage ? outputTokens : null, promptTokens: Number.isFinite(promptTokens) ? promptTokens : null,
    reasoningTokens: Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0) || 0,
    contentChars, reasoningChars, finishReason, sawDone, eventErrors,
    complete, decodeTps: decodeTps === null ? null : round(decodeTps, 2), endToEndTps: endToEndTps === null ? null : round(endToEndTps, 2),
  };
}

/** One streaming request with a ledger reservation before send, no hidden retries. */
export async function measureChannelRequest({
  config, creds, candidate, exchangeRate, taskId, prompt = DEFAULT_BENCH_PROMPT,
  maxTokens = 512, paced = true, timeoutMs = null, clock = () => Date.now(), fetchImpl = fetch,
}) {
  const model = candidate.model || candidate.modelName;
  if (!model) throw new Error('candidate.model is required');
  const body = JSON.stringify({
    model, stream: true, stream_options: { include_usage: true }, temperature: 0, max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });
  const reservedCny = reserveCallCostCny(candidate, exchangeRate, { bodyBytes: Buffer.byteLength(body, 'utf8'), maxTokens });
  let reservation;
  try {
    const meta = { reservedCny, channelId: candidate.channelId, model, listingId: candidate.listingId ?? null, taskId };
    reservation = paced ? await reserveProbePaced(config, meta) : reserveProbe(config, meta);
  } catch (err) {
    return { ok: false, code: err?.code || 'RESERVE_FAILED', error: safeError(err?.message || err), channelId: candidate.channelId, model, taskId };
  }
  const startedAt = clock();
  let response = null;
  let requestId = null;
  let measured = null;
  try {
    const res = await fetchImpl(`${config.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${channelScopedKey(creds.apiKey, candidate.channelId)}`,
        'Content-Type': 'application/json', Accept: 'text/event-stream',
      },
      body, signal: AbortSignal.timeout(Math.max(10000, Number(timeoutMs || config.probes?.benchTimeoutMs || config.probes?.requestTimeoutMs || 180000))),
    });
    response = res;
    requestId = res.headers.get('x-oneapi-request-id') || res.headers.get('x-request-id') || null;
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      let message = text;
      try { const j = JSON.parse(text); message = j?.error?.message || j?.message || text; } catch { /* keep text */ }
      const actualCny = estimateCallCostCny(candidate, exchangeRate, null);
      settleProbe(config, reservation, { actualCny: null, ok: false, usage: null, requestId, channelId: candidate.channelId, model, listingId: candidate.listingId ?? null, taskId, httpStatus: res.status });
      return { ok: false, httpStatus: res.status, error: safeError(message || `HTTP ${res.status}`), channelId: candidate.channelId, model, taskId, requestId, latencyMs: clock() - startedAt, reservedCny, actualCny: actualCny ?? null };
    }
    measured = await consumeSseStream(res.body, { clock, requestStartedAt: startedAt });
    const actualCny = estimateCallCostCny(candidate, exchangeRate, measured.usage);
    const ok = measured.complete;
    settleProbe(config, reservation, { actualCny, ok, usage: measured.usage, requestId, channelId: candidate.channelId, model, listingId: candidate.listingId ?? null, taskId, httpStatus: res.status });
    const finishError = measured.eventErrors.length ? measured.eventErrors[0]
      : (ok ? null : (!measured.usage ? 'stream_usage_missing' : (!measured.finishReason && !measured.sawDone ? 'stream_incomplete' : (!measured.firstTokenAt ? 'stream_no_content' : 'stream_invalid'))));
    return {
      ok, httpStatus: res.status, error: ok ? null : finishError, channelId: candidate.channelId, model, taskId, requestId,
      reservedCny, actualCny: Number.isFinite(actualCny) ? actualCny : null, ...measured,
      latencyMs: measured.totalMs,
    };
  } catch (err) {
    const code = err?.name === 'TimeoutError' ? 'TIMEOUT' : (err?.name === 'AbortError' ? 'ABORTED' : (err?.cause?.code || err?.message || 'NETWORK_ERROR'));
    try { settleProbe(config, reservation, { actualCny: null, ok: false, usage: measured?.usage || null, requestId, channelId: candidate.channelId, model, listingId: candidate.listingId ?? null, taskId, httpStatus: response?.status || 0 }); } catch { /* ledger write failure must not hide probe error */ }
    return { ok: false, error: safeError(`network: ${code}`), channelId: candidate.channelId, model, taskId, requestId, reservedCny, actualCny: null, latencyMs: clock() - startedAt, ...(measured || {}) };
  }
}

/** Wait until the short-window request budget has room for a concurrent batch. */
async function waitForBatchCapacity(config, batchSize, { clock = () => Date.now() } = {}) {
  const max = Math.max(1, Math.floor(Number(config.probes?.maxRequestsPerMinute || 4)));
  const windowMs = Math.max(1000, Number(config.probes?.rateWindowMs || 60000));
  if (batchSize > max) throw new Error(`并发 ${batchSize} 超过探针安全窗口 ${max}/分钟；请降低并发`);
  const ledger = path.join(config.paths.state, 'probe-ledger.jsonl');
  for (;;) {
    let recent = [];
    if (fs.existsSync(ledger)) {
      recent = fs.readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter((e) => e?.kind === 'reserved' && Number.isFinite(Date.parse(e.ts))).map((e) => Date.parse(e.ts))
        .filter((t) => t > clock() - windowMs);
    }
    if (recent.length + batchSize <= max) return;
    const oldestRelevant = recent.sort((a, b) => a - b)[Math.max(0, recent.length + batchSize - max - 1)];
    const waitMs = Math.min(windowMs, Math.max(200, oldestRelevant + windowMs - clock() + 120));
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

/** Fresh public budget-qualified rows (budget only), used to self-test panel-rejected lines too. */
function budgetCandidates(snapshot, model, exchangeRate, config) {
  const profile = { outputShare: config.usageProfile.outputShare, cacheHitShare: 0 };
  const cap = Number(config.budget.maxCostPer100mCny);
  return (snapshot?.rows || [])
    .filter((r) => r.model === model && r.listingAvailability === 1 && !r.supplierDisabled && !r.userDisabled && r.chargeType === 'per_token' && r.currency === 'USD' && r.unit === 'per_1m_tokens' && safePriceCheck(r))
    .map((row) => annotateCandidate(row, { exchangeRate, profile, budget: config.budget, config }))
    .filter((c) => c.metadataStable && c.priceQualified && c.forecast.primaryPer100mCny <= cap && c.forecast.peakStressPer100mCny <= cap);
}

export function buildBenchTargets({ snapshot, models, exchangeRate, config, channelIds = [], includeUnhealthy = false }) {
  const targets = [];
  for (const model of models) {
    const healthy = rankBudgetChannels({ snapshot, model, exchangeRate, config });
    let rows = [...healthy];
    if (includeUnhealthy) {
      const raw = budgetCandidates(snapshot, model, exchangeRate, config);
      const seen = new Set(healthy.map((x) => x.channelId));
      // Add budget-qualified lines rejected by panel health, marked explicitly.
      for (const c of raw.filter((x) => !seen.has(x.channelId))) {
        rows.push({ channelId: c.channelId, listingId: c.listingId, model: c.model, supplierId: c.supplierId, priority: null, pricePer100mCny: c.forecast.primaryPer100mCny, peakStressPer100mCny: c.forecast.peakStressPer100mCny, priceTier: c.priceTier, successRate24hRaw: c.successRate24hRaw, successRate7dRaw: c.successRate7dRaw, calls24h: c.calls24h, avgTtftMs24h: c.avgTtftMs24h, panelThroughputTps: c.throughputTps ?? null, channelQualityScore: null, reliabilityPct: null, panelHealthRejected: true });
      }
    }
    for (const r of rows) {
      const id = channelIds.length ? channelIds.map(Number) : null;
      if (id && !id.includes(r.channelId)) continue;
      const annotated = rawAnnotated(snapshot, model, r.channelId, exchangeRate, config);
      if (!annotated) continue;
      targets.push({ model, channelId: r.channelId, listingId: r.listingId, candidate: { ...annotated, ...r }, panel: { tps: annotated.throughputTps ?? null, ttftMs: annotated.avgTtftMs24h ?? null, success24hRaw: annotated.successRate24hRaw, success7dRaw: annotated.successRate7dRaw, calls24h: annotated.calls24h, description: annotated.description || '' }, ranked: healthy.some((h) => h.channelId === r.channelId) });
    }
  }
  return targets;
}

function rawAnnotated(snapshot, model, channelId, exchangeRate, config) {
  const row = (snapshot?.rows || []).find((r) => r.model === model && r.channelId === channelId && r.listingAvailability === 1 && !r.supplierDisabled && !r.userDisabled);
  if (!row) return null;
  return annotateCandidate(row, { exchangeRate, profile: { outputShare: config.usageProfile.outputShare, cacheHitShare: 0 }, budget: config.budget, config });
}

/**
 * Run the self-test. samples = number of sequential rounds (or concurrent batches if concurrency>1).
 * With concurrency>1 each channel gets exactly concurrency simultaneous requests per round;
 * the existing 4/min probe safety window is respected by waiting first, not by serializing the batch.
 */
export async function runChannelBench({
  config, creds, models = ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash'], samples = 1, maxTokens = 512,
  concurrency = 1, channelIds = [], includeUnhealthy = false, prompt = DEFAULT_BENCH_PROMPT,
  log = () => {}, clock = () => Date.now(), fetchImpl = fetch, snapshot: snapshotIn = null, exchangeRate: rateIn = null,
} = {}) {
  const status = rateIn === null ? await fetchStatus(config.baseUrl) : null;
  const exchangeRate = rateIn === null ? status.usdExchangeRate : rateIn;
  const snapshot = snapshotIn || await fetchMarketSnapshot({ baseUrl: config.baseUrl, apiKey: creds.apiKey, pageSize: config.market.pageSize });
  const targets = buildBenchTargets({ snapshot, models, exchangeRate, config, channelIds, includeUnhealthy });
  if (!targets.length) throw new Error('没有可自测的目标渠道；检查模型名/渠道筛选或市场快照。');
  const startedAt = nowIso(new Date(clock()));
  const beforeLedger = ledgerStatus(config, new Date(clock()));
  log(`渠道自测：${targets.length} 个 模型×渠道；每目标 ${samples} 轮 × 并发 ${concurrency}；max_tokens=${maxTokens}；单次超时上限 ${Math.round((config.probes?.benchTimeoutMs || config.probes?.requestTimeoutMs || 180000) / 1000)}s；今日账本承诺 ¥${beforeLedger.committedCny.toFixed(6)} / ¥${beforeLedger.capCny.toFixed(2)}`);
  const attempts = [];
  for (const t of targets) {
    const channelAttempts = [];
    for (let s = 1; s <= samples; s++) {
      if (concurrency > 1) await waitForBatchCapacity(config, concurrency, { clock });
      const batch = Array.from({ length: concurrency }, (_, i) => measureChannelRequest({
        config, creds, candidate: t.candidate, exchangeRate, taskId: `bench:${t.model}:${t.channelId}:s${s}:c${i + 1}`,
        prompt, maxTokens, paced: concurrency === 1, clock, fetchImpl,
      }));
      const batchResults = await Promise.all(batch);
      for (const r of batchResults) {
        const a = { ...r, sample: s, concurrency, requestedAt: nowIso(new Date(clock())) };
        attempts.push(a); channelAttempts.push(a);
        if (r.code === 'PROBE_BUDGET_EXCEEDED') break;
        log(`  ${r.ok ? '✓' : '✗'} ${t.model} #${t.channelId} c${concurrency} s${s}: ${r.ok ? `TTFT ${(r.ttftMs / 1000).toFixed(2)}s，生成 ${r.decodeTps} tok/s，端到端 ${r.endToEndTps} tok/s，输出 ${r.outputTokens} tokens` : r.error}`);
      }
      if (channelAttempts.some((x) => x.code === 'PROBE_BUDGET_EXCEEDED')) break;
    }
    if (attempts.some((x) => x.code === 'PROBE_BUDGET_EXCEEDED')) { log('今日探针预算已达硬闸，停止自测。'); break; }
    t.rounds = channelAttempts;
  }
  const groups = new Map();
  for (const a of attempts) {
    const key = `${a.model}|${a.channelId}|${a.concurrency}`;
    const g = groups.get(key) || { model: a.model, channelId: a.channelId, concurrency: a.concurrency, total: 0, succeeded: 0, failed: 0, ttft: [], decode: [], e2e: [], outputs: [], errors: {} };
    g.total++;
    if (a.ok) {
      g.succeeded++;
      for (const [arr, v] of [[g.ttft, a.ttftMs], [g.decode, a.decodeTps], [g.e2e, a.endToEndTps], [g.outputs, a.outputTokens]]) if (Number.isFinite(v)) arr.push(v);
    } else {
      g.failed++;
      const code = a.httpStatus === 429 ? 'http_429' : (a.error || 'failed').slice(0, 110);
      g.errors[code] = (g.errors[code] || 0) + 1;
    }
    groups.set(key, g);
  }
  const summary = [...groups.values()].map((g) => {
    const t = targets.find((x) => x.model === g.model && x.channelId === g.channelId);
    return {
      model: g.model, channelId: g.channelId, concurrency: g.concurrency, samples: g.total, succeeded: g.succeeded, failed: g.failed,
      successPct: round((g.succeeded / g.total) * 100, 1),
      ttftMedianMs: g.ttft.length ? round(median(g.ttft), 0) : null, ttftMinMs: g.ttft.length ? Math.min(...g.ttft) : null, ttftMaxMs: g.ttft.length ? Math.max(...g.ttft) : null,
      decodeTpsMedian: g.decode.length ? round(median(g.decode), 1) : null, decodeTpsMin: g.decode.length ? round(Math.min(...g.decode), 1) : null, decodeTpsMax: g.decode.length ? round(Math.max(...g.decode), 1) : null,
      endToEndTpsMedian: g.e2e.length ? round(median(g.e2e), 1) : null, outputTokensMedian: g.outputs.length ? round(median(g.outputs), 1) : null,
      errors: g.errors,
      panel: t?.panel || null, ranked: t?.ranked ?? null, panelHealthRejected: t?.candidate?.panelHealthRejected ?? false,
      predictedPricePer100mCny: t?.candidate?.forecast?.primaryPer100mCny ?? null, peakStressPer100mCny: t?.candidate?.forecast?.peakStressPer100mCny ?? null,
    };
  });
  const afterLedger = ledgerStatus(config, new Date(clock()));
  const report = {
    schema: 'a6ops.channel-bench.v1', startedAt, finishedAt: nowIso(new Date(clock())),
    prompt, maxTokens, samples, concurrency, exchangeRate, rateSource: rateIn === null ? 'live_a6_status' : 'input',
    methodology: {
      ttft: '请求发出到首个非空推理/正文/工具流式增量的毫秒数（自测，不是面板TTFT）。',
      decodeTps: '流式 usage.completion_tokens ÷ (最后非空增量时间 − 首增量时间)；包含推理token，反映生成阶段速度。',
      endToEndTps: 'completion_tokens ÷ 整次请求耗时；包含等待首字与网络收尾。',
      success: '仅统计本次自测：HTTP成功、usage可用、流正常结束且至少一个输出token。单样本/小并发只作实测锚点，不替代面板24h/7d统计。',
      caveat: '测试走原Key渠道定向自测，会受平台自测频率限制；与管理用pin的普通调用不完全等价。并发测试严格遵守本地探针窗口，遇429如实记失败、不重试。价格、面板成功率/TTFT/TPS仅为对照，不作自测结果。',
    },
    ledger: { before: beforeLedger, after: afterLedger, notes: '承诺=每次付费请求预留取大者累计，包含失败/429预留；actualEstimateCny为usage估算不是账单。' },
    summary, attempts,
  };
  ensureDir(config.paths.reports); ensureDir(config.paths.state);
  writeJson(path.join(config.paths.reports, 'channel-bench-latest.json'), report);
  writeText(path.join(config.paths.reports, 'channel-bench-latest.md'), buildBenchMarkdown(report));
  writeJson(path.join(config.paths.state, 'channel-bench-latest.json'), report);
  appendJsonl(path.join(config.paths.state, 'channel-bench-history.jsonl'), { at: report.finishedAt, targets: targets.length, samples, maxTokens, concurrency, ledgerBefore: beforeLedger, ledgerAfter: afterLedger, results: summary });
  return report;
}

export function buildBenchMarkdown(report) {
  const L = [];
  L.push(`# A6API 渠道自测（自己发请求，不照抄面板）— ${report.finishedAt}`);
  L.push('');
  L.push('**口径**：同一短中文生成 prompt，`stream=true` 非缓存优先；TTFT＝发出请求到首个非空流式增量；**生成速度**＝`completion_tokens ÷（最后增量−首个增量）`；端到端＝`completion_tokens ÷ 总耗时`。所有调用前先写入预算账本，无隐藏重试；429/失败如实计入。单次自测只是实测锚点，不等于长期SLA，也不能替代官方模型评测。');
  L.push('');
  L.push(`- 参数：max_tokens=${report.maxTokens}；每目标 ${report.samples} 轮；并发 ${report.concurrency}；生成时间 ${report.startedAt} → ${report.finishedAt}`);
  L.push(`- 今日探针账本（自测等所有付费探针共用¥${report.ledger.after.capCny}/天硬闸）：承诺 ¥${report.ledger.after.committedCny.toFixed(6)} / ¥${report.ledger.after.capCny.toFixed(2)}，按usage估算实耗 ¥${report.ledger.after.actualEstimateCny.toFixed(6)}（估算非账单）。`);
  L.push('');
  L.push('| 模型 | 渠道 | 并发 | 成功/样本 | TTFT 中位(范围) | 自测生成 tok/s（中位，最小–最大） | 端到端 tok/s | 输出 tok 中位 | 面板TPS对照 | 面板成功率24h/7d | 预测¥/亿 | 备注 |');
  L.push('|---|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---|');
  for (const r of report.summary) {
    const p = r.panel || {};
    const note = [r.ranked ? '新规则池内合格' : '仅预算合格/面板健康筛除', r.panelHealthRejected ? '自测复核对象' : ''].filter(Boolean).join('；');
    L.push(`| \`${r.model}\` | #${r.channelId} | ${r.concurrency} | ${r.succeeded}/${r.samples} (${r.successPct}%) | ${r.ttftMedianMs === null ? '—' : `${(r.ttftMedianMs / 1000).toFixed(2)}s (${(r.ttftMinMs / 1000).toFixed(2)}–${(r.ttftMaxMs / 1000).toFixed(2)}s)`} | ${r.decodeTpsMedian === null ? '—' : `${r.decodeTpsMedian} (${r.decodeTpsMin}–${r.decodeTpsMax})`} | ${r.endToEndTpsMedian === null ? '—' : r.endToEndTpsMedian} | ${r.outputTokensMedian ?? '—'} | ${Number.isFinite(p.tps) ? p.tps : '—'} | ${Number.isFinite(p.success24hRaw) ? (p.success24hRaw / 100).toFixed(2) : '—'}% / ${Number.isFinite(p.success7dRaw) ? (p.success7dRaw / 100).toFixed(2) : '—'}% | ${Number.isFinite(r.predictedPricePer100mCny) ? r.predictedPricePer100mCny.toFixed(3) : '—'} | ${note} |`);
  }
  L.push('');
  const failures = report.summary.filter((r) => r.failed > 0);
  if (failures.length) {
    L.push('## 自测失败（不隐藏）'); L.push('');
    for (const r of failures) L.push(`- ${r.model} #${r.channelId} 并发${r.concurrency}：失败 ${r.failed}/${r.samples}：${Object.entries(r.errors).map(([k, v]) => `${k}×${v}`).join('；')}`);
    L.push('');
  }
  L.push('## 解读边界'); L.push('');
  L.push('- 自测走的是渠道定向请求格式，和管理用 pin 的普通调用共享账户额度但不完全等价；自测频率受限（本地4次/分钟安全窗），并发2等小规模只说明这些请求成功/快慢，不证明可承载高并发。');
  L.push('- 输出 token 含模型推理 token；只要推理内容正常流式输出，按完整 completion_tokens 计算生成速度。不同模型能力/推理长度不同，应按模型自身能力和实际任务要求判断，而非统一要求同 tok/s。');
  L.push('- 面板TTFT/TPS/成功率只作对照，都是观测值不是保证；自测失败可能是客户端网络、平台自测限流或渠道本身，需结合错误码判断。');
  L.push('- 本工具只测量速度与本次请求成功；不评智商、不写路由、不改 pin/DSH。');
  L.push('');
  return L.join('\n');
}
