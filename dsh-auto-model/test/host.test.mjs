import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const PROVIDER = 'a6api';
const TOKEN_ID = 424242;

function reportFixture(generatedAt = new Date().toISOString()) {
  const channel = (channelId, pricePer100mCny, avgTtftMs24h) => ({
    channelId, supplierId: channelId * 10, pricePer100mCny,
    successRate24hRaw: 9950, successRate7dRaw: 9900, avgTtftMs24h, calls24h: 100000,
  });
  return {
    schema: 'a6ops.budget-guard.v1', generatedAt, capCny: 1.5, targetCny: 1, pins: [],
    channelQuality: { minSuccess24hRaw: 9800, minSuccess7dRaw: 9700, maxAvgTtftMs24h: 3000, minCalls24h: 1000, speedReferenceMs: 1500, weights: { reliability: 0.5, speed: 0.25, cost: 0.25 } },
    pools: [
      { poolId: 710001, tokenId: TOKEN_ID, model: 'deepseek-v4.1-flash', status: 'UNCHANGED', surviving: [channel(1101, 1.2, 1300)] },
      { poolId: 710002, tokenId: TOKEN_ID, model: 'deepseek-v4.1-flash-1017', status: 'UNCHANGED', surviving: [channel(1102, 1.05, 1100)] },
    ],
  };
}

function createHarness() {
  // The synthetic catalog includes a real model the selector config does not
  // list; the plugin must still mirror the whole DSH catalog for diagnostics.
  const realModels = [
    { provider: PROVIDER, id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', inputModalities: ['text', 'image'] },
    { provider: PROVIDER, id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek v4.1 Flash 1214', inputModalities: ['text', 'image'] },
    { provider: PROVIDER, id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', inputModalities: ['text', 'image'] },
  ];
  let catalogMode = 'empty'; // empty | ready | error — mirrors pi-ai's startup [] before credentials are ready
  let listCalls = 0;
  let prepared = null;
  const originals = {
    async listModels(provider) {
      listCalls += 1;
      if (provider !== PROVIDER) return [{ provider, id: 'other-model', name: 'Other model', inputModalities: ['text'] }];
      if (catalogMode === 'error') throw new Error('credential backend warming up');
      if (catalogMode === 'empty') return [];
      return realModels.map((model) => ({ ...model, inputModalities: [...model.inputModalities] }));
    },
    async resolveModelInfo(provider, model) {
      return {
        provider, id: model, name: realModels.find((m) => m.id === model)?.name || model,
        inputModalities: ['text', 'image'], context: { contextWindow: 1000000 }, defaultMaxTokens: 384000,
      };
    },
    async resolveCallConfig(cfg) { return { ...cfg }; },
    async prepareCall(cfg) { prepared = { ...cfg }; return { model: cfg.model }; },
    stream(options) { return { model: options.model }; },
  };
  return {
    llm: { ...originals }, originals,
    setCatalogMode(mode) { catalogMode = mode; },
    listCalls: () => listCalls,
    prepared: () => prepared,
  };
}

function createFakeContext(llm) {
  const listeners = new Map();
  const cleanups = [];
  let routeHandler = null;
  const bus = {
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => { listeners.get(event)?.delete(listener); };
    },
    emit(event, ...args) { for (const listener of [...(listeners.get(event) || [])]) listener(...args); },
    count(event) { return listeners.get(event)?.size || 0; },
  };
  const ctx = {
    llm,
    agents: { list: () => [] },
    on: bus.on,
    emit: bus.emit,
    webServer: { register(spec) { routeHandler = spec.handler; return () => { if (routeHandler === spec.handler) routeHandler = null; }; } },
    effect(setup) { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
  };
  let disposed = false;
  return {
    ctx, bus,
    getState() {
      assert.equal(typeof routeHandler, 'function', 'status route should be registered');
      let status = null;
      let body = '';
      routeHandler({ method: 'GET', url: '/dsh-auto-model/state' }, {
        writeHead(code) { status = code; },
        end(chunk) { body = chunk; },
      });
      assert.equal(status, 200);
      return JSON.parse(body);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups.reverse()) cleanup();
    },
  };
}

function readLog(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(read, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  while (!predicate(last)) {
    if (Date.now() > deadline) throw new Error(`condition not reached in ${timeoutMs}ms; last state: ${JSON.stringify({ ok: last.ok, status: last.status, text: last.text, reason: last.reason, catalog: last.catalog })}`);
    await sleep(10);
    last = read();
  }
  return last;
}

test('host retries an empty startup catalog, recovers routing without restart, refreshes on later catalog changes, and restores hooks on dispose', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-model-host-'));
  const previousConfigPath = process.env.DSH_AUTO_MODEL_CONFIG;
  process.env.DSH_AUTO_MODEL_CONFIG = path.join(dir, 'missing-local-override.json');
  let fake = null;
  try {
    const reportPath = path.join(dir, 'routing-guard-latest.json');
    const statePath = path.join(dir, 'var', 'selector-state.json');
    const logPath = path.join(dir, 'var', 'auto-selector.jsonl');
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(reportFixture()));
    // Mirror the real incident: a healthy previous run had settled on 1017.
    fs.writeFileSync(statePath, JSON.stringify({
      version: 1, current: 'deepseek-v4.1-flash-1017', streak: { model: null, count: 0 },
      lastEvalAt: new Date().toISOString(), lastReportAt: new Date().toISOString(), status: 'eligible', recentEvaluations: [],
    }));

    const harness = createHarness();
    const { llm, originals } = harness;
    fake = createFakeContext(llm);
    await apply(fake.ctx, {
      provider: PROVIDER, reportPath, tokenId: TOKEN_ID, statePath, logPath,
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' }, { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017' }],
      initialModel: 'deepseek-v4.1-flash-1017', catalogRetryIntervalMs: 20, evaluationIntervalMs: 60000,
    });

    // 1. Startup observes [] exactly like pi-ai before credentials are ready.
    let state = fake.getState();
    assert.equal(state.ok, false);
    assert.equal(state.status, 'catalog-empty');
    assert.equal(state.text, '自动选择 · 未发现已配置模型');
    assert.match(state.reason, /credentials may not be ready/);
    assert.equal(state.current, null);
    assert.equal(state.catalog.status, 'empty');
    assert.ok(state.catalog.attempts >= 1);
    assert.ok(state.catalog.updatedAt);
    assert.equal(state.recent.at(-1).decision, 'blocked-unavailable');
    assert.match(state.recent.at(-1).detail, /catalog returned no configured models/);
    assert.deepEqual((await llm.listModels(PROVIDER)).map((model) => model.id), ['auto'], 'virtual auto stays selectable even while the real catalog is empty');
    assert.deepEqual((await llm.listModels('other-provider')).map((model) => model.id), ['other-model'], 'other provider routes pass through untouched');
    await assert.rejects(() => llm.prepareCall({ provider: PROVIDER, model: 'auto' }), (error) => {
      assert.equal(error.code, 'AUTO_MODEL_NO_ELIGIBLE_MODEL');
      assert.match(error.message, /未发现已配置模型/);
      assert.match(error.message, /catalog-empty/);
      assert.doesNotMatch(error.message, /暂无合格模型/);
      return true;
    });
    assert.equal(harness.prepared(), null, 'blocked auto call must never dispatch a real model');

    // 2. The credential store finishes starting; the plugin must recover on its
    //    own retry timer without DSH restart or any user action.
    harness.setCatalogMode('ready');
    state = await waitFor(() => fake.getState(), (s) => s.ok === true && s.status === 'eligible');
    assert.equal(state.current, 'deepseek-v4.1-flash-1017');
    assert.equal(state.text, '自动选择 · DeepSeek v4.1 Flash 1017');
    assert.equal(state.reason, null);
    assert.equal(state.catalog.status, 'ready');
    assert.equal(state.catalog.error, null);
    assert.deepEqual(state.catalog.configuredModels, ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash']);
    const listed = await llm.listModels(PROVIDER);
    assert.deepEqual(listed.map((model) => model.id), ['auto', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash']);
    assert.equal(listed[0].provider, PROVIDER);
    assert.match(listed[0].description, /自动选择/);
    assert.deepEqual(listed[0].inputModalities, ['text', 'image'], 'base metadata is filled in once the real catalog becomes readable');

    const dispatched = await llm.prepareCall({ provider: PROVIDER, model: 'auto', reasoningEffort: undefined });
    assert.equal(harness.prepared().model, 'deepseek-v4.1-flash-1017');
    assert.equal(harness.prepared().reasoningEffort, 'high');
    assert.equal(dispatched.model, 'deepseek-v4.1-flash-1017');

    let logs = readLog(logPath);
    const firstEmpty = logs.find((entry) => entry.event === 'catalog-empty');
    assert.ok(firstEmpty, 'startup catalog-empty transition is logged');
    assert.equal(firstEmpty.trigger, 'startup');
    assert.equal(firstEmpty.previousStatus, 'loading');
    assert.equal(firstEmpty.status, 'empty');
    assert.deepEqual(firstEmpty.configuredRealModels, []);
    const firstReady = logs.find((entry) => entry.event === 'catalog-refreshed');
    assert.ok(firstReady, 'successful recovery is logged');
    assert.equal(firstReady.previousStatus, 'empty');
    assert.equal(firstReady.status, 'ready');
    assert.deepEqual(firstReady.configuredRealModels, ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash']);
    assert.ok(logs.some((entry) => entry.event === 'plugin-active' && entry.catalogStatus === 'empty'));
    const firstBlocked = logs.find((entry) => entry.event === 'request-blocked');
    assert.equal(firstBlocked.reason, 'catalog-empty');
    assert.match(firstBlocked.detail, /credentials may not be ready/);
    assert.equal(firstBlocked.text, '自动选择 · 未发现已配置模型');
    assert.ok(logs.some((entry) => entry.event === 'auxiliary-alias-locked' && entry.lockedRealModel === 'deepseek-v4.1-flash-1017'));

    // 3. A later credential/catalog failure must drop readiness rather than
    //    reusing the old snapshot; DSH's model-updated notification refreshes.
    harness.setCatalogMode('error');
    fake.bus.emit('llm/models-updated', PROVIDER);
    state = await waitFor(() => fake.getState(), (s) => s.status === 'catalog-unavailable');
    assert.equal(state.ok, false);
    assert.equal(state.current, null);
    assert.equal(state.text, '自动选择 · 模型目录读取失败');
    assert.match(state.reason, /credential backend warming up/);
    assert.equal(state.catalog.status, 'error');
    assert.deepEqual(state.catalog.configuredModels, []);
    await assert.rejects(() => llm.prepareCall({ provider: PROVIDER, model: 'auto' }), (error) => {
      assert.equal(error.code, 'AUTO_MODEL_NO_ELIGIBLE_MODEL');
      assert.match(error.message, /模型目录读取失败.*credential backend warming up/);
      assert.doesNotMatch(error.message, /暂无合格模型/);
      return true;
    });
    logs = readLog(logPath);
    const failed = logs.find((entry) => entry.event === 'catalog-read-failed');
    assert.ok(failed, 'catalog failure transition is logged');
    assert.equal(failed.previousStatus, 'ready');
    assert.equal(failed.status, 'error');
    assert.equal(failed.message, 'credential backend warming up');

    // 4. Saving/updating the credential emits a DSH credentials event; the
    //    plugin refreshes immediately and resumes routing the same model.
    harness.setCatalogMode('ready');
    fake.bus.emit('credentials/reference-updated', 'EXAMPLE_PROVIDER_API_KEY');
    state = await waitFor(() => fake.getState(), (s) => s.ok === true && s.current === 'deepseek-v4.1-flash-1017');
    assert.equal(state.text, '自动选择 · DeepSeek v4.1 Flash 1017');
    assert.equal(state.catalog.status, 'ready');
    logs = readLog(logPath);
    const recovered = logs.filter((entry) => entry.event === 'catalog-refreshed').at(-1);
    assert.equal(recovered.previousStatus, 'error');
    assert.equal(recovered.status, 'ready');
    assert.equal((await llm.prepareCall({ provider: PROVIDER, model: 'auto' })).model, 'deepseek-v4.1-flash-1017');

    // 5. Dispose/HMR symmetry: every wrapped method is restored, every event
    //    listener is removed, and no timer keeps polling the old catalog.
    fake.dispose();
    for (const key of Object.keys(originals)) assert.equal(llm[key], originals[key], `${key} restored`);
    for (const event of ['llm/models-updated', 'llm/adapters-updated', 'credentials/reference-updated', 'credentials/record-updated']) {
      assert.equal(fake.bus.count(event), 0, `${event} listener removed`);
    }
    const callsAtDispose = harness.listCalls();
    await sleep(80);
    assert.equal(harness.listCalls(), callsAtDispose, 'retry/evaluation timers stopped');
  } finally {
    try { fake?.dispose(); } catch {}
    if (previousConfigPath === undefined) delete process.env.DSH_AUTO_MODEL_CONFIG;
    else process.env.DSH_AUTO_MODEL_CONFIG = previousConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
