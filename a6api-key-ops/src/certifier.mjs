import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { loadCredentials } from './credentials.mjs';
import { fetchControlInventory } from './control.mjs';
import { fetchMarketSnapshot, fetchStatus } from './market.mjs';
import { annotateCandidate } from './screening.mjs';
import { rankBudgetChannels } from './budget-guard.mjs';
import { ledgerStatus } from './ledger.mjs';
import { startLedgerProxy, inspectRuntime, runUpstreamTask, withLock } from './upstream.mjs';
import {
  certificationStatus, loadQualityRegistry, qualityKey, qualitySuite, recordQualityEvidence, saveQualityRegistry,
} from './quality-gate.mjs';
import { appendJsonl, ensureDir, fmtCny, localDate, nowIso, readJson, safeErrorMessage, writeJson, writeText } from './util.mjs';

/** Pure queue builder. Only complete official splits count; sampled smoke results are never evidence. */
export function buildQualityQueue({ config, registry, snapshot, inventory, exchangeRate, now = new Date() }) {
  const gate = qualitySuite(config);
  const expectedVersion = config.upstreamBenchmark?.expectedVersion;
  const ttlMs = Number(gate.certificateTtlHours) * 3600 * 1000;
  const leadMs = Math.max(0, Number(gate.refreshBeforeHours ?? 24)) * 3600 * 1000;
  const staleBefore = now.getTime() - Math.max(0, ttlMs - leadMs);
  const subscriptions = inventory.subscriptions || [];
  const poolModels = new Set(subscriptions.map((s) => s.model).filter(Boolean));
  const preferred = (gate.priorityModels || []).filter((m) => poolModels.has(m));
  const models = [...new Set([...preferred, ...poolModels])];
  const queue = [];
  for (const model of models) {
    const ranked = rankBudgetChannels({ snapshot, model, exchangeRate, config });
    if (!ranked.length) continue;
    const serving = new Set();
    for (const s of subscriptions) {
      if (s.model !== model) continue;
      for (const c of s.channels || []) if (c.routeEffective !== false) serving.add(c.channelId);
    }
    const ordered = [...ranked].sort((a, b) => Number(serving.has(b.channelId)) - Number(serving.has(a.channelId)));
    for (const c of ordered) {
      const record = registry.records[qualityKey(c.channelId, model)];
      for (const task of gate.tasks) {
        const ev = record?.evidence?.[task.id];
        const ts = Date.parse(ev?.evaluatedAt || '');
        const fresh = Number.isFinite(ts) && ts >= staleBefore;
        const structurallyComplete = ev?.ok === true && ev.fullSplit === true
          && ev.n === task.expectedSamples && ev.officialTestSize === task.expectedSamples
          && ev.upstreamVersion === expectedVersion
          && ev.metric === task.metric && Number.isFinite(ev.value)
          && (task.taskVersion == null || ev.taskVersion === task.taskVersion);
        if (structurallyComplete && fresh) continue;
        queue.push({
          model, channelId: c.channelId, listingId: c.listingId, supplierId: c.supplierId,
          predictedPricePer100mCny: c.pricePer100mCny, serving: serving.has(c.channelId),
          taskId: task.id, label: task.label || task.id, metric: task.metric,
          expectedSamples: task.expectedSamples, taskVersion: task.taskVersion ?? null,
          fullSplit: true, listingIdForProbe: c.listingId,
        });
      }
    }
  }
  return queue;
}

export function summarizeQualityRegistry(config, registry, now = new Date()) {
  const gate = qualitySuite(config);
  const records = Object.entries(registry.records || {}).map(([key, rec]) => ({
    key, channelId: rec.channelId, model: rec.model, ...certificationStatus(rec, config, now),
  }));
  const byModel = {};
  for (const r of records) {
    if (!byModel[r.model]) byModel[r.model] = { certified: [], pending: [], expired: [] };
    if (r.eligible) byModel[r.model].certified.push(r.channelId);
    else if (r.status === 'EXPIRED') byModel[r.model].expired.push(r.channelId);
    else byModel[r.model].pending.push(r.channelId);
  }
  return {
    generatedAt: nowIso(now), policyVersion: gate.version || null,
    enforcedModels: registry.enforcedModels || [],
    thresholdsApproved: gate.tasks.every((t) => typeof gate.thresholds?.[t.id] === 'number'),
    thresholds: Object.fromEntries(gate.tasks.map((t) => [t.id, gate.thresholds?.[t.id] ?? null])),
    tasks: gate.tasks.map((t) => ({ id: t.id, expectedSamples: t.expectedSamples, metric: t.metric, taskVersion: t.taskVersion ?? null })),
    certificateTtlHours: gate.certificateTtlHours ?? null,
    records, byModel,
  };
}

export function buildQualityMarkdown(report) {
  const L = [];
  L.push(`# A6API 官方质量认证 — ${report.date} ${report.time}`);
  L.push('');
  L.push(`**结论：${report.summary.completedJobs ? `新增 ${report.summary.completedJobs} 项完整官方证据` : '本轮没有新增完整证据'}。认证启用模型：${report.registry.enforcedModels.length ? report.registry.enforcedModels.map((m) => `\`${m}\``).join('、') : '尚无（仅预算守卫临时模式）'}。**`);
  L.push('');
  L.push('规则：仅使用上游官方题面与官方评分；必须跑完整官方测试集、样本数与版本一致、达到事先批准的质量地板且证书未过有效期。未完成、网络失败、小样本、未批准门槛都不算认证。');
  L.push('');
  L.push(`- 测评日闸：¥${report.ledger.capCny}/天；今日已承诺 ¥${Number(report.ledger.committedCny).toFixed(6)}，按 usage 估算实耗 ¥${Number(report.ledger.actualEstimateCny).toFixed(6)}（估算非账单），剩余承诺额度约 ¥${Number(report.ledger.remainingCny).toFixed(6)}。`);
  L.push(`- 本轮新增账本调用 ${report.runSpend.calls} 次；估算实耗 ${fmtCny(report.runSpend.actualEstimateCny, 6)}。`);
  L.push(`- 质量门槛已批准：${report.registry.thresholdsApproved ? `是（${Object.entries(report.registry.thresholds || {}).map(([k, v]) => `${k} ≥ ${v === null ? '未批准' : (v * 100).toFixed(0) + '%'}`).join('；')}）` : '否（未批准的阈值不会使任何渠道获得质量资格）'}；证书有效期 ${report.registry.certificateTtlHours ?? '—'} 小时。`);
  L.push(`- 执行策略：最多启动 ${report.maxJobsPerRun ?? '—'} 项/轮，优先凑齐同一模型两家供应商的完整官方套件；旧于刷新窗口的证据重新实测，证书到期时刻取最旧完成任务的时间加 TTL。`);
  L.push('');
  if (report.queue?.length) {
    L.push('## 今日优先队列（只列前 20 项）'); L.push('');
    L.push('| 优先级 | 模型 | 渠道 | 任务 | 官方样本数 | 当前是否承载生产 | 状态 |');
    L.push('|---:|---|---:|---|---:|---|---|');
    report.queue.slice(0, 20).forEach((j, i) => L.push(`| ${i + 1} | \`${j.model}\` | #${j.channelId} | ${j.taskId} | ${j.expectedSamples} | ${j.serving ? '是' : '否'} | ${j.status || 'pending'} |`));
    L.push('');
  }
  if (report.attempts?.length) {
    L.push('## 本轮实际执行'); L.push('');
    for (const a of report.attempts) L.push(`- ${a.ok ? '✓' : '✗'} #${a.channelId} \`${a.model}\` ${a.taskId}：${a.ok ? `${(a.value * 100).toFixed(2)}%（${a.n} 题）` : safeErrorMessage(a.error || 'failed')}；估算 ${fmtCny(a.actualEstimateCny ?? 0, 6)}`);
    L.push('');
  }
  L.push('## 认证记录'); L.push('');
  if (!report.registry.records.length) L.push('暂无记录。');
  for (const r of report.registry.records) {
    const tasks = r.tasks.map((t) => `${t.taskId}=${t.value === null ? '—' : (t.value * 100).toFixed(2) + '%'}(${t.n ?? '—'}/${t.expectedSamples ?? '—'})`).join('；');
    L.push(`- #${r.channelId} \`${r.model}\`：**${r.status}**；${tasks || '无证据'}${r.reasons.length ? `；原因：${r.reasons.join(', ')}` : ''}`);
  }
  L.push('');
  L.push('## 边界'); L.push('');
  L.push('- 每日 ¥1 只够滚动认证，不可能把所有 Key × 模型 × 候选都全量跑完；队列按现役/高消费模型优先，共用“渠道 × 模型”证据。');
  L.push('- 模型通过官方测试不代表在所有任务永不犯错，也不证明渠道一定是官方直连；它是可复查的官方行为证据。');
  L.push('- 只有每 15 分钟的路由执行器能写生产池；本认证任务只写质量证据、台账、进度和报告，不直接改 A6 路由。');
  L.push('');
  return L.join('\n');
}

export function writeQualityReport(config, report) {
  ensureDir(config.paths.reports); ensureDir(config.paths.state);
  writeJson(path.join(config.paths.reports, 'quality-latest.json'), report);
  writeJson(path.join(config.paths.state, 'quality-latest.json'), report);
  const md = buildQualityMarkdown(report);
  writeText(path.join(config.paths.reports, 'quality-latest.md'), md);
  return md;
}

/**
 * Budgeted official certification worker. It NEVER writes A6 token/pool configuration.
 * Each upstream request goes through the ledger bridge; ledger cap is the hard daily spend stop.
 */
export async function runQualityCertification({ config = loadConfig(), creds = loadCredentials(), log = console.log, maxJobs = null, now = new Date(), snapshot: snapshotIn = null, inventory: inventoryIn = null } = {}) {
  const gate = qualitySuite(config);
  const runtime = inspectRuntime(config);
  if (!runtime.ok) throw new Error(runtime.error);
  if (!creds.apiKey) throw new Error('缺少 A6API_API_KEY；未发送任何付费请求。');
  ensureDir(config.paths.state);
  const logFile = path.join(config.paths.state, 'quality-run.log');
  const progressFile = path.join(config.paths.state, 'quality-progress.json');
  const emit = (...args) => {
    log(...args);
    try { fs.appendFileSync(logFile, `[${nowIso()}] ${args.join(' ')}\n`, 'utf8'); } catch { /* console remains authoritative */ }
  };
  return withLock(config, async () => {
    const date = localDate(now, config.timezone);
    const progress = {
      schema: 'a6ops.quality-progress.v1', running: true, pid: process.pid, startedAt: nowIso(),
      updatedAt: nowIso(), date, stage: 'fetching_market', queueLength: null, maxJobs: null,
      executed: 0, completed: 0, failed: 0, currentJob: null, lastAttempt: null, stopReason: null,
    };
    const saveProgress = (patch = {}) => {
      Object.assign(progress, patch, { updatedAt: nowIso() });
      try { writeJson(progressFile, progress); } catch { /* observability must never break a paid run */ }
    };
    saveProgress();
    emit(`官方完整认证开始：${date}；pid=${process.pid}；当日测评硬闸 ¥${config.budget.probeDailyCapCny}/天；日志 ${logFile}`);
    const rateInfo = await fetchStatus(config.baseUrl);
    const exchangeRate = rateInfo.usdExchangeRate;
    const snapshot = snapshotIn || await fetchMarketSnapshot({
      config: undefined, baseUrl: config.baseUrl, apiKey: creds.apiKey,
      snapshotPath: path.join(config.paths.state, 'market-latest.json.gz'), pageSize: config.market.pageSize, log,
    });
    if (!snapshot.completeEnough || snapshot.coverage < (config.market.coverageMin ?? 0.98)) throw new Error(`公开市场覆盖不足；不启动付费认证。`);
    const inventory = inventoryIn || await fetchControlInventory({ config, creds, now });
    let registry = loadQualityRegistry(config);
    let queue = buildQualityQueue({ config, registry, snapshot, inventory, exchangeRate, now });
    const before = ledgerStatus(config, now);
    const attempts = [];
    const explicitLimit = maxJobs !== null && Number.isInteger(maxJobs);
    // A completed-run cap controls cost/time. A small allowance of extra starts
    // covers a transient supplier failure without letting it consume the whole day.
    const limitCompleted = explicitLimit ? Math.max(0, maxJobs) : Number(gate.maxJobsPerRun || Infinity);
    const limitStarts = explicitLimit ? limitCompleted : Number(gate.maxJobStartsPerRun || limitCompleted);
    const failedChannels = new Set();
    let completedJobs = 0;
    saveProgress({ stage: 'starting_bridge', queueLength: queue.length, maxJobs: Number.isFinite(limitCompleted) ? limitCompleted : null, maxJobStarts: Number.isFinite(limitStarts) ? limitStarts : null });
    const proxy = await startLedgerProxy({ config, creds, exchangeRate });
    let stopReason = null;
    let executed = 0;
    try {
      for (const job of queue) {
        if (failedChannels.has(`${job.model}|${job.channelId}`)) continue;
        if (completedJobs >= limitCompleted) { stopReason = 'max_completed_jobs_reached'; break; }
        if (executed >= limitStarts) { stopReason = 'max_job_starts_reached'; break; }
        if (ledgerStatus(config).remainingCny <= 0.000000001) { stopReason = 'evaluation_budget_exhausted'; break; }
        const raw = snapshot.rows.find((r) => r.channelId === job.channelId && r.model === job.model && r.listingAvailability === 1 && !r.supplierDisabled && !r.userDisabled);
        if (!raw) { stopReason = 'listing_disappeared'; continue; }
        const candidate = annotateCandidate(raw, { exchangeRate, profile: { outputShare: config.usageProfile.outputShare }, budget: config.budget, config });
        const task = gate.tasks.find((t) => t.id === job.taskId);
        const stamp = nowIso(new Date()).replace(/[:.]/g, '-');
        const outDir = path.join(config.paths.runs, 'quality', date, `${job.channelId}-${job.model.replace(/[^A-Za-z0-9_.-]/g, '_')}-${task.id}-${stamp}`);
        const ledgerBefore = ledgerStatus(config);
        proxy.state.candidate = candidate;
        proxy.state.taskId = `quality-${job.channelId}-${job.model.replace(/[^A-Za-z0-9_.-]/g, '_')}-${task.id}`;
        proxy.state.requestCount = 0;
        proxy.state.error = null;
        proxy.state.attemptsTotal = 0;
        proxy.state.retriesTotal = 0;
        proxy.state.transientErrors = [];
        saveProgress({ stage: 'running_job', currentJob: { startedAt: nowIso(), channelId: job.channelId, model: job.model, taskId: task.id, expectedSamples: task.expectedSamples, index: executed + 1 }, stopReason: null });
        emit(`  [质量 ${executed + 1}] #${job.channelId} ${job.model} → 官方 ${task.id}（完整 ${task.expectedSamples} 题）…`);
        let result;
        try {
          result = await runUpstreamTask({ config, task, limit: null, candidate, proxy, exchangeRate, outDir, log: emit });
        } catch (err) {
          result = { ok: false, error: safeErrorMessage(err), elapsedMs: 0 };
          proxy.state.error = result.error;
        }
        executed++;
        const ledgerAfter = ledgerStatus(config);
        const actualEstimateCnyDelta = Math.max(0, ledgerAfter.actualEstimateCny - ledgerBefore.actualEstimateCny);
        const attempt = {
          at: nowIso(new Date()), date, ok: result.ok === true, channelId: job.channelId, model: job.model,
          taskId: task.id, fullSplit: true, expectedSamples: task.expectedSamples,
          n: result.n ?? null, value: result.value ?? null, metric: result.metric ?? task.metric,
          elapsedMs: result.elapsedMs ?? null, actualEstimateCny: actualEstimateCnyDelta,
          error: result.ok ? null : safeErrorMessage(result.error || proxy.state.error || 'official run failed'),
          output: result.output ?? null, requests: proxy.state.requestCount,
          networkAttempts: proxy.state.attemptsTotal, transientRetries: proxy.state.retriesTotal,
          transientErrors: proxy.state.transientErrors.slice(0, 20),
        };
        attempts.push(attempt);
        appendJsonl(path.join(config.paths.state, 'quality-attempts.jsonl'), attempt);
        saveProgress({
          stage: 'between_jobs', currentJob: null, executed, completed: progress.completed + (result.ok ? 1 : 0),
          failed: progress.failed + (result.ok ? 0 : 1),
          lastAttempt: { at: attempt.at, ok: attempt.ok, channelId: job.channelId, model: job.model, taskId: task.id, n: attempt.n, value: attempt.value, elapsedSeconds: Math.round((attempt.elapsedMs || 0) / 1000), requests: attempt.requests, transientRetries: attempt.transientRetries, actualEstimateCny: attempt.actualEstimateCny, error: attempt.error },
        });
        if (result.ok === true) {
          completedJobs++;
          emit(`    ↻ 本项 ${proxy.state.requestCount} 个上游请求完成；传输层重试 ${proxy.state.retriesTotal} 次`);
          // Strict re-validation before persisting; successful exit alone is not enough.
          const evidence = {
            ok: true, taskId: result.taskId, metric: result.metric, value: result.value, stderr: result.stderr,
            n: result.n, officialTestSize: result.officialTestSize, fullSplit: result.fullSplit === true,
            upstreamVersion: result.upstreamVersion, taskVersion: result.taskVersion, upstreamGitHash: result.upstreamGitHash,
            elapsedMs: result.elapsedMs, output: result.output, estimateCny: actualEstimateCnyDelta,
          };
          recordQualityEvidence(registry, { channelId: job.channelId, model: job.model, taskId: task.id, evidence, now: new Date() });
          saveQualityRegistry(config, registry);
          emit(`    ✓ ${(result.value * 100).toFixed(2)}%（${result.n}/${task.expectedSamples}）→ 已写入质量证据`);
        } else {
          emit(`    ✗ ${attempt.error}（传输层重试 ${proxy.state.retriesTotal} 次后仍失败；本轮跳过该渠道其余任务）`);
          if (/探针日预算封顶|PROBE_BUDGET_EXCEEDED|probe budget/i.test(attempt.error)) { stopReason = 'evaluation_budget_exhausted'; break; }
          failedChannels.add(`${job.model}|${job.channelId}`);
          if (/429|capacity|限流|频繁/i.test(attempt.error)) { await new Promise((r) => setTimeout(r, Math.max(1000, Number(config.probes.rateLimitCooldownMs || 65000)))); }
        }
      }
    } finally { await proxy.close(); saveProgress({ stage: 'finalizing', currentJob: null, stopReason }); }
    registry = loadQualityRegistry(config);
    const after = ledgerStatus(config);
    const registrySummary = summarizeQualityRegistry(config, registry, new Date());
    const runSpend = {
      calls: Math.max(0, after.calls - before.calls),
      actualEstimateCny: Math.max(0, after.actualEstimateCny - before.actualEstimateCny),
      committedDeltaCny: Math.max(0, after.committedCny - before.committedCny),
    };
    const report = {
      schema: 'a6ops.quality-report.v1', generatedAt: nowIso(), date, time: now.toISOString(),
      mode: 'CERTIFICATION_ONLY_NO_ROUTE_WRITE', runtime: { version: runtime.version, expectedVersion: gate.expectedVersion || runtime.version },
      maxJobsPerRun: Number.isFinite(limitCompleted) ? limitCompleted : null,
      maxJobStartsPerRun: Number.isFinite(limitStarts) ? limitStarts : null,
      queue: queue.map((j) => ({ ...j, status: attempts.some((a) => a.channelId === j.channelId && a.model === j.model && a.taskId === j.taskId && a.ok) ? 'COMPLETE' : (attempts.some((a) => a.channelId === j.channelId && a.model === j.model && a.taskId === j.taskId) ? 'FAILED_OR_INCOMPLETE' : 'PENDING') })),
      attempts, stopReason, ledger: after, runSpend, registry: registrySummary,
      summary: { queuedJobs: queue.length, executedJobs: executed, completedJobs: attempts.filter((a) => a.ok).length, failedJobs: attempts.filter((a) => !a.ok).length },
    };
    writeQualityReport(config, report);
    saveProgress({ running: false, stage: 'finished', stopReason, executed, completed: report.summary.completedJobs, failed: report.summary.failedJobs, finishedAt: nowIso(), ledger: { committedCny: after.committedCny, remainingCny: after.remainingCny, calls: after.calls } });
    emit(`认证结束：新增完整证据 ${report.summary.completedJobs} 项，失败/不完整 ${report.summary.failedJobs} 项，调用 ${runSpend.calls} 次，估算实耗 ${fmtCny(runSpend.actualEstimateCny, 6)}；今日账本承诺 ${fmtCny(after.committedCny, 6)} / ${fmtCny(after.capCny, 2)}；停止原因 ${stopReason || 'queue_done'}`);
    return report;
  });
}
