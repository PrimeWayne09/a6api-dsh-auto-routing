/**
 * dsh-auto-model — host half.
 *
 * Keeps DSH's native model selection on the virtual "自动选择" entry while
 * resolving that alias to a concrete, gate-qualified real model at the start
 * of every request. The session log keeps `model/selection auto`, while each
 * `request/header`, the adapter dispatch and the assistant message record the
 * locked real model. Manual selection of any real model bypasses this wrapper
 * and fixes the session natively; selecting "自动选择" again resumes routing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutoModelPlanner, configProblems, loadConfig, displayNameOf } from './src/selector.mjs';

export const name = 'dsh-auto-model';
export const inject = ['llm', 'agents', 'webServer'];

const STATUS_PATH = '/dsh-auto-model/state';
const projectRoot = path.dirname(fileURLToPath(import.meta.url));

function logLine(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch {}
}

export async function apply(ctx, rawConfig = {}) {
  const config = loadConfig(projectRoot, rawConfig || {});
  const { provider, autoModelId: AUTO_ID } = config;
  const llm = ctx.llm;
  const logPath = config.logPath;
  const ts = () => new Date().toISOString();
  const log = (entry) => logLine(logPath, { ts: ts(), ...entry });

  const origListModels = llm.listModels;
  const origResolveModelInfo = llm.resolveModelInfo;
  const origResolveCallConfig = llm.resolveCallConfig;
  const origPrepareCall = llm.prepareCall;
  const origStream = llm.stream;

  let stopped = false;
  let baseInfo = null;
  let baseInfoModel = null;
  // Live DSH catalog observation. Only a fresh, non-empty `ready` snapshot may
  // authorize routing. DSH's pi-ai adapter returns [] while a named credential
  // is temporarily unavailable during startup, so an empty answer is a
  // retryable "not ready" state — never a permanent "no configured models".
  const catalog = { status: 'loading', ids: new Set(), error: null, attempts: 0, updatedAt: null, lastAttemptAt: null, lastSuccessAt: null };
  let refreshPromise = null;
  const catalogView = () => ({
    status: catalog.status, ids: new Set(catalog.ids), error: catalog.error, attempts: catalog.attempts,
    updatedAt: catalog.updatedAt, lastAttemptAt: catalog.lastAttemptAt, lastSuccessAt: catalog.lastSuccessAt,
  });
  const catalogSignature = () => JSON.stringify([catalog.status, [...catalog.ids].sort(), catalog.error || '']);

  const refreshBaseInfo = async (ids) => {
    if (!baseInfoModel || !ids.has(baseInfoModel)) {
      const seed = ids.has(config.initialModel) ? config.initialModel : [...ids][0];
      if (!seed) return;
      try {
        const info = await origResolveModelInfo.call(llm, provider, seed);
        if (!stopped) { baseInfo = info; baseInfoModel = seed; }
      } catch (error) {
        log({ event: 'base-info-read-failed', model: seed, message: String(error?.message || error) });
      }
    }
  };

  const refreshCatalog = (trigger = 'timer') => {
    if (stopped) return Promise.resolve({ changed: false, previousStatus: catalog.status, status: catalog.status, ids: new Set(catalog.ids), error: catalog.error });
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const previousSignature = catalogSignature();
      const previousStatus = catalog.status;
      catalog.attempts += 1;
      const attempt = catalog.attempts;
      catalog.lastAttemptAt = ts();
      try {
        const listed = await origListModels.call(llm, provider);
        if (stopped) return { changed: false, previousStatus, status: catalog.status, ids: new Set(catalog.ids), error: catalog.error };
        if (!Array.isArray(listed)) throw new TypeError(`DSH listModels(${provider}) returned a non-array catalog`);
        const ids = new Set();
        for (const model of listed) {
          const id = model?.id;
          if (typeof id === 'string' && id.length > 0 && id !== AUTO_ID) ids.add(id);
        }
        const stamp = ts();
        catalog.status = ids.size > 0 ? 'ready' : 'empty';
        catalog.ids = ids;
        catalog.error = null;
        catalog.updatedAt = stamp;
        catalog.lastSuccessAt = stamp;
        catalog.lastAttemptAt = stamp;
        await refreshBaseInfo(ids);
      } catch (error) {
        if (stopped) return { changed: false, previousStatus, status: catalog.status, ids: new Set(catalog.ids), error: catalog.error };
        catalog.status = 'error';
        catalog.ids = new Set();
        catalog.error = String(error?.message ?? error ?? 'unknown error').slice(0, 500);
        catalog.updatedAt = ts();
        catalog.lastAttemptAt = ts();
      }
      if (stopped) return { changed: false, previousStatus, status: catalog.status, ids: new Set(catalog.ids), error: catalog.error };
      const changed = catalogSignature() !== previousSignature;
      if (changed) {
        if (catalog.status === 'ready') {
          log({ event: 'catalog-refreshed', trigger, status: 'ready', previousStatus, attempt, configuredRealModels: [...catalog.ids] });
        } else if (catalog.status === 'empty') {
          log({
            event: 'catalog-empty', trigger, status: 'empty', previousStatus, attempt, configuredRealModels: [],
            message: 'DSH provider catalog returned no real models; credentials may still be starting or no models are configured',
          });
        } else {
          log({ event: 'catalog-read-failed', trigger, status: 'error', previousStatus, attempt, message: catalog.error });
        }
      }
      return { changed, previousStatus, status: catalog.status, ids: new Set(catalog.ids), error: catalog.error };
    })().finally(() => { refreshPromise = null; });
    return refreshPromise;
  };

  // First observation happens before wrappers/planner are installed. Failure
  // or an empty answer is recorded as state and retried by the catalog timer.
  await refreshCatalog('startup');
  const autoDescription = '自动选择：按 A6 预算、成功率、速度硬门槛从已配置的健康模型中动态挑选真实模型';

  const agentOriginals = new Map();
  const planner = new AutoModelPlanner(config, {
    hasAutoSession: () => {
      for (const agent of ctx.agents.list()) {
        try {
          const orig = agentOriginals.get(agent);
          const cur = orig ? orig.call(agent.model) : agent.model?.current?.();
          if (cur && cur.provider === provider && cur.model === AUTO_ID) return true;
        } catch {}
      }
      return false;
    },
    getCatalog: () => catalogView(),
  });
  log({ event: 'plugin-activating', provider, autoModelId: AUTO_ID, initialModel: planner.state.current, configuredRealModels: [...catalog.ids], catalogStatus: catalog.status, catalogAttempts: catalog.attempts, reportPath: config.reportPath, intervalMs: config.evaluationIntervalMs, catalogRetryIntervalMs: config.catalogRetryIntervalMs, challengerStreak: config.challengerStreak, challengerMargin: config.challengerMargin, configProblems: configProblems(config) });

  // ---- catalog alias: native DSH dropdown / session validation see auto ----
  const listModelsWithAuto = async function listModelsWithAuto(p) {
    const models = await origListModels.call(this, p);
    if (p !== provider) return models;
    if ((models || []).some((m) => m.id === AUTO_ID)) return models;
    const autoEntry = { provider, id: AUTO_ID, name: config.displayName, description: autoDescription, inputModalities: [...(baseInfo?.inputModalities || ['text', 'image'])] };
    return [autoEntry, ...models];
  };
  const resolveModelInfoWithAuto = async function resolveModelInfoWithAuto(p, model, signal) {
    if (p === provider && model === AUTO_ID) {
      return {
        provider, id: AUTO_ID, name: config.displayName, description: autoDescription,
        inputModalities: [...(baseInfo?.inputModalities || ['text', 'image'])],
        ...(baseInfo?.context ? { context: { ...baseInfo.context } } : {}),
        ...(baseInfo?.defaultMaxTokens ? { defaultMaxTokens: baseInfo.defaultMaxTokens } : {}),
        ...(baseInfo?.systemPromptUpdate ? { systemPromptUpdate: baseInfo.systemPromptUpdate } : {}),
        ...(baseInfo?.toolUpdate ? { toolUpdate: baseInfo.toolUpdate } : {}),
        // No reasoning metadata: the alias carries no visible effort suffix.
      };
    }
    return origResolveModelInfo.call(this, p, model, signal);
  };
  llm.listModels = listModelsWithAuto;
  llm.resolveModelInfo = resolveModelInfoWithAuto;
  const aliasControl = (cfg) => {
    const real = planner.state.current || config.initialModel;
    return { ...cfg, model: real, reasoningEffort: cfg.reasoningEffort ?? config.defaultEffort };
  };
  const resolveCallConfigWithAuto = async function resolveCallConfigWithAuto(cfg, signal) {
    if (cfg?.provider === provider && cfg.model === AUTO_ID) {
      try {
        const real = await this.resolveCallConfig(aliasControl(cfg), signal);
        return { ...real, model: AUTO_ID };
      } catch (error) {
        log({ event: 'alias-control-rejected', message: String(error?.message || error) });
        throw error;
      }
    }
    return origResolveCallConfig.call(this, cfg, signal);
  };
  llm.resolveCallConfig = resolveCallConfigWithAuto;
  // Direct auxiliary callers that bypass an Agent still receive the current
  // gate-qualified real model; main steps lock earlier in agent.model.current.
  const prepareCallWithAuto = async function prepareCallWithAuto(cfg, signal, configure) {
    if (cfg?.provider === provider && cfg.model === AUTO_ID) {
      const locked = planner.resolveForRequest('auxiliary');
      const effort = cfg.reasoningEffort ?? locked.reasoningEffort;
      log({ event: 'auxiliary-alias-locked', lockedRealModel: locked.model, reasoningEffort: effort });
      return origPrepareCall.call(this, { ...cfg, model: locked.model, reasoningEffort: effort }, signal, configure);
    }
    return origPrepareCall.call(this, cfg, signal, configure);
  };
  llm.prepareCall = prepareCallWithAuto;
  const streamWithAuto = function streamWithAuto(options) {
    if (options?.provider === provider && options.model === AUTO_ID) {
      const locked = planner.resolveForRequest('auxiliary-stream');
      const effort = options.reasoningEffort ?? locked.reasoningEffort;
      log({ event: 'auxiliary-alias-locked', lockedRealModel: locked.model, reasoningEffort: effort });
      return origStream.call(this, { ...options, model: locked.model, reasoningEffort: effort });
    }
    return origStream.call(this, options);
  };
  llm.stream = streamWithAuto;

  // ---- per-Agent alias resolution: the real route is locked at pre-step ----
  const restoreAgent = (agent) => {
    const original = agentOriginals.get(agent);
    if (!original) return;
    try { agent.model.current = original; } catch {}
    agentOriginals.delete(agent);
  };
  const installAgent = (agent) => {
    if (!agent || !agent.model || typeof agent.model.current !== 'function' || agentOriginals.has(agent)) return;
    const original = agent.model.current;
    agentOriginals.set(agent, original);
    agent.model.current = function autoResolvingCurrent() {
      const selection = original.call(this);
      if (!selection || selection.provider !== provider || selection.model !== AUTO_ID) return selection;
      const sessionId = agent.session?.id ?? agent.id ?? null;
      // May throw AUTO_MODEL_NO_ELIGIBLE_MODEL: fail closed, never send the
      // virtual alias or an unqualified model to the provider. This path is
      // a pure read unless the guard report changed since the last tick.
      const locked = planner.lockForAlias(sessionId);
      return {
        provider: locked.provider,
        model: locked.model,
        reasoningEffort: selection.reasoningEffort ?? locked.reasoningEffort,
      };
    };
  };
  for (const agent of ctx.agents.list()) installAgent(agent);
  const offCreated = ctx.on('agent/created', (payload) => { installAgent(payload?.agent ?? payload); });
  const offDisposed = ctx.on('agent/disposed', (payload) => { const agent = payload?.agent ?? payload; if (agent) restoreAgent(agent); });
  // Observe the route the loop actually captured for each admitted step. The
  // getter may be read by UI/projection helpers; only this payload is the
  // concrete selection used for request/header and adapter dispatch.
  const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      const agent = payload?.agent;
      const ms = payload?.modelSelection;
      const original = agent ? agentOriginals.get(agent) : undefined;
      if (original && ms && ms.provider === provider && ms.model !== AUTO_ID && decision?.kind !== 'reject') {
        const raw = original.call(agent.model);
        if (raw && raw.provider === provider && raw.model === AUTO_ID) {
          planner.recordLockedStep(agent.session?.id ?? agent.id ?? null, ms, { trigger: 'pre-step' });
        }
      }
    } catch (error) { log({ event: 'pre-step-log-error', message: String(error?.message || error) }); }
    return decision;
  });
  ctx.effect(() => () => { restoreAgentAll(); }, 'dsh-auto-model: restore per-Agent model resolvers');
  function restoreAgentAll() {
    for (const agent of [...agentOriginals.keys()]) restoreAgent(agent);
  }

  // ---- state endpoint for the client label (same-origin GET, no secrets) ----
  const route = ctx.webServer.register({
    auth: 'anonymous', path: STATUS_PATH, kind: 'exact',
    handler: (_req, res) => {
      try {
        const body = JSON.stringify(planner.publicView());
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(body);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
      }
    },
  });

  // ---- catalog refresh, periodic evaluation, startup evaluation ----
  const tick = (trigger, options = {}) => {
    if (stopped) return null;
    try { return planner.evaluate(trigger, options); }
    catch (error) { log({ event: 'evaluation-error', message: String(error?.stack || error) }); return null; }
  };
  let evaluationInFlight = null;
  // Serialize refresh+evaluate work. Periodic ticks advance challenger
  // evidence; retry/event-triggered recovery evaluations explicitly do not.
  const refreshThenEvaluate = (trigger, { advanceChallenger = false, onlyIfChanged = false } = {}) => {
    if (stopped) return Promise.resolve(null);
    if (evaluationInFlight) return evaluationInFlight;
    evaluationInFlight = (async () => {
      let result = null;
      try { result = await refreshCatalog(trigger); }
      catch (error) { log({ event: 'catalog-refresh-error', trigger, message: String(error?.stack || error) }); }
      if (stopped) return null;
      if (onlyIfChanged && !result?.changed) return null;
      return tick(trigger, { advanceChallenger });
    })().finally(() => { evaluationInFlight = null; });
    return evaluationInFlight;
  };

  tick('startup');
  const timer = setInterval(() => { void refreshThenEvaluate('timer', { advanceChallenger: true }); }, Math.max(5000, Number(config.evaluationIntervalMs) || 20000));
  timer.unref?.();
  // While the catalog is not ready, retry quickly so a startup credential race
  // or a later key/config change recovers without waiting for a full
  // evaluation interval (and without advancing challenger evidence).
  const catalogTimer = setInterval(() => {
    if (!stopped && catalog.status !== 'ready') void refreshThenEvaluate('catalog-retry', { advanceChallenger: false, onlyIfChanged: true });
  }, Math.max(10, Number(config.catalogRetryIntervalMs) || 1000));
  catalogTimer.unref?.();

  // DSH notifies credential edits and some catalog changes; pi-ai does not emit
  // a models-updated event by itself, which is why the retry/periodic timers
  // remain the source of truth. Hints only trigger an earlier refresh.
  const onCatalogHint = () => { void refreshThenEvaluate('catalog-event', { advanceChallenger: false, onlyIfChanged: true }); };
  const offModelsUpdated = ctx.on('llm/models-updated', (changedProvider) => { if (changedProvider === provider) onCatalogHint(); });
  const offAdaptersUpdated = ctx.on('llm/adapters-updated', () => { onCatalogHint(); });
  const offCredentialRef = ctx.on('credentials/reference-updated', () => { onCatalogHint(); });
  const offCredentialRecord = ctx.on('credentials/record-updated', () => { onCatalogHint(); });
  try { ctx.emit('llm/models-updated', provider); } catch (error) { log({ event: 'models-updated-emit-failed', message: String(error?.message || error) }); }

  // ---- orderly teardown / HMR ----
  ctx.effect(() => () => {
    stopped = true;
    clearInterval(timer);
    clearInterval(catalogTimer);
    for (const off of [offCreated, offDisposed, offPreStep, offModelsUpdated, offAdaptersUpdated, offCredentialRef, offCredentialRecord]) {
      try { if (typeof off === 'function') off(); } catch {}
    }
    try { if (typeof route === 'function') route(); } catch {}
    restoreAgentAll();
    if (llm.listModels === listModelsWithAuto) llm.listModels = origListModels;
    if (llm.resolveModelInfo === resolveModelInfoWithAuto) llm.resolveModelInfo = origResolveModelInfo;
    if (llm.resolveCallConfig === resolveCallConfigWithAuto) llm.resolveCallConfig = origResolveCallConfig;
    if (llm.prepareCall === prepareCallWithAuto) llm.prepareCall = origPrepareCall;
    if (llm.stream === streamWithAuto) llm.stream = origStream;
    log({ event: 'plugin-disposed' });
  }, 'dsh-auto-model: dispose selector timer, route and runtime patches');

  log({ event: 'plugin-active', current: planner.state.current, currentName: displayNameOf(config, planner.state.current), status: planner.state.status, catalogStatus: catalog.status, configuredRealModels: [...catalog.ids] });
}

export default { name, inject, apply };
