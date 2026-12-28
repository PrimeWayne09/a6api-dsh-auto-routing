import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { decideRouteSwitch, applyRouteDecision, buildRoutingMarkdown } from '../src/routing.mjs';

const target = { tokenId: 424242, model: 'deepseek-v4.1-flash-1214', fallbackToSmartRouting: true };
const tasks = ['mmlu_pro_computer_science', 'mmlu_pro_math', 'ifeval'];
const scores = (a, b, c) => Object.fromEntries(tasks.map((id, i) => [id, { ok: true, value: [a, b, c][i] }]));
const subject = (channelId, vals, priceQualified = true) => ({ channelId, status: 'ok', priceQualified, pricePer100mCny: 1.34, tasks: scores(...vals) });
const evidence = (date, incumbentVals, challengerVals, opts = {}) => ({
  date, mode: 'route-evaluation', valid: true,
  target: { ...target, incumbentChannels: opts.incumbents || [990181], challengerChannels: [990106] },
  tasks: tasks.map((id) => ({ id })),
  candidates: [subject(opts.incumbentChannel || 990181, incumbentVals), subject(990106, challengerVals, opts.priceQualified !== false)],
});

test('routing policy: requires two consecutive days and never switches on one day', () => {
  const today = '2026-12-28';
  let d = decideRouteSwitch({ target, histories: [evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5])], today });
  assert.equal(d.action, 'HOLD');
  assert.equal(d.reason, 'NEED_TWO_CONSECUTIVE_DAYS');
  d = decideRouteSwitch({ target, histories: [evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5]), evidence('2026-12-27', [0.4, 0.4, 0.4], [0.4, 0.5, 0.4])], today });
  assert.equal(d.action, 'SWITCH');
  assert.equal(d.selected.channelId, 990106);
});

test('routing policy: holds on regression, tie, failed task, missing previous day or over-budget challenger', () => {
  const today = '2026-12-28';
  const goodPrev = evidence('2026-12-27', [0.4, 0.4, 0.4], [0.4, 0.5, 0.4]);
  const check = (cur, reason, prev = goodPrev) => {
    const d = decideRouteSwitch({ target, histories: [cur, prev], today });
    assert.equal(d.action, 'HOLD');
    assert.match(JSON.stringify(d), new RegExp(reason));
  };
  check(evidence(today, [0.5, 0.5, 0.5], [0.6, 0.49, 0.5]), 'regressed');
  check(evidence(today, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]), 'not_strictly_better');
  check(evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5], { priceQualified: false }), 'challenger_over_budget');
  check(evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5]), 'NEED_TWO_CONSECUTIVE_DAYS', evidence('2026-12-26', [0.4, 0.4, 0.4], [0.4, 0.5, 0.4]));
  const broken = evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5]);
  broken.candidates[1].tasks.ifeval.ok = false;
  check(broken, 'challenger_not_fully_evaluated');
});

test('routing policy: must not regress against any active incumbent', () => {
  const today = '2026-12-28';
  const cur = evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5]);
  cur.target.incumbentChannels = [990181, 990199];
  cur.candidates.push(subject(990199, [0.5, 0.6, 0.5]));
  const prev = evidence('2026-12-27', [0.4, 0.4, 0.4], [0.4, 0.5, 0.4]);
  prev.target.incumbentChannels = [990181, 990199];
  prev.candidates.push(subject(990199, [0.4, 0.4, 0.4]));
  const d = decideRouteSwitch({ target, histories: [cur, prev], today });
  assert.equal(d.action, 'HOLD');
  assert.match(JSON.stringify(d), /regressed:mmlu_pro_math/);
});

test('routing execution: pins only the proven challenger, verifies readback and audits without secrets', async () => {
  let pins = [{ token_id: 424242, model_name: target.model, channel_id: 990181, status: 'active', route_effective: true, fallback_to_smart_routing: true }];
  const writes = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      assert.equal(req.headers['new-api-user'], '42');
      assert.equal(req.headers.authorization, 'system-secret');
      if (req.method === 'GET' && req.url.startsWith('/api/marketplace/pins')) { res.end(JSON.stringify({ success: true, data: pins })); return; }
      if (req.method === 'POST' && req.url === '/api/marketplace/pin') {
        const b = JSON.parse(raw); writes.push(b);
        pins = [{ token_id: b.token_id, model_name: b.model_name, channel_id: b.channel_id, status: 'active', route_effective: true, fallback_to_smart_routing: b.fallback_to_smart_routing }];
        res.end(JSON.stringify({ success: true, data: pins[0] })); return;
      }
      res.statusCode = 404; res.end(JSON.stringify({ success: false }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-route-'));
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, paths: { state: dir } };
  const creds = { accessToken: 'system-secret', userId: '42' };
  const today = '2026-12-28';
  const decision = decideRouteSwitch({ target, histories: [evidence(today, [0.5, 0.5, 0.5], [0.6, 0.5, 0.5]), evidence('2026-12-27', [0.4, 0.4, 0.4], [0.4, 0.5, 0.4])], today });
  try {
    const no = await applyRouteDecision({ config, creds, target, decision: { action: 'HOLD', reason: 'NEED_TWO_CONSECUTIVE_DAYS' } });
    assert.equal(no.status, 'NO_CHANGE'); assert.equal(writes.length, 0);
    const out = await applyRouteDecision({ config, creds, target, decision });
    assert.equal(out.status, 'APPLIED'); assert.equal(out.previousChannelId, 990181);
    assert.equal(writes.length, 1); assert.deepEqual(writes[0], { token_id: 424242, model_name: target.model, channel_id: 990106, fallback_to_smart_routing: true });
    const audit = fs.readFileSync(path.join(dir, 'route-actions.jsonl'), 'utf8');
    assert.ok(!audit.includes('system-secret'));
    const md = buildRoutingMarkdown({ decision, target, histories: [], action: out });
    assert.match(md, /满足切换条件 → #990106/); assert.match(md, /切换后：#990106/);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
