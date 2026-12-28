import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.mjs';
import { normalizeListing } from '../src/market.mjs';
import { rankBudgetChannels, applyBudgetPoolUpdate, isPoolCompliant, buildGuardMarkdown, auditActivePins } from '../src/budget-guard.mjs';

function rawRow({ id, model = 'm', supplier = id, input = 1200, output = 4800, success24 = 9900, success7 = 9900, calls = 1000, peak = false, bps = undefined, ttft = 1000 } = {}) {
  return {
    channel_id: id, listing_id: id + 10000, model_name: model, channel_name: `ch-${id}`,
    supplier_id: supplier, supplier_name: `sup-${supplier}`,
    charge_type: 'per_token', pricing_currency: 'USD', pricing_unit: 'per_1m_tokens',
    input_price_micros: input, output_price_micros: output, cache_read_price_micros: 100, cache_write_price_micros: 0,
    per_request_price_micros: 0, listing_availability: 1, supplier_channel_disabled: false, user_channel_disabled: false,
    success_rate_24h: success24, success_rate_7d: success7, calls_24h: calls, avg_ttft_ms_24h: ttft,
    peak_follow: peak, peak_multiplier_bps: bps,
  };
}

test('budget guard ranking: only budget-safe channels passing health filters; composite score order; diverse suppliers for concurrency', () => {
  const base = loadConfig();
  const config = { ...base, routingGuard: { ...base.routingGuard, maxChannelsPerPool: 3 } };
  const rows = [
    rawRow({ id: 10, supplier: 1, input: 1200, success24: 9900 }),
    rawRow({ id: 11, supplier: 1, input: 1100, success24: 9950 }),
    rawRow({ id: 12, supplier: 2, input: 1300, success24: 9800 }),
    rawRow({ id: 13, supplier: 3, input: 1400, success24: 9700 }),
    rawRow({ id: 14, supplier: 4, input: 1500, success24: 9600 }),
    rawRow({ id: 15, supplier: 5, input: 2200, success24: 9999 }),
    rawRow({ id: 16, supplier: 6, input: 1600, success24: 8000 }),
    rawRow({ id: 17, supplier: 7, input: 1250, peak: true, bps: 20000 }),
    rawRow({ id: 18, supplier: 8, input: 1350, success7: 8000 }),
    // Two more suppliers that are budget-safe and healthy, so multi-supplier selection is still exercised.
    rawRow({ id: 19, supplier: 3, input: 1600 }),
    rawRow({ id: 20, supplier: 4, input: 1800 }),
  ];
  const snapshot = { rows: rows.map(normalizeListing), completeEnough: true, coverage: 1 };
  const got = rankBudgetChannels({ snapshot, model: 'm', exchangeRate: 7.3, config });
  // NEW POLICY: 13 (24h 97.0%) and 14 (24h 96.0%) are now below the 98.0% 24h health floor, so they
  // are excluded even though they fit budget. 15 is over the hard cap; 17 is over peak cap; 16/18
  // still fail stability. Qualified scores: #11 99.5 (ties #10, wins on lower primary price),
  // #10 99.5, #12 99.0, #19 95.596, #20 93.297. First pass takes one per supplier in score order:
  // #11 (sup 1), skips #10 (same supplier), #12 (sup 2), #19 (sup 3) => final score order [11, 12, 19].
  assert.deepEqual(got.map((c) => c.channelId), [11, 12, 19]);
  assert.deepEqual(got.map((c) => c.supplierId), [1, 2, 3]);
  assert.deepEqual(got.map((c) => c.priority), [100, 90, 80]);
  assert.deepEqual(got.map((c) => c.channelQualityScore), [99.5, 99, 95.596]);
  assert.ok(got.every((c) => c.pricePer100mCny <= 1.5 && c.peakStressPer100mCny <= 1.5));
  // With four slots, the fourth distinct supplier is preferred for concurrency over a second channel from supplier 1.
  const more = rankBudgetChannels({ snapshot, model: 'm', exchangeRate: 7.3, config: { ...config, routingGuard: { ...config.routingGuard, maxChannelsPerPool: 4 } } });
  assert.deepEqual(more.map((c) => c.channelId), [11, 12, 19, 20]);
  // A fifth slot then fills with the next highest-scoring channel regardless of supplier (#10, supplier 1).
  const five = rankBudgetChannels({ snapshot, model: 'm', exchangeRate: 7.3, config: { ...config, routingGuard: { ...config.routingGuard, maxChannelsPerPool: 5 } } });
  assert.deepEqual(five.map((c) => c.channelId), [11, 10, 12, 19, 20]);
});

test('budget guard channel quality settings: concrete routing-health composite is shipped in default config', () => {
  const cq = loadConfig().routingGuard.channelQuality;
  assert.equal(cq.minSuccess24hRaw, 9800);
  assert.equal(cq.minSuccess7dRaw, 9700);
  assert.equal(cq.maxAvgTtftMs24h, 3000);
  assert.equal(cq.minCalls24h, 1000);
  assert.equal(cq.speedReferenceMs, 1500);
  assert.deepEqual(cq.weights, { reliability: 0.5, speed: 0.25, cost: 0.25 });
  assert.match(cq.note, /运营选路/); assert.match(cq.note, /不是官方模型智能/); assert.match(cq.note, /TTFT/);
});

test('budget guard channel quality: hard health filters exclude slow, low-success, missing/zero-TTFT and thin-sample channels; composite prefers faster, more reliable value over a cheaper slow channel', () => {
  const config = loadConfig();
  const rows = [
    // Cheap, very reliable, but 3001ms is just over the hard TTFT ceiling: excluded.
    rawRow({ id: 201, supplier: 21, input: 1000, success24: 9999, success7: 9999, calls: 5000, ttft: 3001 }),
    // Very fast and cheap, but only 97.00% 24h success (<98.00% floor): excluded.
    rawRow({ id: 202, supplier: 22, input: 1000, success24: 9700, success7: 9800, calls: 5000, ttft: 500 }),
    // 24h look strong, but 7d 96.99% is below the 97.00% floor: excluded.
    rawRow({ id: 203, supplier: 23, input: 1010, success24: 9900, success7: 9699, calls: 5000, ttft: 400 }),
    // Missing latency must fail closed even with perfect success and traffic: excluded.
    rawRow({ id: 204, supplier: 24, input: 1020, success24: 9950, success7: 9950, calls: 5000, ttft: null }),
    // Zero TTFT is not a real measurement (and would divide by zero): excluded.
    rawRow({ id: 205, supplier: 25, input: 1030, success24: 9950, success7: 9950, calls: 5000, ttft: 0 }),
    // Fast and reliable but only 999 calls24h (<1000): excluded.
    rawRow({ id: 206, supplier: 26, input: 1040, success24: 9950, success7: 9950, calls: 999, ttft: 500 }),
    // Qualified: cheaper, but slower (3000ms ceiling) and less reliable (worst window 98.4%).
    rawRow({ id: 301, supplier: 11, input: 1100, success24: 9850, success7: 9840, calls: 3000, ttft: 3000 }),
    // Qualified: slightly pricier (primary ¥1.040119 > ¥1 target) but faster (600ms) and more reliable (99.6%).
    rawRow({ id: 302, supplier: 12, input: 1400, success24: 9980, success7: 9960, calls: 3000, ttft: 600 }),
    // Exact inclusive boundaries (24h 9800, 7d 9700, TTFT 3000ms, calls 1000) qualify with the lowest score.
    rawRow({ id: 310, supplier: 31, input: 1100, success24: 9800, success7: 9700, calls: 1000, ttft: 3000 }),
  ];
  const snapshot = { rows: rows.map(normalizeListing), completeEnough: true, coverage: 1 };
  const got = rankBudgetChannels({ snapshot, model: 'm', exchangeRate: 7.3, config });
  assert.deepEqual(got.map((c) => c.channelId), [302, 301, 310]);
  for (const id of [201, 202, 203, 204, 205, 206]) {
    assert.ok(!got.some((c) => c.channelId === id), `#${id} must be excluded by the channel-health hard filters`);
  }
  const [faster, slower, boundary] = got;
  // Composite beats pure price: the pricier channel wins because reliability/speed outweigh cost.
  assert.ok(faster.pricePer100mCny > slower.pricePer100mCny);
  assert.ok(faster.avgTtftMs24h < slower.avgTtftMs24h);
  assert.ok(Math.min(faster.successRate24hRaw, faster.successRate7dRaw) > Math.min(slower.successRate24hRaw, slower.successRate7dRaw));
  // #302: .5*99.6 + .25*100 + .25*100*(1.0/1.040119) = 49.8 + 25 + 24.03576 = 98.83576 -> 98.836.
  assert.equal(faster.channelQualityScore, 98.836);
  assert.equal(faster.reliabilityPct, 99.6);
  assert.equal(faster.avgTtftMs24h, 600);
  assert.equal(faster.calls24h, 3000);
  assert.equal(faster.successRate24hRaw, 9980);
  assert.equal(faster.successRate7dRaw, 9960);
  // #301: worst window is 7d 98.4%; .5*98.4 + .25*(100*1500/3000) + .25*100 = 49.2 + 12.5 + 25 = 86.7.
  assert.equal(slower.channelQualityScore, 86.7);
  assert.equal(slower.reliabilityPct, 98.4);
  assert.ok(slower.channelQualityScore < faster.channelQualityScore);
  // #310: .5*97.0 + .25*50 + .25*100 = 48.5 + 12.5 + 25 = 86.0 (inclusive boundaries pass).
  assert.equal(boundary.channelQualityScore, 86);
  assert.equal(boundary.reliabilityPct, 97);
  assert.deepEqual(got.map((c) => c.priority), [100, 90, 80]);
  assert.ok(got.every((c) => c.pricePer100mCny <= config.budget.maxCostPer100mCny && c.priceTier));
  for (const key of ['channelId', 'listingId', 'model', 'supplierId', 'priority', 'pricePer100mCny', 'peakStressPer100mCny', 'priceTier', 'channelQualityScore', 'reliabilityPct', 'avgTtftMs24h', 'calls24h', 'successRate24hRaw', 'successRate7dRaw']) {
    assert.ok(Object.hasOwn(faster, key), `chosen entry must include ${key}`);
  }
});

test('budget guard compliance: fallback on, wrong order, missing/extra members or wrong priority are not compliant', () => {
  const desired = [{ channelId: 2, priority: 100 }, { channelId: 3, priority: 90 }];
  const pool = {
    fallback_enabled: false, sort_strategy: 'user_priority_desc', config_version: 7,
    channels: [
      { channel_id: 2, state: 'active', route_effective: true, user_priority: 100, removed_at: 0 },
      { channel_id: 3, state: 'active', route_effective: true, user_priority: 90, removed_at: 0 },
    ],
  };
  assert.equal(isPoolCompliant(pool, desired), true);
  assert.equal(isPoolCompliant({ ...pool, fallback_enabled: true }, desired), false);
  assert.equal(isPoolCompliant({ ...pool, sort_strategy: 'price_asc' }, desired), false);
  assert.equal(isPoolCompliant({ ...pool, channels: [...pool.channels, { channel_id: 9, state: 'active', route_effective: true, removed_at: 0 }] }, desired), false);
  assert.equal(isPoolCompliant({ ...pool, channels: [pool.channels[0], { ...pool.channels[1], user_priority: 80 }] }, desired), false);
});

test('budget guard apply: adds safe channels, deletes over-budget member, sets priorities/fallback and reads back; no secrets in audit', async () => {
  let version = 5;
  const state = {
    token_id: 424242, token_name: 'Example Token', model_name: 'deepseek-v4.1-flash-1214',
    caps: { input_price_micros: 0, output_price_micros: 0, cache_read_price_micros: 0, cache_write_price_micros: 0, per_request_price_micros: 0 },
    sort_strategy: 'price_asc', fallback_enabled: true, auto_pool_enabled: false, health_status: 'all_down', min_cache_hit_rate_bps: null,
    channels: [{ channel_id: 990104, state: 'active', route_effective: true, removed_at: 0, user_priority: 100 }],
  };
  const writes = [];
  const rawPool = () => ({ ...state, config_version: version, channels: state.channels.map((c) => ({ ...c })) });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      assert.equal(req.headers.authorization, 'system-secret');
      assert.equal(req.headers['new-api-user'], '42');
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      const live = () => state.channels.filter((c) => !c.removed_at);
      if (req.method === 'GET' && p === '/api/subscriptions/777') { res.end(JSON.stringify({ success: true, data: rawPool() })); return; }
      if (req.method === 'PATCH' && p === '/api/subscriptions/777/channels') {
        const b = JSON.parse(raw); writes.push(['add', b]);
        if (!live().some((c) => c.channel_id === b.channel_id)) state.channels.push({ channel_id: b.channel_id, state: 'active', route_effective: false, removed_at: 0, user_priority: null });
        version++; res.end(JSON.stringify({ success: true, data: rawPool() })); return;
      }
      if (req.method === 'DELETE' && p === '/api/subscriptions/777/channels/990104') {
        writes.push(['delete', 990104]); state.channels.find((c) => c.channel_id === 990104).removed_at = 1798386000; version++;
        res.end(JSON.stringify({ success: true, data: rawPool() })); return;
      }
      if (req.method === 'PUT' && p === '/api/subscriptions/777/config') {
        const b = JSON.parse(raw); writes.push(['config', b]);
        assert.equal(b.expected_config_version, version);
        assert.equal(b.fallback_enabled, false);
        assert.equal(b.auto_pool_enabled, false);
        assert.deepEqual(b.caps, state.caps);
        assert.equal(b.min_cache_hit_rate_bps, null);
        state.fallback_enabled = b.fallback_enabled; state.sort_strategy = b.sort_strategy; state.auto_pool_enabled = b.auto_pool_enabled;
        for (const c of state.channels) if (!c.removed_at && !b.channels.some((x) => x.channel_id === c.channel_id)) c.removed_at = 1798386001;
        for (const want of b.channels) {
          let c = state.channels.find((x) => x.channel_id === want.channel_id);
          if (!c) { c = { channel_id: want.channel_id, removed_at: 0 }; state.channels.push(c); }
          c.removed_at = 0; c.state = 'active'; c.route_effective = true; c.user_priority = want.priority;
        }
        state.health_status = 'ok';
        version++;
        res.end(JSON.stringify({ success: true, data: rawPool() })); return;
      }
      res.statusCode = 404; res.end(JSON.stringify({ success: false, message: 'not found' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-guard-'));
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, paths: { state: dir } };
  const creds = { accessToken: 'system-secret', userId: '42' };
  const desired = [{ channelId: 990106, priority: 100, pricePer100mCny: 1.234567, supplierId: 7801 }, { channelId: 990107, priority: 90, pricePer100mCny: 1.234567, supplierId: 7802 }];
  try {
    const out = await applyBudgetPoolUpdate({ config, creds, poolId: 777, desired });
    assert.equal(out.status, 'UPDATED'); assert.equal(out.verified, true);
    assert.deepEqual(out.adds, [990106, 990107]); assert.deepEqual(out.removes, [990104]);
    assert.equal(state.fallback_enabled, false); assert.equal(state.sort_strategy, 'user_priority_desc');
    assert.deepEqual(state.channels.filter((c) => !c.removed_at).map((c) => [c.channel_id, c.user_priority, c.route_effective]), [[990106, 100, true], [990107, 90, true]]);
    const configWrite = writes.find(([k]) => k === 'config')[1];
    assert.deepEqual(configWrite.channels, [{ channel_id: 990106, priority: 100 }, { channel_id: 990107, priority: 90 }]);
    const beforeWrites = writes.length;
    const again = await applyBudgetPoolUpdate({ config, creds, poolId: 777, desired });
    assert.equal(again.status, 'UNCHANGED'); assert.equal(writes.length, beforeWrites);
    const audit = fs.readFileSync(path.join(dir, 'route-actions.jsonl'), 'utf8');
    assert.ok(!audit.includes('system-secret'));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('budget guard report labels budget-first policy and writes cap', () => {
  const base = loadConfig();
  const md = buildGuardMarkdown({
    date: '2026-12-28', localTime: '08:50:00', generatedAt: '2026-12-28T00:50:00.000Z', capCny: 1.5, exchangeRate: 7.3, outputShare: 0.0073, maxChannelsPerPool: 5,
    targetCny: base.budget.targetCostPer100mCny, channelQuality: base.routingGuard.channelQuality,
    summary: { total: 1, unchanged: 0, changed: 1, noBudget: 0, failed: 0 },
    pools: [{ poolId: 710001, tokenId: 424242, tokenName: 'Example Token', model: 'deepseek-v4.1-flash-1214', status: 'UPDATED', to: { fallbackEnabled: false, healthStatus: 'ok', channels: [] }, surviving: [{ channelId: 990106, pricePer100mCny: 1.234567, priority: 100, successRate24hRaw: 9960, successRate7dRaw: 9790, avgTtftMs24h: 1300, calls24h: 5000, channelQualityScore: 99.123 }] }],
    problems: [], notes: [],
  });
  assert.match(md, /预算优先/); assert.match(md, /≤ \*\*¥1.5\/亿\*\*/); assert.match(md, /全局智能兜底关闭/); assert.match(md, /#990106/);
  // The report explains the two-stage rule and shows concise per-channel health metrics.
  assert.match(md, /先过预算硬门槛/);
  assert.match(md, /预算合格后再按\*\*可靠性\/速度\/成本综合分\*\*从高到低选路，不再按纯价格排序/);
  assert.match(md, /慢渠道（TTFT 超限或缺失）和低成功率\/小样本渠道直接排除，不进入池/);
  assert.match(md, /不是官方模型智能\/智商评测/);
  assert.match(md, /24h 成功率 ≥ 98\.0%（原始值 ≥ 9800）/);
  assert.match(md, /7d 成功率 ≥ 97\.0%（原始值 ≥ 9700）/);
  assert.match(md, /24h 平均 TTFT 必须有限、>0 且 ≤ 3000ms（缺失\/0 直接不合格）/);
  assert.match(md, /调用样本 ≥ 1000/);
  assert.match(md, /可靠性×50% \+ 速度×25% \+ 成本×25%/);
  assert.match(md, /#990106\(¥1\.235, 99\.6%\/97\.9%, 1\.3s\) p100/);
});

test('budget guard pin audit: pins bypass pool order but never the budget/quality allowed set', () => {
  const allowed = new Map([['m', [{ channelId: 990103 }, { channelId: 990161 }]]]);
  const audit = auditActivePins([
    { tokenId: 1, tokenName: 'a', model: 'm', channelId: 990103, status: 'active', routeEffective: true },
    { tokenId: 1, tokenName: 'a', model: 'm', channelId: 990101, status: 'active', routeEffective: true },
    { tokenId: 1, tokenName: 'a', model: 'm', channelId: 990169, status: 'active', routeEffective: false },
  ], allowed);
  assert.deepEqual(audit.map((p) => [p.channelId, p.allowed, p.action]), [[990103, true, 'ALLOWED'], [990101, false, 'WOULD_UNPIN']]);
});
