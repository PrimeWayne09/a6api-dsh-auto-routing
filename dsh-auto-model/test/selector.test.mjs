import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeConfig, loadConfig, configProblems, evaluateReport, decide, AutoModelPlanner, displayNameOf } from '../src/selector.mjs';

const quality = { minSuccess24hRaw: 9800, minSuccess7dRaw: 9700, maxAvgTtftMs24h: 3000, minCalls24h: 1000, speedReferenceMs: 1500, weights: { reliability: 0.5, speed: 0.25, cost: 0.25 } };
const cfg = mergeConfig(os.tmpdir(), { reportPath: path.join(os.tmpdir(), 'routing-guard-latest.json'), tokenId: 424242 });
const ch = (id, over = {}) => ({ channelId: id, supplierId: id * 10, pricePer100mCny: 1.1, successRate24hRaw: 9950, successRate7dRaw: 9900, avgTtftMs24h: 1200, calls24h: 100000, ...over });
const plainChannels = [ch(1101, { channelQualityScore: 96.3 }), ch(1102, { pricePer100mCny: 1.45, avgTtftMs24h: 1013 })];
const u1017Channels = [ch(1101, { pricePer100mCny: 1.06, avgTtftMs24h: 1540 }), ch(1102, { pricePer100mCny: 1.39 }), ch(1103, { pricePer100mCny: 1.48 }), ch(1104, { pricePer100mCny: 1.47, avgTtftMs24h: 1580 }), ch(1105, { pricePer100mCny: 1.48, avgTtftMs24h: 1923 })];
const reportAt = '2026-12-28T10:00:00.000Z';
function makeReport({ plain = plainChannels, u1017 = u1017Channels, extra = [] } = {}) {
  return { schema: 'a6ops.budget-guard.v1', generatedAt: reportAt, capCny: 1.5, targetCny: 1, channelQuality: quality, pins: [], pools: [
    { poolId: 710001, tokenId: 424242, model: 'deepseek-v4.1-flash', status: plain.length ? 'UNCHANGED' : 'NO_BUDGET_CHANNEL', surviving: plain },
    { poolId: 710002, tokenId: 424242, model: 'deepseek-v4.1-flash-1017', status: u1017.length ? 'UNCHANGED' : 'NO_BUDGET_CHANNEL', surviving: u1017 },
  ] };
}
const now = Date.parse('2026-12-28T10:01:00.000Z');

test('evaluates only configured models on DSH token; raw hard gates and ranking', () => {
  const ev = evaluateReport(makeReport(), cfg, now);
  assert.equal(ev.ok, true);
  assert.equal(ev.candidates.length, 2);
  assert.deepEqual(ev.candidates.map((c) => c.id), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017']);
  const plain = ev.candidates.find((c) => c.id === 'deepseek-v4.1-flash');
  const u1017 = ev.candidates.find((c) => c.id === 'deepseek-v4.1-flash-1017');
  assert.equal(plain.eligible, true); assert.equal(u1017.eligible, true);
  assert.equal(plain.qualifiedChannels, 2); assert.equal(u1017.qualifiedChannels, 5);
  assert.ok(u1017.score - plain.score >= cfg.challengerMargin, `expected clear lead, got ${u1017.score}-${plain.score}`);
  assert.deepEqual(ev.ranking.map((r) => r.id), ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash']);
});

test('each hard gate rejects a channel; malformed/missing metrics fail closed', () => {
  const cases = [
    ['over budget', { pricePer100mCny: 1.5001 }], ['missing price', { pricePer100mCny: undefined }],
    ['24h low', { successRate24hRaw: 9799 }], ['7d low', { successRate7dRaw: 9699 }], ['missing 7d', { successRate7dRaw: undefined }],
    ['ttft high', { avgTtftMs24h: 3001 }], ['ttft missing', { avgTtftMs24h: undefined }], ['ttft zero', { avgTtftMs24h: 0 }],
    ['calls low', { calls24h: 999 }], ['calls missing', { calls24h: undefined }],
  ];
  for (const [label, over] of cases) {
    const ev = evaluateReport(makeReport({ plain: [ch(1101, over)], u1017: [] }), cfg, now);
    assert.equal(ev.ok, true, label);
    const plain = ev.candidates.find((c) => c.id === 'deepseek-v4.1-flash');
    assert.equal(plain.eligible, false, label);
    assert.ok(plain.reasons.length > 0, label);
    assert.equal(ev.status, 'no-eligible', label);
  }
});

test('one bad channel does not poison qualified siblings; only qualified count toward depth', () => {
  const ev = evaluateReport(makeReport({ plain: [ch(1101, { avgTtftMs24h: 9000 }), ch(1102)], u1017: [] }), cfg, now);
  const plain = ev.candidates.find((c) => c.id === 'deepseek-v4.1-flash');
  assert.equal(plain.eligible, true);
  assert.equal(plain.qualifiedChannels, 1);
  assert.equal(plain.bestChannelId, 1102);
  assert.equal(plain.channels.find((c) => c.channelId === 1101).eligible, false);
});

test('current eligible stays through ordinary fluctuations; challenger needs 3 consecutive clear wins', () => {
  const evaluation = (plainScore, uScore) => ({ ok: true, status: 'eligible', generatedAt: reportAt, candidates: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', eligible: true, score: plainScore, reasons: [] },
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', eligible: true, score: uScore, reasons: [] },
  ] });
  let state = { current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } };
  const step = (ev, autoActive = true) => { const r = decide(state, ev, cfg, { nowIso: reportAt, autoActive, configured: new Set(cfg.models.map((m) => m.id)) }); state = r.state; return r; };
  let r = step(evaluation(96.0, 97.0)); assert.equal(r.decision.type, 'hold-current'); assert.equal(state.current, 'deepseek-v4.1-flash');
  r = step(evaluation(96.0, 97.6)); assert.equal(r.decision.type, 'hold-challenger-pending'); assert.deepEqual(state.streak, { model: 'deepseek-v4.1-flash-1017', count: 1 });
  r = step(evaluation(96.0, 97.6)); assert.equal(state.streak.count, 2); assert.equal(state.current, 'deepseek-v4.1-flash');
  // jitter: one weak tick resets the streak
  r = step(evaluation(96.0, 96.2)); assert.equal(r.decision.type, 'hold-current'); assert.deepEqual(state.streak, { model: null, count: 0 });
  r = step(evaluation(96.0, 97.6)); assert.equal(state.streak.count, 1);
  r = step(evaluation(96.0, 97.6)); assert.equal(state.streak.count, 2);
  r = step(evaluation(96.0, 97.6)); assert.equal(r.decision.type, 'switch-challenger'); assert.equal(state.current, 'deepseek-v4.1-flash-1017'); assert.deepEqual(state.streak, { model: null, count: 0 });
  // once on 1017, plain must now earn the switch with 3 consecutive clear wins in the other direction
  r = step(evaluation(96.0, 95.9)); assert.equal(r.decision.type, 'hold-current'); assert.equal(state.current, 'deepseek-v4.1-flash-1017');
  r = step(evaluation(100.0, 95.0)); assert.equal(r.decision.type, 'hold-challenger-pending'); assert.equal(state.streak.model, 'deepseek-v4.1-flash');
  r = step(evaluation(100.0, 95.0)); r = step(evaluation(100.0, 95.0));
  assert.equal(r.decision.type, 'switch-challenger'); assert.equal(state.current, 'deepseek-v4.1-flash');
});

test('current falling below gates fails over immediately, even with streak zero', () => {
  const ev = { ok: true, status: 'eligible', generatedAt: reportAt, candidates: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', eligible: false, score: null, reasons: ['ttft 5000>3000'] },
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', eligible: true, score: 98.1, reasons: [] },
  ] };
  const r = decide({ current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } }, ev, cfg, { autoActive: false, configured: new Set(cfg.models.map((m) => m.id)) });
  assert.equal(r.decision.type, 'failover'); assert.equal(r.decision.from, 'deepseek-v4.1-flash'); assert.equal(r.decision.to, 'deepseek-v4.1-flash-1017'); assert.equal(r.state.current, 'deepseek-v4.1-flash-1017'); assert.equal(r.view.ok, true);
});

test('challenger streak pauses while no live auto session exists', () => {
  const ev = { ok: true, status: 'eligible', generatedAt: reportAt, candidates: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', eligible: true, score: 96, reasons: [] },
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', eligible: true, score: 100, reasons: [] },
  ] };
  let state = { current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } };
  for (let i = 0; i < 5; i++) { const r = decide(state, ev, cfg, { autoActive: false, configured: new Set(cfg.models.map((m) => m.id)) }); state = r.state; assert.equal(r.decision.type, 'hold-current'); assert.equal(state.streak.count, 0); }
  assert.equal(state.current, 'deepseek-v4.1-flash');
});

test('request-time report refresh never advances challenger evidence, but still fails over an ineligible current', () => {
  const better = { ok: true, status: 'eligible', generatedAt: reportAt, candidates: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', eligible: true, score: 96, reasons: [] },
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', eligible: true, score: 100, reasons: [] },
  ] };
  const configured = new Set(cfg.models.map((m) => m.id));
  let state = { current: 'deepseek-v4.1-flash', streak: { model: 'deepseek-v4.1-flash-1017', count: 2 } };
  for (let i = 0; i < 4; i++) {
    const r = decide(state, better, cfg, { trigger: 'request', advanceChallenger: false, autoActive: true, configured });
    state = r.state; assert.equal(r.decision.type, 'hold-challenger-pending'); assert.equal(state.current, 'deepseek-v4.1-flash'); assert.deepEqual(state.streak, { model: 'deepseek-v4.1-flash-1017', count: 2 });
  }
  const broken = { ok: true, status: 'eligible', generatedAt: reportAt, candidates: [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', eligible: false, score: null, reasons: ['ttft 5000>3000'] },
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek v4.1 Flash 1017', eligible: true, score: 97, reasons: [] },
  ] };
  const r = decide(state, broken, cfg, { trigger: 'request', advanceChallenger: false, autoActive: true, configured });
  assert.equal(r.decision.type, 'failover'); assert.equal(r.state.current, 'deepseek-v4.1-flash-1017');
});

test('no eligible or stale/invalid report blocks instead of silently falling back', () => {
  const none = evaluateReport(makeReport({ plain: [], u1017: [] }), cfg, now);
  assert.equal(none.ok, true); assert.equal(none.status, 'no-eligible');
  let r = decide({ current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } }, none, cfg, { configured: new Set(cfg.models.map((m) => m.id)) });
  assert.equal(r.decision.type, 'blocked-no-eligible'); assert.equal(r.view.ok, false); assert.equal(r.view.current, null);
  const stale = evaluateReport(makeReport(), cfg, Date.parse('2026-12-28T11:00:00.000Z'));
  assert.equal(stale.ok, false); assert.equal(stale.status, 'report-stale');
  r = decide({ current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } }, stale, cfg, { configured: new Set(cfg.models.map((m) => m.id)) });
  assert.equal(r.decision.type, 'blocked-unavailable'); assert.equal(r.view.ok, false);
  const wrongSchema = evaluateReport({ schema: 'nope' }, cfg, now); assert.equal(wrongSchema.ok, false);
  // A6-eligible models that are not configured in DSH must never be selected.
  const onlyUnknown = evaluateReport(makeReport(), { ...cfg, models: [{ id: 'gpt-6-luna', name: 'Luna' }, ...cfg.models] }, now);
  assert.equal(onlyUnknown.candidates.length, 3);
  assert.equal(onlyUnknown.candidates[0].eligible, false); // gpt-6-luna has no pool / is not eligible
  assert.equal(onlyUnknown.candidates[1].eligible, true);
  r = decide({ current: 'deepseek-v4.1-flash', streak: { model: null, count: 0 } }, onlyUnknown, cfg, { configured: new Set(['gpt-6-luna']) });
  assert.equal(r.decision.type, 'blocked-no-eligible'); assert.equal(r.view.ok, false); assert.equal(r.view.current, null);
});

test('planner persists streak across restart, logs request routes, and fails closed when stale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-model-test-'));
  try {
    const reportPath = path.join(dir, 'routing-guard-latest.json');
    const config = mergeConfig(dir, { reportPath, tokenId: 424242, statePath: path.join(dir, 'var', 'state.json'), logPath: path.join(dir, 'var', 'log.jsonl') });
    fs.writeFileSync(reportPath, JSON.stringify(makeReport()));
    let clock = now;
    const make = () => new AutoModelPlanner(config, { now: () => clock, hasAutoSession: () => true, getConfiguredIds: () => new Set(cfg.models.map((m) => m.id)) });
    let planner = make();
    assert.equal(planner.publicView().current, 'deepseek-v4.1-flash');
    let view = planner.evaluate('startup'); assert.equal(view.ok, true); assert.equal(view.current, 'deepseek-v4.1-flash'); assert.equal(view.streak.count, 1);
    clock += 20000; view = planner.evaluate('timer'); assert.equal(view.streak.count, 2);
    // restart in the middle of the challenger streak
    planner = make(); assert.equal(planner.state.streak.count, 2); assert.equal(planner.state.current, 'deepseek-v4.1-flash');
    clock += 20000; view = planner.evaluate('timer'); assert.equal(view.current, 'deepseek-v4.1-flash-1017'); assert.equal(view.text, '自动选择 · DeepSeek v4.1 Flash 1017'); assert.equal(view.streak.count, 0);
    const locked = planner.resolveForRequest('session-test'); assert.equal(locked.model, 'deepseek-v4.1-flash-1017'); assert.equal(locked.reasoningEffort, 'high'); assert.equal(locked.view.currentName, displayNameOf(config, 'deepseek-v4.1-flash-1017'));
    const lines = fs.readFileSync(config.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.event === 'request-route' && l.sessionId === 'session-test' && l.lockedRealModel === 'deepseek-v4.1-flash-1017' && l.display === '自动选择 · DeepSeek v4.1 Flash 1017'));
    assert.ok(lines.some((l) => l.event === 'state-restored' && l.current === 'deepseek-v4.1-flash' && l.streak.count === 2));
    const saved = JSON.parse(fs.readFileSync(config.statePath, 'utf8')); assert.equal(saved.current, 'deepseek-v4.1-flash-1017');
    // stale report: blocked
    clock += config.maxReportAgeMs + 60000; view = planner.evaluate('timer'); assert.equal(view.ok, false); assert.equal(view.status, 'report-stale'); assert.equal(view.current, null);
    assert.throws(() => planner.resolveForRequest('session-test'), /AUTO_MODEL_NO_ELIGIBLE|暂无合格模型/);
    // newer report: recovers and fails over if needed
    clock = now; const fresh = makeReport({ plain: [] }); fresh.generatedAt = new Date(clock).toISOString(); fs.writeFileSync(reportPath, JSON.stringify(fresh));
    view = planner.evaluate('timer'); assert.equal(view.ok, true); assert.equal(view.current, 'deepseek-v4.1-flash-1017');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('public defaults contain no deployment path/token and fail closed until configured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-model-unconfigured-'));
  try {
    const config = loadConfig(dir, {}, { DSH_AUTO_MODEL_CONFIG: path.join(dir, 'missing.json') });
    assert.equal(config.reportPath, '');
    assert.equal(config.tokenId, null);
    assert.ok(configProblems(config).some((p) => p.includes('reportPath')));
    assert.ok(configProblems(config).some((p) => p.includes('tokenId')));
    const planner = new AutoModelPlanner(config, { now: () => now, hasAutoSession: () => true, getConfiguredIds: () => new Set(cfg.models.map((m) => m.id)) });
    assert.equal(planner.state.status, 'not-configured');
    const view = planner.evaluate('startup');
    assert.equal(view.ok, false); assert.equal(view.current, null); assert.equal(view.status, 'not-configured');
    assert.throws(() => planner.lockForAlias('s'), /AUTO_MODEL_NO_ELIGIBLE_MODEL|暂无合格模型/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig precedence: defaults < ignored local JSON < explicit overrides; relative paths resolve under project root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-model-config-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.local.json'), JSON.stringify({ reportPath: 'reports/guard.json', tokenId: 424242, evaluationIntervalMs: 5000, models: [{ id: 'x', name: 'Model X' }, { id: 'y', name: 'Model Y' }] }));
    const loaded = loadConfig(dir);
    assert.equal(loaded.reportPath, path.resolve(dir, 'reports/guard.json'));
    assert.equal(loaded.tokenId, 424242);
    assert.equal(loaded.evaluationIntervalMs, 5000);
    assert.equal(loaded.initialModel, 'x');
    assert.deepEqual(configProblems(loaded), []);
    const overridden = loadConfig(dir, { evaluationIntervalMs: 9000, tokenId: 424243 });
    assert.equal(overridden.evaluationIntervalMs, 9000); assert.equal(overridden.tokenId, 424243);
    fs.writeFileSync(path.join(dir, 'config.local.json'), '{ not valid json');
    const broken = loadConfig(dir);
    assert.ok(configProblems(broken).some((p) => p.includes('cannot load local config')));
    const none = new AutoModelPlanner(broken, { now: () => now, getConfiguredIds: () => new Set(['x']) }).evaluate('startup');
    assert.equal(none.ok, false); assert.equal(none.current, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
