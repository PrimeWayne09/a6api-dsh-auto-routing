import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../src/config.mjs';
import { normalizeListing } from '../src/market.mjs';
import { ledgerStatus } from '../src/ledger.mjs';
import { startLedgerProxy, inspectRuntime, buildUpstreamMarkdown, buildUpstreamHtml, writeUpstreamStatus } from '../src/upstream.mjs';

function rawRow({ id = 9001, model = 'cheap-model', input = 1500, output = 6000, cache = 750 } = {}) {
  return {
    channel_id: id, listing_id: id + 1000, model_name: model, channel_name: `ch-${id}`,
    supplier_name: `sup-${id}`, charge_type: 'per_token', pricing_currency: 'USD', pricing_unit: 'per_1m_tokens',
    input_price_micros: input, output_price_micros: output, cache_read_price_micros: cache,
    cache_write_price_micros: 0, per_request_price_micros: 0, listing_availability: 1,
    supplier_channel_disabled: false, user_channel_disabled: false, success_rate_24h: 9950,
    success_rate_7d: 9900, calls_24h: 120, avg_ttft_ms_24h: 1500, system_review_count: 10, review_rating_tenths: 50,
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('upstream: pinned MIT lm-eval runtime is installed and active config uses only official tasks', (t) => {
  const config = loadConfig();
  const runtime = inspectRuntime(config);
  if (!runtime.ok) {
    // The pinned Python runtime is an optional local dependency, not stored in Git.
    t.skip(`optional .runtime Python not installed in this checkout: ${runtime.error}`);
    return;
  }
  assert.equal(runtime.version, '0.4.13');
  assert.match(runtime.file.replace(/\\/g, '/'), /\.runtime\/venv\/Lib\/site-packages\/lm_eval\/__init__\.py$/);
  const u = config.upstreamBenchmark;
  assert.equal(u.framework, 'EleutherAI/lm-evaluation-harness');
  assert.deepEqual(u.tasks.map((t) => t.id), ['mmlu_pro_computer_science', 'mmlu_pro_math', 'ifeval']);
  assert.equal(u.tasks[0].metric, 'exact_match,custom-extract');
  assert.equal(u.tasks[2].metric, 'prompt_level_strict_acc,none');
  assert.ok(u.tasks.every((t) => t.limit === 8));
  // Self-authored suites and graders are not part of the active project anymore.
  assert.equal(fs.existsSync(path.join(config.paths.root, 'src', 'suite.mjs')), false);
  assert.equal(fs.existsSync(path.join(config.paths.root, 'src', 'grading.mjs')), false);
  assert.equal(fs.existsSync(path.join(config.paths.root, 'evals')), false);
  assert.equal(config.quality, undefined);
});

test('upstream proxy: forwards the unmodified upstream request to channel-scoped A6 endpoint and records ledger', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen = { auth: req.headers.authorization, url: req.url, body: JSON.parse(raw) };
      res.writeHead(200, { 'content-type': 'application/json', 'x-oneapi-request-id': 'mock-request-1' });
      res.end(JSON.stringify({
        model: 'cheap-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'The answer is (A).' } }],
        usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
      }));
    });
  });
  const port = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-upstream-'));
  const base = loadConfig();
  const config = {
    ...base, baseUrl: `http://127.0.0.1:${port}`,
    paths: { ...base.paths, state: dir },
    budget: { ...base.budget, probeDailyCapCny: 1 },
    probes: { ...base.probes, maxRequestsPerMinute: 100, rateWindowMs: 1000 },
  };
  let proxy;
  try {
    proxy = await startLedgerProxy({ config, creds: { apiKey: 'sk-test-secret' }, exchangeRate: 7.3 });
    const candidate = normalizeListing(rawRow());
    Object.assign(proxy.state, { candidate, taskId: 'mmlu_pro_computer_science', requestCount: 0, error: null });
    const payload = {
      model: 'cheap-model', max_tokens: 2048, temperature: 0, seed: 1234, stop: ['Question:'],
      messages: [{ role: 'system', content: 'upstream system prompt' }, { role: 'user', content: 'official question' }],
    };
    const response = await fetch(proxy.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer local-ledger-proxy' }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.choices[0].message.content, 'The answer is (A).');
    assert.equal(out.choices[0].finish_reason, 'stop');
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.auth, 'Bearer sk-test-secret-9001');
    // Only the model credential is rewritten; prompt, few-shot messages, generation settings and seed pass through.
    assert.deepEqual(seen.body, payload);
    const led = ledgerStatus(config);
    assert.equal(led.calls, 1);
    assert.ok(led.committedCny > 0 && led.actualEstimateCny > 0);
    assert.ok(led.committedCny >= led.actualEstimateCny);
    assert.equal(proxy.state.lastReservation > 0, true);
    const entries = fs.readFileSync(path.join(dir, 'probe-ledger.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(entries.filter((e) => e.kind === 'reserved').length, 1);
    assert.equal(entries.filter((e) => e.kind === 'settled').length, 1);
    assert.equal(entries.find((e) => e.kind === 'reserved').taskId, 'mmlu_pro_computer_science#1');
    assert.ok(!fs.readFileSync(path.join(dir, 'probe-ledger.jsonl'), 'utf8').includes('sk-test-secret'));
  } finally {
    if (proxy) await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream proxy: hard cap blocks the call before any upstream request', async () => {
  let upstreamCalls = 0;
  const upstream = http.createServer((req, res) => { upstreamCalls++; res.writeHead(500); res.end('{}'); });
  const port = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-upstream-cap-'));
  const base = loadConfig();
  const config = {
    ...base, baseUrl: `http://127.0.0.1:${port}`, paths: { ...base.paths, state: dir },
    budget: { ...base.budget, probeDailyCapCny: 0.0000000001 },
    probes: { ...base.probes, maxRequestsPerMinute: 100, rateWindowMs: 1000 },
  };
  let proxy;
  try {
    proxy = await startLedgerProxy({ config, creds: { apiKey: 'sk-test-secret' }, exchangeRate: 7.3 });
    Object.assign(proxy.state, { candidate: normalizeListing(rawRow()), taskId: 'ifeval', requestCount: 0, error: null });
    const response = await fetch(proxy.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'cheap-model', messages: [{ role: 'user', content: 'x' }], max_tokens: 32 }) });
    assert.equal(response.status, 402);
    const out = await response.json();
    assert.match(out.error.message, /探针日预算封顶/);
    assert.equal(upstreamCalls, 0);
    assert.equal(ledgerStatus(config).calls, 0);
  } finally {
    if (proxy) await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream proxy: bounded retry recovers a transient relay failure with a separate ledger reservation', async () => {
  let upstreamCalls = 0;
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      upstreamCalls++;
      if (upstreamCalls === 1) {
        res.writeHead(524, { 'content-type': 'application/json', 'x-oneapi-request-id': 'mock-timeout-1' });
        res.end(JSON.stringify({ error: { message: '等待响应超时' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-oneapi-request-id': 'mock-retry-ok-2' });
      res.end(JSON.stringify({
        model: 'cheap-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'The answer is (B).' } }],
        usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
      }));
    });
  });
  const port = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-upstream-retry-'));
  const base = loadConfig();
  const config = {
    ...base, baseUrl: `http://127.0.0.1:${port}`,
    paths: { ...base.paths, state: dir },
    budget: { ...base.budget, probeDailyCapCny: 1 },
    probes: { ...base.probes, maxRequestsPerMinute: 100, rateWindowMs: 1000, maxTransientRetries: 2, transientRetryBaseDelayMs: 250, transientRetryMaxDelayMs: 250 },
  };
  let proxy;
  try {
    proxy = await startLedgerProxy({ config, creds: { apiKey: 'sk-test-secret' }, exchangeRate: 7.3 });
    Object.assign(proxy.state, { candidate: normalizeListing(rawRow()), taskId: 'mmlu_pro_computer_science', requestCount: 0, error: null, attemptsTotal: 0, retriesTotal: 0, transientErrors: [] });
    const response = await fetch(proxy.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'cheap-model', messages: [{ role: 'user', content: 'x' }], max_tokens: 32 }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, 'The answer is (B).');
    assert.equal(upstreamCalls, 2);
    assert.equal(proxy.state.requestCount, 1);
    assert.equal(proxy.state.retriesTotal, 1);
    assert.equal(proxy.state.attemptsTotal, 2);
    assert.equal(proxy.state.transientErrors[0].httpStatus, 524);
    const led = ledgerStatus(config);
    assert.equal(led.calls, 2); // failed reservation + successful retry both consume the hard cap
    assert.ok(led.committedCny > led.actualEstimateCny);
  } finally {
    if (proxy) await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream report: labels upstream provenance, official metrics and sampling limits; escapes supplier text', () => {
  const summary = {
    schema: 'a6ops.upstream.v1', generatedAt: '2026-12-27T13:00:00.000Z', date: '2026-12-27', runId: 'test',
    mode: 'upstream-screening', verdict: 'UPSTREAM_SCREENING_ONLY', valid: true,
    framework: { name: 'EleutherAI/lm-evaluation-harness', version: '0.4.13', license: 'MIT', gitHash: 'abc123' },
    tasks: [
      { id: 'mmlu_pro_computer_science', label: 'MMLU-Pro · Computer Science', metric: 'exact_match,custom-extract', limit: 8 },
      { id: 'ifeval', label: 'IFEval · Prompt-level strict', metric: 'prompt_level_strict_acc,none', limit: 8 },
    ],
    anchor: { channelId: 990108, model: 'anchor', isAnchor: true, pricePer100mCny: 148.61, status: 'ok', tasks: {
      mmlu_pro_computer_science: { ok: true, value: 0.875, stderr: 0.125, n: 8 }, ifeval: { ok: true, value: 1, stderr: 0, n: 8 },
    } },
    candidates: [{ channelId: 9001, model: '<script>alert(1)</script>', pricePer100mCny: 1.1, status: 'ok', tasks: {
      mmlu_pro_computer_science: { ok: true, value: 0.75, stderr: 0.16, n: 8 }, ifeval: { ok: true, value: 0.5, stderr: 0.2, n: 8 },
    } }],
    ledger: { committedCny: 0.2, actualEstimateCny: 0.02, calls: 48, capCny: 0.5 }, runSpend: { calls: 48, actualEstimateCny: 0.02 }, elapsedMs: 123456,
  };
  const md = buildUpstreamMarkdown(summary);
  assert.match(md, /EleutherAI\/lm-evaluation-harness/);
  assert.match(md, /不是完整官方成绩/);
  assert.match(md, /exact_match,custom-extract/);
  assert.match(md, /prompt_level_strict_acc,none/);
  assert.match(md, /87\.50%/);
  assert.match(md, /75\.00%/);
  assert.match(md, /不私自加权成一个“智商分”/);
  assert.ok(!md.includes('frontier-iq'));
  const html = buildUpstreamHtml(summary);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('不是完整官方成绩'));
});

test('upstream status: writes readiness report without making a paid request', () => {
  const base = loadConfig();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6ops-status-'));
  const config = { ...base, paths: { ...base.paths, reports: path.join(dir, 'reports'), state: path.join(dir, 'state') } };
  try {
    writeUpstreamStatus(config);
    const r = JSON.parse(fs.readFileSync(path.join(config.paths.reports, 'latest.json'), 'utf8'));
    assert.equal(r.schema, 'a6ops.upstream.v1');
    assert.equal(r.mode, 'upstream-ready');
    assert.equal(r.valid, false);
    assert.equal(r.verdict, 'NOT_RUN');
    assert.equal(r.candidates.length, 0);
    // Readiness report reflects the optional runtime's actual state without making a paid call.
    assert.equal(r.framework.runtimeOk, inspectRuntime(base).ok);
    assert.match(fs.readFileSync(path.join(config.paths.reports, 'latest.md'), 'utf8'), /没有有效推荐/);
    assert.equal(fs.existsSync(path.join(config.paths.state, 'probe-ledger.jsonl')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
