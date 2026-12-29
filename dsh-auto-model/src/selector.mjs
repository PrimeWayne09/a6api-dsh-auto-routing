/**
 * A6-aware automatic model selector for DSH.
 *
 * Pure decision core (no I/O) lives at the top of this file so it can be unit
 * tested without touching the live A6 guard or any DSH profile. AutoModelPlanner
 * adds report reading, hysteresis state and durable evidence logs.
 */
import fs from 'node:fs';
import path from 'node:path';

export const ROUTING_GUARD_SCHEMA = 'a6ops.budget-guard.v1';

export function defaultConfig(projectRoot) {
  return {
    provider: 'a6api',
    autoModelId: 'auto',
    displayName: '自动选择',
    initialModel: 'deepseek-v4.1-flash',
    defaultEffort: 'high',
    // Only models configured in the DSH a6api provider may ever be selected.
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' },
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017' },
    ],
    // Deployment-specific values live in config.local.json (ignored) or in
    // the DSH plugin row's config. Open-source defaults stay fail-closed.
    reportPath: '',
    tokenId: null,
    maxReportAgeMs: 45 * 60 * 1000,
    evaluationIntervalMs: 20 * 1000,
    // Retry cadence while DSH's real-model catalog is not ready yet. DSH's
    // pi-ai adapter can transiently answer [] while credentials are starting.
    catalogRetryIntervalMs: 1000,
    challengerStreak: 3,
    challengerMargin: 1.5,
    depthBonusPerChannel: 0.5,
    advanceChallengerOnlyWhileAutoActive: true,
    statePath: path.join(projectRoot, 'var', 'selector-state.json'),
    logPath: path.join(projectRoot, 'var', 'auto-selector.jsonl'),
  };
}

export function mergeConfig(projectRoot, overrides = {}) {
  const base = defaultConfig(projectRoot);
  const merged = { ...base, ...(overrides || {}) };
  merged.models = Array.isArray(overrides?.models) && overrides.models.length > 0 ? overrides.models : base.models;
  if (!merged.initialModel || !merged.models.some((m) => m && m.id === merged.initialModel)) {
    merged.initialModel = merged.models[0]?.id || '';
  }
  for (const key of ['reportPath', 'statePath', 'logPath']) {
    if (typeof merged[key] === 'string' && merged[key].length > 0 && !path.isAbsolute(merged[key])) {
      merged[key] = path.resolve(projectRoot, merged[key]);
    }
  }
  return merged;
}

/**
 * Load config as: built-in defaults < config.local.json (ignored by Git) <
 * explicit overrides from the DSH plugin row. Missing local files are fine;
 * malformed ones are surfaced as `configError` so the selector fails closed.
 */
export function loadConfig(projectRoot, overrides = {}, env = process.env) {
  const localFile = env.DSH_AUTO_MODEL_CONFIG || path.join(projectRoot, 'config.local.json');
  let local = {};
  let configError = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config file must contain a JSON object');
    local = parsed;
  } catch (error) {
    if (error?.code !== 'ENOENT') configError = `cannot load local config ${localFile}: ${error?.message || error}`;
  }
  const merged = mergeConfig(projectRoot, { ...local, ...(overrides || {}) });
  if (configError) merged.configError = configError;
  return merged;
}

/** Return reasons this configuration cannot run safely; empty means valid. */
export function configProblems(config) {
  const problems = [];
  if (!config || typeof config !== 'object') return ['configuration is missing'];
  if (config.configError) problems.push(config.configError);
  if (typeof config.provider !== 'string' || config.provider.length === 0) problems.push('provider must be a non-empty string');
  if (typeof config.autoModelId !== 'string' || config.autoModelId.length === 0) problems.push('autoModelId must be a non-empty string');
  if (!Array.isArray(config.models) || config.models.length === 0) {
    problems.push('models must list at least one { id, name } entry');
  } else {
    const ids = new Set();
    for (const model of config.models) {
      if (!model || typeof model.id !== 'string' || model.id.length === 0 || typeof model.name !== 'string' || model.name.length === 0) {
        problems.push('every model needs non-empty string id and name');
      } else if (ids.has(model.id)) {
        problems.push(`duplicate model id ${model.id}`);
      } else {
        ids.add(model.id);
      }
    }
    if (!ids.has(config.initialModel)) problems.push('initialModel must name one of models');
  }
  if (typeof config.reportPath !== 'string' || config.reportPath.trim().length === 0) problems.push('reportPath is required (point it at your routing-guard-latest.json)');
  else if (config.reportPath.includes('REPLACE_WITH_')) problems.push('reportPath still contains the example placeholder');
  if (!Number.isSafeInteger(config.tokenId) || config.tokenId <= 0) problems.push('tokenId must be a positive integer identifying your pool in the report');
  if (!Number.isFinite(config.maxReportAgeMs) || config.maxReportAgeMs <= 0) problems.push('maxReportAgeMs must be > 0');
  if (!Number.isFinite(config.evaluationIntervalMs) || config.evaluationIntervalMs <= 0) problems.push('evaluationIntervalMs must be > 0');
  if (!Number.isFinite(config.catalogRetryIntervalMs) || config.catalogRetryIntervalMs <= 0) problems.push('catalogRetryIntervalMs must be > 0');
  if (!Number.isSafeInteger(config.challengerStreak) || config.challengerStreak < 1) problems.push('challengerStreak must be an integer >= 1');
  if (!Number.isFinite(config.challengerMargin) || config.challengerMargin < 0) problems.push('challengerMargin must be >= 0');
  if (!Number.isFinite(config.depthBonusPerChannel) || config.depthBonusPerChannel < 0) problems.push('depthBonusPerChannel must be >= 0');
  if (typeof config.defaultEffort !== 'string' || config.defaultEffort.length === 0) problems.push('defaultEffort must be a non-empty string');
  return problems;
}

export function displayNameOf(config, modelId) {
  return config.models.find((m) => m.id === modelId)?.name || modelId;
}

function finite(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function round(n, digits = 3) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

/**
 * Independently recompute the A6 channel health/budget gates from raw metrics.
 * Missing or malformed TTFT/success/calls fails closed.
 */
export function checkChannel(ch, quality = {}, budget = {}) {
  const reasons = [];
  const maxPrice = finite(budget.maxPriceCny) ? budget.maxPriceCny : 1.5;
  const min24 = finite(quality.minSuccess24hRaw) ? quality.minSuccess24hRaw : 9800;
  const min7 = finite(quality.minSuccess7dRaw) ? quality.minSuccess7dRaw : 9700;
  const maxTtft = finite(quality.maxAvgTtftMs24h) ? quality.maxAvgTtftMs24h : 3000;
  const minCalls = finite(quality.minCalls24h) ? quality.minCalls24h : 1000;
  if (!ch || !Number.isFinite(ch.channelId)) reasons.push('missing-channel-id');
  if (!finite(ch.pricePer100mCny) || ch.pricePer100mCny <= 0) reasons.push('missing-price');
  else if (ch.pricePer100mCny > maxPrice) reasons.push(`price ${ch.pricePer100mCny}>${maxPrice}`);
  if (!finite(ch.successRate24hRaw)) reasons.push('missing-success24h');
  else if (ch.successRate24hRaw < min24) reasons.push(`success24h ${ch.successRate24hRaw}<${min24}`);
  if (!finite(ch.successRate7dRaw)) reasons.push('missing-success7d');
  else if (ch.successRate7dRaw < min7) reasons.push(`success7d ${ch.successRate7dRaw}<${min7}`);
  if (!finite(ch.avgTtftMs24h) || ch.avgTtftMs24h <= 0) reasons.push('missing-ttft');
  else if (ch.avgTtftMs24h > maxTtft) reasons.push(`ttft ${ch.avgTtftMs24h}>${maxTtft}`);
  if (!finite(ch.calls24h)) reasons.push('missing-calls');
  else if (ch.calls24h < minCalls) reasons.push(`calls ${ch.calls24h}<${minCalls}`);
  return { ok: reasons.length === 0, reasons };
}

/** Operational channel score (reliability/speed/cost) used only for model ranking. */
export function channelScore(ch, quality = {}, budget = {}) {
  const refMs = finite(quality.speedReferenceMs) ? quality.speedReferenceMs : 1500;
  const target = finite(budget.targetPriceCny) ? budget.targetPriceCny : 1.0;
  const weights = { reliability: 0.5, speed: 0.25, cost: 0.25, ...(quality.weights || {}) };
  const reliability = Math.min(ch.successRate24hRaw, ch.successRate7dRaw) / 100;
  const speed = 100 * Math.min(1, refMs / Math.max(1, ch.avgTtftMs24h));
  const cost = 100 * Math.min(1, target / Math.max(1e-9, ch.pricePer100mCny));
  return round(weights.reliability * reliability + weights.speed * speed + weights.cost * cost);
}

/**
 * Evaluate one A6 routing-guard report for the DSH token's configured models.
 * A model is eligible iff it has >=1 channel that passes every hard gate.
 */
export function evaluateReport(report, config, now = Date.now()) {
  const evaluatedAt = new Date(now).toISOString();
  if (!report || typeof report !== 'object') {
    return { ok: false, status: 'report-invalid', reason: 'routing-guard report is not an object', evaluatedAt, candidates: [] };
  }
  if (report.schema !== ROUTING_GUARD_SCHEMA) {
    return { ok: false, status: 'report-invalid', reason: `unexpected schema ${String(report.schema)}`, evaluatedAt, candidates: [] };
  }
  const generatedMs = Date.parse(report.generatedAt);
  if (!Number.isFinite(generatedMs)) {
    return { ok: false, status: 'report-invalid', reason: 'missing generatedAt', evaluatedAt, candidates: [] };
  }
  const ageMs = now - generatedMs;
  if (ageMs > config.maxReportAgeMs || ageMs < -5 * 60 * 1000) {
    return {
      ok: false, status: 'report-stale', reason: `report age ${Math.round(ageMs / 1000)}s outside freshness window`,
      generatedAt: report.generatedAt, ageMs, evaluatedAt, candidates: [],
    };
  }
  if (!Array.isArray(report.pools)) {
    return { ok: false, status: 'report-invalid', reason: 'missing pools array', generatedAt: report.generatedAt, evaluatedAt, candidates: [] };
  }
  const quality = report.channelQuality || {};
  const budget = { maxPriceCny: report.capCny, targetPriceCny: report.targetCny };
  const candidates = config.models.map((model) => {
    const pool = report.pools.find((p) => p && p.tokenId === config.tokenId && p.model === model.id);
    if (!pool) {
      return { id: model.id, name: model.name, eligible: false, score: null, reasons: ['no pool for configured token/model'], channels: [] };
    }
    const survivors = Array.isArray(pool.surviving) ? pool.surviving : [];
    const checked = survivors.map((ch) => {
      const gate = checkChannel(ch, quality, budget);
      const score = gate.ok ? channelScore(ch, quality, budget) : null;
      return {
        channelId: ch.channelId ?? null, supplierId: ch.supplierId ?? null, eligible: gate.ok, score,
        pricePer100mCny: ch.pricePer100mCny ?? null, success24h: ch.successRate24hRaw ?? null,
        success7d: ch.successRate7dRaw ?? null, avgTtftMs24h: ch.avgTtftMs24h ?? null, calls24h: ch.calls24h ?? null,
        reasons: gate.reasons,
      };
    });
    const qualified = checked.filter((c) => c.eligible).sort((a, b) => b.score - a.score);
    if (qualified.length === 0) {
      const reasons = survivors.length === 0 ? [`no qualified channel (pool status ${String(pool.status)})`] : checked.flatMap((c) => c.reasons.map((r) => `#${c.channelId}: ${r}`));
      return { id: model.id, name: model.name, poolId: pool.poolId ?? null, poolStatus: pool.status ?? null, eligible: false, score: null, reasons, channels: checked };
    }
    const best = qualified[0];
    const bonus = config.depthBonusPerChannel * (qualified.length - 1);
    return {
      id: model.id, name: model.name, poolId: pool.poolId ?? null, poolStatus: pool.status ?? null,
      eligible: true, score: round(best.score + bonus), bestChannelScore: best.score, depthBonus: round(bonus),
      bestChannelId: best.channelId, qualifiedChannels: qualified.length, channels: checked,
      reasons: [],
    };
  });
  const eligible = candidates.filter((c) => c.eligible).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {
    ok: true, status: eligible.length > 0 ? 'eligible' : 'no-eligible', generatedAt: report.generatedAt,
    ageMs, evaluatedAt, capCny: report.capCny ?? null, targetCny: report.targetCny ?? null,
    pins: Array.isArray(report.pins) ? report.pins.length : null,
    candidates, ranking: eligible.map((c) => ({ id: c.id, score: c.score })),
  };
}

/**
 * Normalize what the host knows about DSH's real-model catalog.
 *
 * - null/undefined: no catalog authority was supplied (legacy unfiltered call).
 * - Set: legacy successful snapshot; an empty set is not a ready catalog.
 * - { status, ids, error }: a live catalog observation. Only a non-empty
 *   `ready` snapshot may authorize routing; `loading`, `empty`, and `error`
 *   all fail closed with distinct statuses so the label never claims that a
 *   healthy model failed a gate when DSH simply had not published its catalog.
 */
function normalizeCatalog(source) {
  if (source === null || source === undefined) return null;
  if (source instanceof Set) {
    const ids = new Set([...source].filter((id) => typeof id === 'string' && id.length > 0));
    return ids.size > 0 ? { status: 'ready', ids, error: null } : { status: 'empty', ids: new Set(), error: null };
  }
  if (typeof source !== 'object') {
    return { status: 'error', ids: new Set(), error: 'model catalog observation is not an object' };
  }
  if (source.status === 'ready') {
    const raw = source.ids instanceof Set ? [...source.ids] : Array.isArray(source.ids) ? source.ids : [];
    const ids = new Set(raw.filter((id) => typeof id === 'string' && id.length > 0));
    return ids.size > 0 ? { status: 'ready', ids, error: null } : { status: 'empty', ids: new Set(), error: null };
  }
  if (source.status === 'loading' || source.status === 'empty') {
    return { status: source.status, ids: new Set(), error: null };
  }
  if (source.status === 'error') {
    return { status: 'error', ids: new Set(), error: String(source.error || 'unknown catalog error').slice(0, 500) };
  }
  return { status: 'error', ids: new Set(), error: `invalid model catalog state: ${String(source.status)}` };
}

const UNAVAILABLE_LABELS = Object.freeze({
  starting: '正在初始化',
  'catalog-loading': '正在读取模型目录',
  'catalog-empty': '未发现已配置模型',
  'catalog-unavailable': '模型目录读取失败',
  'report-stale': '守卫报告已过期',
  'report-invalid': '守卫报告无效',
  'report-unavailable': '守卫报告不可用',
  'not-configured': '配置未完成',
  'no-eligible': '暂无合格模型',
});

/** Short, truthful label suffix for a non-routable selector state. */
export function statusText(config, status) {
  return `${config.displayName} · ${UNAVAILABLE_LABELS[status] || '状态未知'}`;
}

/**
 * Fold one evaluation into persistent hysteresis state. Pure: returns a new
 * state and a decision record; the caller persists/logs it.
 */
export function decide(prevState, evaluation, config, opts = {}) {
  const nowIso = opts.nowIso || new Date().toISOString();
  const autoActive = opts.autoActive !== false;
  const catalog = normalizeCatalog(opts.catalog ?? opts.configured);
  const baseStreak = prevState?.streak && typeof prevState.streak.model === 'string' ? { model: prevState.streak.model, count: Number(prevState.streak.count) || 0 } : { model: null, count: 0 };
  const state = {
    version: 1, current: prevState?.current || config.initialModel, streak: baseStreak,
    lastEvalAt: nowIso, lastReportAt: evaluation.generatedAt || null, status: evaluation.status || 'unknown',
  };
  const decision = (type, detail = {}) => ({ type, at: nowIso, trigger: opts.trigger || 'timer', autoActive, ...detail });
  let decisionRecord;
  if (!evaluation.ok) {
    state.streak = { model: null, count: 0 };
    const d = decision('blocked-unavailable', { reason: evaluation.reason, status: evaluation.status });
    return { state, decision: d, view: { ok: false, status: evaluation.status, reason: evaluation.reason, current: null, currentName: null, streak: state.streak } };
  }
  // A report can only be evaluated against a ready real-model catalog. Never
  // confuse "DSH has not exposed its configured models yet" with "none of the
  // models passed the routing gates", and never reuse a stale snapshot.
  if (catalog && catalog.status !== 'ready') {
    state.streak = { model: null, count: 0 };
    const failure = catalog.status === 'loading'
      ? { status: 'catalog-loading', reason: `DSH ${config.provider} model catalog is still loading; waiting for provider configuration and credentials` }
      : catalog.status === 'empty'
        ? { status: 'catalog-empty', reason: `DSH ${config.provider} model catalog returned no configured models; credentials may not be ready yet or the provider has no models` }
        : { status: 'catalog-unavailable', reason: `cannot read DSH ${config.provider} model catalog: ${catalog.error}` };
    state.status = failure.status;
    decisionRecord = decision('blocked-unavailable', { reason: failure.reason, status: failure.status });
    return { state, decision: decisionRecord, view: { ok: false, status: failure.status, reason: failure.reason, current: null, currentName: null, streak: state.streak } };
  }
  const configured = catalog ? catalog.ids : null;
  const allowed = evaluation.candidates.filter((c) => c.eligible && (!configured || configured.has(c.id)));
  const excluded = evaluation.candidates.filter((c) => c.eligible && configured && !configured.has(c.id));
  if (allowed.length === 0) {
    state.streak = { model: null, count: 0 };
    state.status = excluded.length > 0 ? 'not-configured' : 'no-eligible';
    const reason = excluded.length > 0 ? `eligible ${excluded.map((c) => c.id).join(',')} not configured in DSH` : 'no configured model passes budget and channel-health hard gates';
    decisionRecord = decision('blocked-no-eligible', { reason });
    return { state, decision: decisionRecord, view: { ok: false, status: state.status, reason, current: null, currentName: null, streak: state.streak } };
  }
  let current = allowed.find((c) => c.id === state.current);
  if (!current) {
    const before = state.current;
    const previousRecord = evaluation.candidates.find((c) => c.id === before);
    const next = allowed[0];
    state.current = next.id;
    state.streak = { model: null, count: 0 };
    state.status = 'eligible';
    decisionRecord = decision('failover', {
      from: before, to: next.id, score: next.score,
      reason: previousRecord?.eligible === false ? `current ineligible: ${(previousRecord.reasons || []).join('; ')}` : `current ${before} is not an eligible configured model`,
    });
  } else {
    state.status = 'eligible';
    const challenger = allowed.find((c) => c.id !== current.id) || null;
    if (challenger) {
      const delta = round(challenger.score - current.score);
      const clearlyBetter = delta >= config.challengerMargin;
      const advance = autoActive || !config.advanceChallengerOnlyWhileAutoActive;
      if (clearlyBetter && opts.advanceChallenger === false) {
        // Request-time report refresh may fail over an ineligible current
        // model immediately, but never advances challenger evidence itself:
        // only periodic evaluations count toward the consecutive streak.
        decisionRecord = decision('hold-challenger-pending', {
          current: current.id, challenger: challenger.id, delta, streak: state.streak.count,
          required: config.challengerStreak, reason: 'request-time report refresh; challenger streak advances only on periodic evaluations',
        });
      } else if (clearlyBetter && advance) {
        if (state.streak.model === challenger.id) state.streak = { model: challenger.id, count: state.streak.count + 1 };
        else state.streak = { model: challenger.id, count: 1 };
        if (state.streak.count >= config.challengerStreak) {
          decisionRecord = decision('switch-challenger', {
            from: current.id, to: challenger.id, fromScore: current.score, challengerScore: challenger.score, delta,
            streak: state.streak.count, reason: `challenger beat current by ${delta} >= ${config.challengerMargin} for ${state.streak.count} consecutive evaluations`,
          });
          state.current = challenger.id;
          state.streak = { model: null, count: 0 };
        } else {
          decisionRecord = decision('hold-challenger-pending', {
            current: current.id, challenger: challenger.id, delta, streak: state.streak.count,
            required: config.challengerStreak, reason: 'challenger improvement not yet sustained long enough',
          });
        }
      } else {
        state.streak = { model: null, count: 0 };
        decisionRecord = decision('hold-current', {
          current: current.id, challenger: challenger.id, delta,
          reason: clearlyBetter && !advance ? 'no live auto session; challenger streak paused' : `challenger lead ${delta} < margin ${config.challengerMargin}`,
        });
      }
    } else {
      state.streak = { model: null, count: 0 };
      decisionRecord = decision('hold-current', { current: current.id, reason: 'no eligible challenger' });
    }
  }
  const winner = allowed.find((c) => c.id === state.current);
  return {
    state, decision: decisionRecord,
    view: {
      ok: true, status: 'eligible', current: state.current, currentName: winner?.name || displayNameOf(config, state.current),
      score: winner?.score ?? null, streak: state.streak, requiredStreak: config.challengerStreak, margin: config.challengerMargin,
    },
  };
}

/** Read-only HTTP-safe snapshot for the client label and operators. */
export function publicView(state, config, extra = {}) {
  if ((state.status === 'eligible' || state.status === 'starting') && state.current) {
    return {
      ok: true, status: 'eligible', provider: config.provider, autoModelId: config.autoModelId, displayName: config.displayName,
      current: state.current, currentName: displayNameOf(config, state.current),
      text: `${config.displayName} · ${displayNameOf(config, state.current)}`, ...extra,
    };
  }
  return {
    ok: false, status: state.status || 'unknown', provider: config.provider, autoModelId: config.autoModelId, displayName: config.displayName,
    current: null, currentName: null, text: statusText(config, state.status || 'unknown'), ...extra,
  };
}

function appendJsonl(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch {}
}

/** Stateful selector used by the long-running DSH host plugin. */
export class AutoModelPlanner {
  constructor(config, options = {}) {
    this.config = config;
    this.now = options.now || (() => Date.now());
    this.hasAutoSession = options.hasAutoSession || (() => true);
    this.getConfiguredIds = options.getConfiguredIds || (() => null);
    this.getCatalog = options.getCatalog || null;
    this.state = { version: 1, current: config.initialModel || null, streak: { model: null, count: 0 }, lastEvalAt: null, lastReportAt: null, status: 'starting' };
    this.lastEvaluation = null;
    this.lastCatalog = null;
    this.lastReason = null;
    this.recent = [];
    this.lastReportMtimeMs = null;
    this.lastLoggedSignature = null;
    this._load();
    if (configProblems(this.config).length > 0) this.state.status = 'not-configured';
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.config.statePath, 'utf8'));
      if (raw && raw.version === 1 && typeof raw.current === 'string') {
        this.state = { ...this.state, ...raw };
        if (!this.state.streak || typeof this.state.streak !== 'object') this.state.streak = { model: null, count: 0 };
        this.recent = Array.isArray(raw.recentEvaluations) ? raw.recentEvaluations.slice(-12) : [];
        appendJsonl(this.config.logPath, { ts: new Date(this.now()).toISOString(), event: 'state-restored', current: this.state.current, streak: this.state.streak, lastEvalAt: this.state.lastEvalAt });
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') appendJsonl(this.config.logPath, { ts: new Date(this.now()).toISOString(), event: 'state-load-failed', message: String(error?.message || error) });
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.config.statePath), { recursive: true });
      const snapshot = { ...this.state, config: { provider: this.config.provider, tokenId: this.config.tokenId, reportPath: this.config.reportPath, requiredStreak: this.config.challengerStreak, challengerMargin: this.config.challengerMargin, depthBonusPerChannel: this.config.depthBonusPerChannel, maxReportAgeMs: this.config.maxReportAgeMs }, recentEvaluations: this.recent.slice(-12) };
      const tmp = `${this.config.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
      fs.renameSync(tmp, this.config.statePath);
    } catch (error) {
      appendJsonl(this.config.logPath, { ts: new Date(this.now()).toISOString(), event: 'state-save-failed', message: String(error?.message || error) });
    }
  }

  _readReport() {
    const buf = fs.readFileSync(this.config.reportPath);
    return JSON.parse(buf.toString('utf8'));
  }

  /** Evaluate the current report and advance the hysteresis machine once. */
  evaluate(trigger = 'timer', options = {}) {
    const now = this.now();
    let evaluation;
    const problems = configProblems(this.config);
    if (problems.length > 0) {
      evaluation = { ok: false, status: 'not-configured', reason: `selector configuration incomplete: ${problems.join('; ')}`, evaluatedAt: new Date(now).toISOString(), candidates: [] };
    } else try {
      const report = this._readReport();
      try { this.lastReportMtimeMs = fs.statSync(this.config.reportPath).mtimeMs; } catch {}
      evaluation = evaluateReport(report, this.config, now);
    } catch (error) {
      evaluation = { ok: false, status: 'report-unavailable', reason: `cannot read routing-guard report: ${error?.code || error?.message || error}`, evaluatedAt: new Date(now).toISOString(), candidates: [] };
    }
    this.lastEvaluation = evaluation;
    let autoActive = false;
    try { autoActive = Boolean(this.hasAutoSession()); } catch { autoActive = false; }
    let catalogInput = null;
    let rawCatalog = null;
    if (typeof this.getCatalog === 'function') {
      try {
        rawCatalog = this.getCatalog();
        catalogInput = normalizeCatalog(rawCatalog);
        if (!catalogInput) catalogInput = { status: 'error', ids: new Set(), error: 'model catalog probe returned no snapshot' };
      } catch (error) {
        rawCatalog = null;
        catalogInput = { status: 'error', ids: new Set(), error: `model catalog probe failed: ${error?.message || error}` };
      }
    } else {
      try {
        rawCatalog = this.getConfiguredIds();
        catalogInput = normalizeCatalog(rawCatalog);
      } catch (error) {
        rawCatalog = null;
        catalogInput = { status: 'error', ids: new Set(), error: `model catalog probe failed: ${error?.message || error}` };
      }
    }
    this.lastCatalog = catalogInput ? {
      status: catalogInput.status,
      configuredModels: [...catalogInput.ids],
      error: catalogInput.error,
      ...(!(rawCatalog instanceof Set) && rawCatalog && typeof rawCatalog === 'object' && rawCatalog.updatedAt ? { updatedAt: rawCatalog.updatedAt } : {}),
      ...(!(rawCatalog instanceof Set) && rawCatalog && typeof rawCatalog === 'object' && Number.isFinite(rawCatalog.attempts) ? { attempts: rawCatalog.attempts } : {}),
    } : null;
    const advanceChallenger = options.advanceChallenger ?? (trigger !== 'request');
    const { state, decision, view } = decide(this.state, evaluation, this.config, { nowIso: new Date(now).toISOString(), trigger, autoActive, advanceChallenger, catalog: catalogInput });
    this.state = state;
    this.lastReason = view.reason || null;
    // null means a legacy caller supplied no catalog authority at all (unfiltered).
    const configured = catalogInput === null ? null : catalogInput.status === 'ready' ? catalogInput.ids : new Set();
    const record = {
      ts: new Date(now).toISOString(), trigger, autoActive, decision,
      reportAt: evaluation.generatedAt || null, reportStatus: evaluation.status, reportReason: evaluation.reason || null,
      eligible: evaluation.candidates.filter((c) => c.eligible && (!configured || configured.has(c.id))).map((c) => ({ id: c.id, score: c.score, bestChannelId: c.bestChannelId, qualifiedChannels: c.qualifiedChannels, bestChannelScore: c.bestChannelScore, depthBonus: c.depthBonus })),
      blocked: evaluation.candidates.filter((c) => !c.eligible || (configured && !configured.has(c.id))).map((c) => ({
        id: c.id,
        reasons: !c.eligible ? c.reasons : catalogInput?.status === 'ready' ? [`not configured in DSH ${this.config.provider} catalog`] : [`DSH ${this.config.provider} model catalog not ready (${catalogInput?.status || 'unknown'})`],
      })),
      current: state.current, streak: state.streak,
    };
    this.recent.push({ ts: record.ts, trigger, autoActive, decision: decision.type, detail: decision.detail || decision.reason || null, current: state.current, streak: state.streak, eligible: record.eligible, delta: decision.delta ?? null, from: decision.from ?? null, to: decision.to ?? null });
    if (this.recent.length > 12) this.recent = this.recent.slice(-12);
    this._save();
    const signature = JSON.stringify([decision.type, decision.from || decision.current || '', decision.to || '', state.streak.model, state.streak.count, evaluation.generatedAt]);
    if (signature !== this.lastLoggedSignature) {
      this.lastLoggedSignature = signature;
      appendJsonl(this.config.logPath, record);
    }
    return this.publicView();
  }

  publicView() {
    const extra = this.lastEvaluation ? {
      evaluatedAt: this.lastEvaluation.evaluatedAt || this.state.lastEvalAt, reportAt: this.lastEvaluation.generatedAt || this.state.lastReportAt,
      reportAgeMs: this.lastEvaluation.ageMs ?? null, streak: this.state.streak,
      reason: this.lastReason || this.lastEvaluation.reason || null,
      catalog: this.lastCatalog,
      candidates: (this.lastEvaluation.candidates || []).map((c) => ({ id: c.id, name: c.name, eligible: c.eligible, score: c.score, bestChannelId: c.bestChannelId ?? null, qualifiedChannels: c.qualifiedChannels ?? 0, reasons: c.reasons })),
      recent: this.recent.slice(-6),
    } : { evaluatedAt: this.state.lastEvalAt, reportAt: this.state.lastReportAt, streak: this.state.streak, reason: this.lastReason, catalog: this.lastCatalog, candidates: [], recent: this.recent.slice(-6) };
    return publicView(this.state, this.config, extra);
  }

  /**
   * Synchronous alias resolution used by agent.model.current(). If the guard
   * report changed since the last evaluation, refresh it without advancing
   * the periodic challenger streak. Pure read otherwise. Fails closed.
   */
  lockForAlias(sessionId) {
    let changed = !this.lastEvaluation || this.lastReportMtimeMs === null;
    if (!changed) {
      try { changed = fs.statSync(this.config.reportPath).mtimeMs !== this.lastReportMtimeMs; } catch { changed = true; }
    }
    if (changed) this.evaluate('request', { advanceChallenger: false });
    const view = this.publicView();
    if (!view.ok) {
      const detail = this.lastReason || this.lastEvaluation?.reason || this.state.status;
      const error = new Error(`dsh-auto-model: ${view.text}（${view.status}: ${detail}）；已拒绝回退到未通过门槛或未确认已配置的模型`);
      error.code = 'AUTO_MODEL_NO_ELIGIBLE_MODEL';
      appendJsonl(this.config.logPath, { ts: new Date(this.now()).toISOString(), event: 'request-blocked', sessionId, reason: view.status, detail: this.lastReason || null, text: view.text });
      throw error;
    }
    const effort = this.config.defaultEffort;
    return { provider: this.config.provider, model: view.current, name: view.currentName, reasoningEffort: effort, score: view.score, view };
  }

  /** Record the concrete real selection the loop actually captured for a step. */
  recordLockedStep(sessionId, selection, extra = {}) {
    const name = displayNameOf(this.config, selection.model);
    const record = {
      ts: new Date(this.now()).toISOString(), event: 'request-route', sessionId, mode: 'auto',
      requestedAlias: `${this.config.provider}/${this.config.autoModelId}`,
      display: `${this.config.displayName} · ${name}`, lockedRealModel: selection.model, lockedRealName: name,
      reasoningEffort: selection.reasoningEffort ?? null, plannerNext: this.state.current,
      reportAt: this.lastEvaluation?.generatedAt || this.state.lastReportAt, decision: this.recent.at(-1)?.decision || null, streak: this.state.streak, ...extra,
    };
    appendJsonl(this.config.logPath, record);
    return record;
  }

  /**
   * Auxiliary callers that bypass an Agent (there are none on the normal loop
   * path) resolve the current alias and are logged with their own session tag.
   */
  resolveForRequest(sessionId) {
    const locked = this.lockForAlias(sessionId);
    this.recordLockedStep(sessionId, locked);
    return locked;
  }
}

/** CLI-friendly helper using the same file/env config resolution as the plugin. */
export function createPlanner(projectRoot, overrides = {}, options = {}) {
  return new AutoModelPlanner(loadConfig(projectRoot, overrides), options);
}
