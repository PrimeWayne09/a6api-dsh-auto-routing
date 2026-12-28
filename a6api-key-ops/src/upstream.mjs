import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { loadCredentials } from './credentials.mjs';
import { fetchMarketSnapshot, fetchModelIds, fetchPeakSchedule, fetchStatus, loadMarketSnapshot } from './market.mjs';
import { annotateCandidate, selectCandidates } from './screening.mjs';
import { invokeChat } from './gateway.mjs';
import { ledgerStatus } from './ledger.mjs';
import { ensureDir, escapeHtml, fmtCny, localDate, localStamp, nowIso, readJson, safeErrorMessage, writeJson, writeText } from './util.mjs';
import { fetchControlInventory } from './control.mjs';

const FRAMEWORK_URL = 'https://github.com/EleutherAI/lm-evaluation-harness';
const TASK_URLS = {
  mmlu_pro_computer_science: 'https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro',
  mmlu_pro_math: 'https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro',
  ifeval: 'https://huggingface.co/datasets/google/IFEval',
};

function upstreamConfig(config = loadConfig()) {
  const u = config.upstreamBenchmark;
  if (!u?.tasks?.length) throw new Error('config.upstreamBenchmark.tasks 未配置；拒绝使用任何自制题集。');
  return u;
}

export function pythonPath(config = loadConfig()) {
  return path.resolve(config.paths.root, upstreamConfig(config).python);
}

export function runtimeEnv(config) {
  const u = upstreamConfig(config);
  return {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    HF_ENDPOINT: u.hfEndpoint || 'https://hf-mirror.com',
    HF_HOME: path.join(config.paths.runtime, 'hf'),
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
    NLTK_DATA: path.join(config.paths.runtime, 'nltk_data'),
    OPENAI_API_KEY: 'local-ledger-proxy',
  };
}

/** Read-only check that the pinned upstream package is installed in the project runtime. */
export function inspectRuntime(config = loadConfig()) {
  const u = upstreamConfig(config);
  const python = pythonPath(config);
  if (!fs.existsSync(python)) {
    return { ok: false, python, error: `缺少项目隔离 Python：${python}。请先按 docs/UPSTREAM.md 安装，不会回退到自制题。` };
  }
  const code = 'import importlib.metadata as m, lm_eval; print(m.version("lm-eval")); print(lm_eval.__file__)';
  const r = spawnSync(python, ['-c', code], { cwd: config.paths.root, env: runtimeEnv(config), encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (r.status !== 0) return { ok: false, python, error: (r.stderr || r.stdout || 'import failed').trim().slice(-600) };
  const [version, file] = String(r.stdout || '').trim().split(/\r?\n/);
  if (version !== u.expectedVersion) {
    return { ok: false, python, version, file, error: `lm-eval 版本 ${version || '?'} 与固定版本 ${u.expectedVersion} 不一致；先更新依赖与锁文件，再运行付费评测。` };
  }
  return { ok: true, python, version, file };
}

function openaiMessage(inv) {
  const m = inv.message || {};
  let content = '';
  if (typeof m.content === 'string') content = m.content;
  else if (Array.isArray(m.content)) content = m.content.map((x) => typeof x === 'string' ? x : (x?.text || '')).join('');
  else if (Array.isArray(m.tool_calls)) content = JSON.stringify(m.tool_calls);
  return { role: 'assistant', content };
}

/**
 * Local OpenAI-compatible bridge used ONLY for transport/accounting. Upstream lm-eval still owns
 * prompts, few-shot examples, generation settings and scoring. Every upstream request is reserved
 * against the existing append-only ledger BEFORE it reaches A6API, with channel-scoped routing.
 */
export async function startLedgerProxy({ config, creds, exchangeRate }) {
  const state = { candidate: null, taskId: null, requestCount: 0, error: null, lastReservation: null, attemptsTotal: 0, retriesTotal: 0, transientErrors: [] };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    let raw = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      raw += chunk;
      if (Buffer.byteLength(raw) > 2_000_000) { tooLarge = true; req.destroy(); }
    });
    req.on('end', async () => {
      if (tooLarge) return;
      let body;
      try { body = JSON.parse(raw); } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid JSON' } }));
        return;
      }
      if (!state.candidate || !state.taskId) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'proxy has no active candidate' } }));
        return;
      }
      state.requestCount++;
      try {
        const inv = await invokeChat({
          config, creds, candidate: state.candidate, body,
          taskId: `${state.taskId}#${state.requestCount}`, exchangeRate, now: new Date(),
        });
        state.lastReservation = inv.reservedCny;
        state.attemptsTotal += inv.attempts || 1;
        state.retriesTotal += Math.max(0, (inv.attempts || 1) - 1);
        if (inv.transientErrors?.length) {
          for (const e of inv.transientErrors) state.transientErrors.push({ request: state.requestCount, ...e });
        }
        if (!inv.ok) {
          state.error = `${inv.httpStatus || 'network'}: ${String(inv.error || 'upstream error').slice(0, 240)}`;
          res.writeHead(inv.httpStatus && inv.httpStatus >= 400 ? inv.httpStatus : 502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(inv.error || 'upstream error').slice(0, 500) } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: inv.requestId || `a6ops-${Date.now()}`, object: 'chat.completion',
          model: inv.modelReturned || state.candidate.model,
          choices: [{ index: 0, message: openaiMessage(inv), finish_reason: inv.finishReason || 'stop' }],
          usage: inv.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }));
      } catch (err) {
        const message = safeErrorMessage(err);
        state.error = message;
        res.writeHead(err?.code === 'PROBE_BUDGET_EXCEEDED' ? 402 : 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: message.slice(0, 500) } }));
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    state,
    async close() { await new Promise((resolve) => server.close(resolve)); },
  };
}

function findResults(dir) {
  const out = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^results_.*\.json$/.test(e.name)) out.push(p);
    }
  })(dir);
  return out.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

function stderrKey(metric) {
  return metric.includes(',') ? metric.replace(',', '_stderr,') : `${metric}_stderr`;
}

export async function runUpstreamTask({ config, task, limit, candidate, proxy, exchangeRate, outDir, log }) {
  fs.rmSync(outDir, { recursive: true, force: true });
  ensureDir(outDir);
  const u = upstreamConfig(config);
  // lm-eval owns generation/tasks. We only raise its client concurrency so slow
  // chat completions can use the account's paced request budget without idling.
  // The local ledger bridge remains the hard limiter (default 4 starts/minute).
  const numConcurrent = Math.max(1, Math.floor(Number(u.numConcurrent || 1)));
  const modelArgs = [
    `base_url=${proxy.url}`, `model=${candidate.model}`, 'tokenizer_backend=none',
    `num_concurrent=${numConcurrent}`, 'max_retries=0', `timeout=${Math.max(10, Math.ceil((config.probes.requestTimeoutMs || 180000) / 1000))}`,
  ].join(',');
  // null limit means the COMPLETE official split (no --limit flag). Never label a sampled run as full.
  const fullSplit = limit === null;
  const args = [
    '-m', 'lm_eval', 'run', '--model', 'local-chat-completions', '--model_args', modelArgs,
    '--tasks', task.id, ...(fullSplit ? [] : ['--limit', String(limit)]), '--apply_chat_template',
    '--output_path', outDir, '--log_samples',
  ];
  const started = Date.now();
  const child = spawn(pythonPath(config), args, { cwd: config.paths.root, env: runtimeEnv(config), windowsHide: true });
  let stdout = '';
  let stderr = '';
  const stdoutPath = path.join(outDir, 'lm_eval.stdout.log');
  const stderrPath = path.join(outDir, 'lm_eval.stderr.log');
  fs.writeFileSync(stdoutPath, '', 'utf8'); fs.writeFileSync(stderrPath, '', 'utf8');
  const stdoutStream = fs.createWriteStream(stdoutPath, { flags: 'a' });
  const stderrStream = fs.createWriteStream(stderrPath, { flags: 'a' });
  // Keep a bounded tail in memory for error reporting, while the on-disk logs
  // are streamed live and are never held back until the process exits.
  const keepTail = (s, chunk) => (s + chunk).slice(-4_000_000);
  child.stdout.on('data', (d) => { const s = d.toString('utf8'); stdout = keepTail(stdout, s); stdoutStream.write(s); });
  child.stderr.on('data', (d) => { const s = d.toString('utf8'); stderr = keepTail(stderr, s); stderrStream.write(s); });
  const exitCode = await new Promise((resolve) => { child.on('error', (e) => { stderr += String(e?.message || e); resolve(-1); }); child.on('close', (c) => resolve(c)); });
  await Promise.all([stdoutStream, stderrStream].map((stream) => new Promise((resolve) => stream.end(resolve))));
  const elapsedMs = Date.now() - started;
  if (exitCode !== 0) return { ok: false, exitCode, elapsedMs, error: proxy.state.error || stderr.trim().split(/\r?\n/).slice(-3).join(' | ').slice(-360) || `lm-eval exit ${exitCode}` };
  const file = findResults(outDir)[0];
  if (!file) return { ok: false, exitCode, elapsedMs, error: 'lm-eval 没有写出 results_*.json' };
  let raw;
  try { raw = readJson(file); } catch (err) { return { ok: false, exitCode, elapsedMs, error: `results JSON 无法解析：${safeErrorMessage(err)}` }; }
  const row = raw.results?.[task.id];
  const value = row?.[task.metric];
  if (!Number.isFinite(value)) return { ok: false, exitCode, elapsedMs, error: `上游结果缺少 ${task.id}.${task.metric}` };
  const stderrValue = Number(row?.[stderrKey(task.metric)]);
  return {
    ok: true, elapsedMs, taskId: task.id, metric: task.metric, value, fullSplit, limit: fullSplit ? null : limit,
    stderr: Number.isFinite(stderrValue) ? stderrValue : null,
    n: row.sample_len ?? null, officialTestSize: raw['n-samples']?.[task.id]?.original ?? null,
    upstreamVersion: raw.lm_eval_version || u.expectedVersion,
    upstreamGitHash: raw.git_hash || null, taskVersion: raw.versions?.[task.id] ?? null,
    output: path.relative(config.paths.root, file).replace(/\\/g, '/'),
  };
}

function candidateBrief(c) {
  return {
    key: c.key, channelId: c.channelId, listingId: c.listingId, model: c.model, supplierName: c.supplierName || '',
    pricePer100mCny: c.forecast?.primaryPer100mCny ?? null, peakStressPer100mCny: c.forecast?.peakStressPer100mCny ?? null,
    priceTier: c.priceTier, priceQualified: c.priceQualified, pricesCny: c.pricesCny,
  };
}

function pctValue(v) { return Number.isFinite(v) ? `${(v * 100).toFixed(2)}%` : '—'; }

function taskCell(subject, task) {
  const r = subject.tasks?.[task.id];
  if (!r) return '—';
  if (!r.ok) return `失败：${String(r.error || 'error').slice(0, 80)}`;
  return `**${pctValue(r.value)}** (${r.n ?? task.limit} 题${r.stderr != null ? `，SE ${(r.stderr * 100).toFixed(2)}pp` : ''})`;
}

export function buildUpstreamMarkdown(s) {
  const L = [];
  const isStatus = s.mode === 'upstream-ready';
  L.push(`# A6API 渠道评测 — ${isStatus ? '成熟开源基准接入状态' : '上游开源基准实测'} — ${s.date}`);
  L.push('');
  L.push(`**结论：${s.verdictLabel}**`);
  L.push('');
  if (s.executive) { L.push(s.executive); L.push(''); }
  if (isStatus) {
    L.push('> 当前没有有效推荐。之前自编的 16 题 / 23 题结论全部作废，不再参与任何质量判断。');
    L.push('');
    L.push('## 已接入的成熟开源项目');
    L.push('');
    L.push(`- **评测框架**：[${s.framework.name}](${FRAMEWORK_URL})，版本 **${s.framework.version}**，许可证 **${s.framework.license}**。题面、few-shot、生成参数、答案提取和评分全部由上游 \`lm-eval\` 执行；本项目不再自编题、不自写 grader。`);
    L.push('- **MMLU-Pro**（TIGER-Lab，NeurIPS 2024，代码/数据 Apache-2.0）：官方 test split 共 12,032 题、10 个选项；本项目只取官方题目做固定小样本日常筛查，不是完整榜单分数。');
    L.push('- **IFEval**（Google，指令遵循基准，数据集 541 条）：使用上游 `prompt_level_strict_acc` 严格指标，由上游规则校验器评分。');
    L.push('- GPQA Diamond 上游仓库存在，但其 HF 数据集为 gated，本机未登录授权，**没有绕过门禁**，当前不启用。');
    L.push('');
    L.push('## 下次每日运行计划');
    L.push('');
    L.push('| 上游任务 | 官方评分指标 | 每对象抽样上限 |');
    L.push('|---|---|---:|');
    for (const t of s.tasks) L.push(`| \`${t.id}\`（${t.label}） | \`${t.metric}\` | ${t.limit} |`);
    L.push('');
    L.push('- 同题同参数对比配置的高档锚点与预算内候选；每对象约 24 次请求，锚点+最多 5 条候选共 144 次；按 4 次/分钟串行，预计至少约 36 分钟。');
    L.push('- 所有上游请求经本地账本桥转发，仍受 **¥0.5/天**探针硬闸与渠道定向 Key 约束；不使用并发绕过平台限速。');
    L.push('- `--limit 8` 只是日常低成本筛查，置信区间会随报告列出；完整 MMLU-Pro/IFEval 分数必须跑完整官方 split，不能拿抽样值冒充榜单成绩。');
    L.push('');
    L.push('## 当前边界');
    L.push('');
    L.push('- 尚未进行完整付费实测，因此没有候选分数、没有推荐、没有观察名单。上游框架已用本地 mock 验证 MMLU-Pro 与 IFEval 两条链路；该验证不产生真实模型成绩。');
    L.push('- 不再输出自制“IQ 分数”或“相对高智商”认证；只报告公开基准的官方指标原值。');
    L.push('');
    L.push('详见项目 `docs/UPSTREAM.md`。');
    return L.join('\n');
  }
  L.push(`> 本次为 **${s.mode === 'upstream-smoke' ? '付费冒烟测试（1 题，不是质量结论）' : '上游基准日常小样本筛查'}**。所有题面、few-shot、评分由上游框架提供；本项目只做渠道转发、预算账本和结果展示。`);
  L.push('');
  L.push('## 上游来源与口径');
  L.push('');
  L.push(`- 框架：[${s.framework.name}](${FRAMEWORK_URL}) **v${s.framework.version}**（${s.framework.license}），上游 git hash：\`${s.framework.gitHash || '—'}\`。`);
  L.push('- 没有自编题、没有自写答案、没有自写 grader；本项目仅新增一个本地传输/记账桥，把上游 OpenAI 兼容请求定向到 A6 渠道并先预留后结算。');
  L.push('');
  L.push('| 上游任务 | 官方指标 | 本次 limit | 来源 |');
  L.push('|---|---|---:|---|');
  for (const t of s.tasks) L.push(`| \`${t.id}\`（${t.label}） | \`${t.metric}\` | ${t.limit} | [官方数据](${TASK_URLS[t.id] || FRAMEWORK_URL}) |`);
  L.push('');
  L.push('## 实测结果（上游原始指标）');
  L.push('');
  L.push('| 对象 | 渠道 / 模型 | 零缓存预测/亿 | ' + s.tasks.map((t) => t.label).join(' | ') + ' |');
  L.push('|---|---|---:|' + s.tasks.map(() => '---:').join('|') + '|');
  const rows = [s.anchor, ...(s.candidates || [])].filter(Boolean);
  for (const c of rows) {
    L.push(`| ${c.isAnchor ? '锚点' : '候选'} | #${c.channelId} \`${c.model}\` | ${money(c.pricePer100mCny)} | ` + s.tasks.map((t) => taskCell(c, t)).join(' | ') + ' |');
  }
  L.push('');
  if (s.candidates?.length) {
    for (const c of s.candidates) {
      if (c.status === 'ok') continue;
      L.push(`- 候选 #${c.channelId} \`${c.model}\` 状态：\`${c.status}\`${c.error ? `；${c.error}` : ''}`);
    }
    L.push('');
  }
  L.push('## 如何解读');
  L.push('');
  L.push('- **这些是上游指标的实测抽样值，不是完整官方成绩。** `--limit 8` 每题组只有 8 个样本，误差很大；禁止把本表写成“MMLU-Pro 官方得分 xx%”或完整排行榜名次。');
  L.push('- MMLU-Pro 指标是官方 few-shot `exact_match,custom-extract`；IFEval 是官方 `prompt_level_strict_acc`。两者不是同一量纲，本项目不私自加权成一个“智商分”。');
  L.push('- 小样本结果只用于数据积累与锚点校准，**不自动给出购买推荐**；完整认证门槛应依据上游官方成绩、置信区间与预先登记的政策，不用自编题目替代官方评测。');
  L.push('- 单项失败可能来自网关/渠道可用性；原始 stdout/stderr 与逐样本输出保存在运行目录，不修改上游得分。');
  L.push('');
  L.push('## 探针账本');
  L.push('');
  const p = s.ledger;
  if (p) L.push(`- 今日已承诺 **${money(p.committedCny, 6)} / ¥${p.capCny}**；按 usage 估算实耗 ${money(p.actualEstimateCny, 6)}；累计 ${p.calls} 次调用（含此前历史）。**估算不是 A6 实付账单。**`);
  L.push(`- 本次运行区间估算实耗：${money(s.runSpend?.actualEstimateCny, 6)}；新增账本调用 ${s.runSpend?.calls ?? '—'} 次；发出 ${s.runSpend?.requests ?? '—'} 个上游请求。`);
  L.push(`- 每对象：${(s.candidates || []).length + (s.anchor ? 1 : 0)} 个，共耗时 ${(s.elapsedMs / 1000).toFixed(1)} 秒。`);
  L.push('');
  L.push('## 复现');
  L.push('');
  L.push('# 在 a6api-key-ops 项目根目录运行：');
  L.push('```powershell');
  L.push(s.mode === 'upstream-smoke' ? 'node bin\\a6ops.mjs smoke' : 'node bin\\a6ops.mjs refresh');
  L.push('```');
  L.push('');
  return L.join('\n');
}

function money(v, digits = 3) { return Number.isFinite(v) ? `¥${Number(v).toFixed(digits)}` : '—'; }

export function buildUpstreamHtml(s) {
  const md = buildUpstreamMarkdown(s);
  // Self-contained, no external assets. Table markup is generated from structured fields, not from Markdown.
  const rows = [s.anchor, ...(s.candidates || [])].filter(Boolean).map((c) => `<tr><td>${c.isAnchor ? '锚点' : '候选'}</td><td>#${c.channelId} <code>${escapeHtml(c.model)}</code></td><td>${money(c.pricePer100mCny)}</td>${s.tasks.map((t) => `<td>${escapeHtml(taskCell(c, t).replace(/\*\*/g, ''))}</td>`).join('')}</tr>`).join('\n');
  const taskRows = s.tasks.map((t) => `<tr><td><code>${escapeHtml(t.id)}</code> · ${escapeHtml(t.label)}</td><td><code>${escapeHtml(t.metric)}</code></td><td>${t.limit}</td></tr>`).join('\n');
  const isStatus = s.mode === 'upstream-ready';
  const body = isStatus ? `
<h2>已接入的成熟开源项目</h2>
<div class="card"><p><strong>评测框架：</strong><a href="${FRAMEWORK_URL}">${escapeHtml(s.framework.name)}</a> v${escapeHtml(s.framework.version)}，许可证 ${escapeHtml(s.framework.license)}。题面、few-shot、答案提取与评分全部由上游 <code>lm-eval</code> 执行。</p>
<p><strong>MMLU-Pro：</strong>TIGER-Lab，NeurIPS 2024，官方 test split 12,032 题；本项目只抽样官方题目做日常筛查，不冒充完整榜单成绩。</p>
<p><strong>IFEval：</strong>Google 指令遵循基准，官方 541 条；使用上游 <code>prompt_level_strict_acc</code>。</p>
<p><strong>GPQA Diamond：</strong>HF 数据集 gated，本机无授权，未绕过门禁，当前不启用。</p></div>
<h2>下次每日运行计划</h2><div class="table-wrap"><table><thead><tr><th>上游任务</th><th>官方指标</th><th>抽样上限</th></tr></thead><tbody>${taskRows}</tbody></table></div>
<div class="note">每对象约 24 次请求；锚点+最多 5 条候选共 144 次。仍受 ¥0.5/天硬闸和 4 次/分钟串行限速。当前尚未完整实测，无候选分数、无推荐、无观察名单。</div>
` : `
<h2>上游来源与口径</h2><div class="card"><p>框架：<a href="${FRAMEWORK_URL}">${escapeHtml(s.framework.name)}</a> v${escapeHtml(s.framework.version)}（${escapeHtml(s.framework.license)}），git hash <code>${escapeHtml(s.framework.gitHash || '—')}</code>。</p><p>没有自编题、自写答案或自写 grader；本地仅做渠道转发、预算账本与结果展示。</p></div>
<div class="table-wrap"><table><thead><tr><th>上游任务</th><th>官方指标</th><th>抽样上限</th></tr></thead><tbody>${taskRows}</tbody></table></div>
<h2>实测结果（上游原始指标）</h2><div class="table-wrap"><table><thead><tr><th>对象</th><th>渠道 / 模型</th><th>零缓存预测/亿</th>${s.tasks.map((t) => `<th>${escapeHtml(t.label)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
<div class="note">这些是抽样实测值，不是完整官方成绩。<code>--limit 8</code> 样本很小，禁止当作排行榜成绩。MMLU-Pro 与 IFEval 不是同一量纲，不私自加权成“智商分”；当前只积累数据与校准锚点，不自动推荐。</div>
<div class="card"><p>今日账本：已承诺 <strong>${money(s.ledger?.committedCny, 6)} / ¥${s.ledger?.capCny ?? '—'}</strong>，按 usage 估算实耗 ${money(s.ledger?.actualEstimateCny, 6)}，累计 ${s.ledger?.calls ?? '—'} 次调用。本次估算实耗 ${money(s.runSpend?.actualEstimateCny, 6)}，新增账本调用 ${s.runSpend?.calls ?? '—'} 次。估算不是账单。</p></div>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>A6API · 上游开源基准</title><style>
body{margin:0;background:#f4f1ea;color:#17221b;font:14px/1.65 "Segoe UI","Microsoft YaHei UI",sans-serif}.shell{max-width:1120px;margin:0 auto;padding:32px 24px 56px}h1{font-size:30px;margin:0 0 8px}h2{font-size:18px;margin:28px 0 10px}.meta,.note{color:#5d685f;font-size:12.5px}.verdict{display:inline-block;margin:14px 0;padding:5px 12px;border-radius:999px;background:#e6efe8;color:#185c3b;font-weight:700}.card,.table-wrap,.note{background:#fffdf8;border:1px solid #dcd8cc;border-radius:12px;padding:14px 16px;margin:12px 0}.table-wrap{padding:0;overflow:auto}table{width:100%;border-collapse:collapse}th,td{padding:10px 12px;border-bottom:1px solid #ece8dc;text-align:left;vertical-align:top}th{font-size:12px;color:#5d685f;background:#faf8f2}code{font-family:Consolas,monospace;font-size:12.5px;background:#f0ede3;padding:1px 5px;border-radius:4px}a{color:#176442}footer{margin-top:28px;color:#5d685f;font-size:12px}</style></head><body><div class="shell">
<div class="meta">A6API Key Ops · 成熟开源评测 · ${escapeHtml(s.generatedAt)}</div><h1>${escapeHtml(s.title)}</h1><div class="verdict">${escapeHtml(s.verdictLabel)}</div><p>${escapeHtml(s.executive || '')}</p>
${body}<footer>只报告，不自动改路由。探针估算不是实付账单。上游框架与数据许可见 docs/UPSTREAM.md。</footer></div></body></html>`;
}

function writeUpstreamReports(config, summary, { promote = false, suffix = 'upstream-latest' } = {}) {
  summary.verdictLabel = {
    'upstream-ready': '上游已接入 · 尚未完整实测', 'upstream-smoke': '付费冒烟测试完成 · 非质量结论',
    'upstream-screening': '上游小样本筛查完成 · 仅报告原始指标', 'upstream-failed': '上游评测未完成',
  }[summary.mode === 'upstream-smoke' ? 'upstream-smoke' : summary.mode] || summary.verdict || summary.mode;
  const md = buildUpstreamMarkdown(summary);
  const html = buildUpstreamHtml(summary);
  ensureDir(config.paths.reports);
  writeText(path.join(config.paths.reports, `${suffix}.md`), md);
  writeText(path.join(config.paths.reports, `${suffix}.html`), html);
  writeJson(path.join(config.paths.reports, `${suffix}.json`), summary);
  if (promote) {
    writeText(path.join(config.paths.reports, 'latest.md'), md);
    writeText(path.join(config.paths.reports, 'latest.html'), html);
    writeJson(path.join(config.paths.reports, 'latest.json'), summary);
    const idx = path.join(config.paths.reports, 'upstream-index.json');
    const prev = readJson(idx, []);
    const entry = { date: summary.date, generatedAt: summary.generatedAt, mode: summary.mode, verdict: summary.verdict, html: `../runs/upstream/${summary.runId}/report.html`, md: `../runs/upstream/${summary.runId}/report.md` };
    writeJson(idx, [entry, ...prev.filter((x) => x.generatedAt !== entry.generatedAt)].slice(0, 120));
  }
  return { md, html };
}

export function writeUpstreamStatus(config = loadConfig()) {
  const runtime = inspectRuntime(config);
  const u = upstreamConfig(config);
  const now = new Date();
  const summary = {
    schema: 'a6ops.upstream.v1', generatedAt: nowIso(now), date: localDate(now, config.timezone), runId: 'status',
    mode: 'upstream-ready', verdict: 'NOT_RUN', valid: false,
    framework: { name: u.framework, version: runtime.version || u.expectedVersion, expectedVersion: u.expectedVersion, license: 'MIT', repo: FRAMEWORK_URL, runtimeOk: runtime.ok, runtimeError: runtime.error || null },
    tasks: u.tasks.map(({ id, label, metric, limit }) => ({ id, label, metric, limit })),
    anchor: null, candidates: [], ledger: ledgerStatus(config, now),
    executive: runtime.ok
      ? '评测器已切换到 EleutherAI lm-evaluation-harness（MIT）与官方 MMLU-Pro / IFEval 数据。自制题集已移出项目；当前尚无完整实测结果，也没有有效推荐。'
      : `上游评测器运行环境未就绪：${runtime.error}。当前没有有效推荐，也不会回退到自制题。`,
  };
  return writeUpstreamReports(config, summary, { promote: true });
}

export function withLock(config, fn) {
  const lock = path.join(config.paths.state, 'upstream-run.lock');
  ensureDir(config.paths.state);
  const token = `${process.pid}-${Date.now()}`;
  try {
    const fd = fs.openSync(lock, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: nowIso() })); fs.closeSync(fd);
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const old = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (Number.isInteger(old.pid)) {
        try { process.kill(old.pid, 0); } catch (e) { if (e?.code === 'ESRCH') stale = true; }
      }
    } catch { /* corrupt/mid-write lock: mtime decides */ }
    if (stale || Date.now() - fs.statSync(lock).mtimeMs > 2 * 3600 * 1000) { fs.unlinkSync(lock); return withLock(config, fn); }
    throw new Error('已有上游评测进程在运行；为避免重复扣费本次退出。');
  }
  // Full official splits intentionally run for hours. Refresh the lock heartbeat
  // so a midnight scheduled trigger cannot mistake a healthy long run for stale.
  const heartbeat = setInterval(() => {
    try {
      const cur = JSON.parse(fs.readFileSync(lock, 'utf8'));
      if (cur.token === token) { const t = new Date(); fs.utimesSync(lock, t, t); }
    } catch { /* checked/reclaimed below */ }
  }, 30_000);
  heartbeat.unref?.();
  return Promise.resolve().then(fn).finally(() => {
    clearInterval(heartbeat);
    try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.unlinkSync(lock); } catch {}
  });
}

async function runSubject({ config, creds, candidate, isAnchor, tasks, proxy, exchangeRate, outRoot, log, checkpoint, cpKey }) {
  const subject = { ...candidateBrief(candidate), isAnchor, status: 'ok', tasks: {}, error: null };
  for (const task of tasks) {
    const cached = checkpoint?.entries?.[`${cpKey}|${task.id}`];
    if (cached && fs.existsSync(path.resolve(config.paths.root, cached.output || ''))) {
      subject.tasks[task.id] = cached;
      log(`    ↺ 复用已保存上游结果 ${task.id}：${pctValue(cached.value)}`);
      continue;
    }
    log(`    → 上游 ${task.id}（limit ${task.limit}）…`);
    proxy.state.candidate = candidate;
    proxy.state.taskId = `${task.id}`;
    proxy.state.requestCount = 0;
    proxy.state.error = null;
    const dir = path.join(outRoot, `${candidate.channelId}-${task.id}`);
    const r = await runUpstreamTask({ config, task, limit: task.limit, candidate, proxy, exchangeRate, outDir: dir, log });
    subject.tasks[task.id] = r;
    log(`    ${r.ok ? '✓' : '✗'} ${task.id}：${r.ok ? pctValue(r.value) : String(r.error).slice(0, 160)}（${(r.elapsedMs / 1000).toFixed(1)}s）`);
    if (!r.ok) {
      subject.status = proxy.state.error?.includes('探针日预算封顶') || proxy.state.error?.includes('PROBE_BUDGET') ? 'budget_or_transport_failed' : 'upstream_task_failed';
      subject.error = r.error;
      break;
    }
    if (checkpoint) {
      checkpoint.entries[`${cpKey}|${task.id}`] = r;
      checkpoint.updatedAt = nowIso();
      writeJson(checkpoint.file, { updatedAt: checkpoint.updatedAt, entries: checkpoint.entries });
    }
  }
  return subject;
}

export async function runUpstreamBenchmark({ smoke = false, force = false, log = console.log } = {}) {
  const config = loadConfig();
  const u = upstreamConfig(config);
  const runtime = inspectRuntime(config);
  if (!runtime.ok) throw new Error(runtime.error);
  const creds = loadCredentials();
  if (!creds.apiKey) throw new Error('缺少 A6API_API_KEY；未发送任何付费请求。');
  return withLock(config, async () => {
    const now = new Date();
    const date = localDate(now, config.timezone);
    const stamp = localStamp(now).replace(/[: ]/g, '-');
    const rateInfo = await fetchStatus(config.baseUrl);
    const exchangeRate = rateInfo.usdExchangeRate;
    let snapshot;
    const latest = path.join(config.paths.state, 'market-latest.json.gz');
    if (smoke) {
      if (!fs.existsSync(latest)) throw new Error('smoke 需要最近一次免费市场快照；先运行 refresh --market-only 或完整 refresh。');
      snapshot = loadMarketSnapshot(latest);
    } else {
      log('1/4 免费只读：站点口径、模型目录、峰时与公开市场全量快照…');
      await fetchPeakSchedule(config.baseUrl);
      await fetchModelIds(config.baseUrl, creds.apiKey);
      snapshot = await fetchMarketSnapshot({ baseUrl: config.baseUrl, apiKey: creds.apiKey, snapshotPath: latest, pageSize: config.market.pageSize, log });
      if (!snapshot.completeEnough || snapshot.coverage < (config.market.coverageMin ?? 0.98)) throw new Error(`公开市场覆盖 ${(snapshot.coverage * 100).toFixed(2)}% 低于门槛；不沿用旧快照评测。`);
    }
    let anchorCandidate = null;
    let candidates;
    let tasks;
    let mode;
    if (smoke) {
      mode = 'upstream-smoke';
      const raw = snapshot.rows.find((r) => r.channelId === u.smoke.channelId && r.model === u.smoke.model)
        || snapshot.rows.find((r) => r.listingAvailability === 1 && !r.supplierDisabled && !r.userDisabled);
      if (!raw) throw new Error('smoke 在最近快照找不到可测挂牌。');
      const c = annotateCandidate(raw, { exchangeRate, profile: { outputShare: config.usageProfile.outputShare }, budget: config.budget, config });
      candidates = [c];
      tasks = u.tasks.filter((t) => u.smoke.taskIds.includes(t.id)).map((t) => ({ ...t, limit: Math.min(t.limit, u.smoke.limit) }));
    } else {
      mode = 'upstream-screening';
      log('2/4 按挂牌价、稳定性、预算初筛候选…');
      const modelIds = new Set(await fetchModelIds(config.baseUrl, creds.apiKey));
      const selection = selectCandidates({ snapshot, modelIds, exchangeRate, profile: { outputShare: config.usageProfile.outputShare, cacheHitShare: 0 }, config });
      if (!selection.anchor) throw new Error(`锚点 #${config.reference.channelId} ${config.reference.model} 不在活跃可计价列表。`);
      anchorCandidate = selection.anchor;
      candidates = selection.selected.slice(0, Math.max(0, Number(u.maxCandidates || 0)));
      tasks = u.tasks;
      if (!candidates.length) throw new Error('预算内没有合格候选；未发送付费请求。');
    }
    const runId = smoke ? `smoke-${stamp}` : date;
    const outRoot = path.join(config.paths.runs, 'upstream', runId);
    if (!smoke && !force) {
      const existing = readJson(path.join(outRoot, 'summary.json'), null);
      if (existing?.valid && existing.mode === 'upstream-screening') { log('今日上游筛查已完成；默认复用，不重复扣费。'); return { summary: existing, skipped: true }; }
    }
    ensureDir(outRoot);
    let checkpoint = null;
    if (!smoke) {
      const cpPath = path.join(outRoot, 'checkpoint.json');
      const old = readJson(cpPath, null);
      checkpoint = { file: cpPath, entries: force ? {} : (old?.entries || {}), updatedAt: old?.updatedAt || null };
      if (force) fs.rmSync(outRoot, { recursive: true, force: true });
      ensureDir(outRoot);
      if (!force) writeJson(cpPath, { updatedAt: checkpoint.updatedAt, entries: checkpoint.entries });
    }
    const before = ledgerStatus(config, now);
    const proxy = await startLedgerProxy({ config, creds, exchangeRate });
    log(`3/4 启动上游 lm-eval v${runtime.version}；${smoke ? '冒烟：1 条候选' : `锚点+${candidates.length} 条候选`}；全部请求先预留后发送…`);
    const startedAt = Date.now();
    let anchor = null;
    let candidateResults = [];
    try {
      if (anchorCandidate) {
        log(`  [锚点] #${anchorCandidate.channelId} ${anchorCandidate.model}`);
        anchor = await runSubject({ config, creds, candidate: anchorCandidate, isAnchor: true, tasks, proxy, exchangeRate, outRoot, log, checkpoint, cpKey: `anchor-${anchorCandidate.channelId}` });
      }
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        log(`  [${i + 1}/${candidates.length}] #${c.channelId} ${c.model}`);
        const s = await runSubject({ config, creds, candidate: c, isAnchor: false, tasks, proxy, exchangeRate, outRoot, log, checkpoint, cpKey: `candidate-${c.channelId}` });
        candidateResults.push(s);
      }
    } finally { await proxy.close(); }
    const elapsedMs = Date.now() - startedAt;
    const after = ledgerStatus(config, new Date());
    const runSpend = { calls: Math.max(0, after.calls - before.calls), actualEstimateCny: Math.max(0, after.actualEstimateCny - before.actualEstimateCny), committedDeltaCny: Math.max(0, after.committedCny - before.committedCny), requests: proxy.state.requestCount ? undefined : 0 };
    // Proxy counter resets per task; derive requests from ledger calls is exact for this run.
    runSpend.requests = runSpend.calls;
    const anchorOk = anchor ? anchor.status === 'ok' && tasks.every((t) => anchor.tasks[t.id]?.ok) : null;
    const valid = smoke ? candidateResults.every((c) => c.status === 'ok') : Boolean(anchorOk && candidateResults.length);
    const summary = {
      schema: 'a6ops.upstream.v1', generatedAt: nowIso(new Date()), date, runId, mode, valid,
      verdict: smoke ? (valid ? 'SMOKE_COMPLETED' : 'SMOKE_FAILED') : (valid ? 'UPSTREAM_SCREENING_ONLY' : 'NO_VERDICT'),
      framework: { name: u.framework, version: runtime.version, expectedVersion: u.expectedVersion, license: 'MIT', repo: FRAMEWORK_URL, gitHash: anchor?.tasks?.[tasks[0].id]?.upstreamGitHash || candidateResults[0]?.tasks?.[tasks[0].id]?.upstreamGitHash || null },
      tasks: tasks.map(({ id, label, metric, limit }) => ({ id, label, metric, limit })),
      anchor, candidates: candidateResults,
      ledger: after, runSpend, elapsedMs,
      executive: smoke
        ? (valid ? '上游 lm-eval 已通过本地账本桥向 A6 真实发出一条官方 MMLU-Pro 冒烟题并取得官方评分；仅验证链路，不构成能力结论或推荐。' : '上游冒烟未完成；未形成任何质量结论。')
        : (valid ? '已由上游 lm-eval 对锚点与预算内候选运行官方 MMLU-Pro / IFEval 小样本。这里只报告官方原始指标；未设置自制阈值、未自动推荐。' : '上游评测未完整完成；没有推荐，失败证据保留。'),
    };
    writeJson(path.join(outRoot, 'summary.json'), summary);
    writeUpstreamReports(config, summary, { promote: !smoke, suffix: smoke ? 'upstream-smoke' : 'upstream-latest' });
    writeText(path.join(outRoot, 'report.md'), buildUpstreamMarkdown(summary));
    writeText(path.join(outRoot, 'report.html'), buildUpstreamHtml(summary));
    log(`4/4 ${summary.verdict}；新增账本调用 ${runSpend.calls} 次，估算实耗 ${fmtCny(runSpend.actualEstimateCny, 6)}（非账单）`);
    return { summary, runDir: outRoot };
  });
}

/**
 * Evaluate one production route target (token × model): currently effective pool channels plus
 * the cheapest stable in-budget marketplace challengers for the SAME model. Official lm-eval
 * owns all tasks/scoring. This function only gathers evidence; routing.mjs decides and writes.
 */
export async function runRouteEvaluation({ target, force = false, log = console.log } = {}) {
  const config = loadConfig();
  const u = upstreamConfig(config);
  const runtime = inspectRuntime(config);
  if (!runtime.ok) throw new Error(runtime.error);
  const creds = loadCredentials();
  if (!creds.apiKey) throw new Error('缺少 A6API_API_KEY；未发送任何付费请求。');
  if (!Number.isInteger(target?.tokenId) || !target?.model) throw new Error('route target 需要整数 tokenId 与 model。');
  return withLock(config, async () => {
    const now = new Date();
    const date = localDate(now, config.timezone);
    const latest = path.join(config.paths.state, 'market-latest.json.gz');
    const snapshot = await fetchMarketSnapshot({ baseUrl: config.baseUrl, apiKey: creds.apiKey, snapshotPath: latest, pageSize: config.market.pageSize, log });
    if (!snapshot.completeEnough || snapshot.coverage < (config.market.coverageMin ?? 0.98)) throw new Error(`公开市场覆盖 ${(snapshot.coverage * 100).toFixed(2)}% 低于门槛；不沿用旧快照评测。`);
    const rateInfo = await fetchStatus(config.baseUrl);
    const exchangeRate = rateInfo.usdExchangeRate;
    const inventory = await fetchControlInventory({ config, creds, now });
    const pool = inventory.subscriptions.find((s) => s.tokenId === target.tokenId && s.model === target.model) || null;
    const pin = inventory.pins.find((p) => p.tokenId === target.tokenId && p.model === target.model && p.routeEffective && p.status === 'active') || null;
    const incumbentIds = pin ? [pin.channelId] : (pool?.channels || []).filter((c) => c.routeEffective).map((c) => c.channelId);
    if (!incumbentIds.length) throw new Error(`令牌 #${target.tokenId} / ${target.model} 没有可评测的现役渠道；拒绝凭猜测切流。`);
    const annotated = new Map();
    for (const raw of snapshot.rows) {
      if (raw.model !== target.model || raw.listingAvailability !== 1 || raw.supplierDisabled || raw.userDisabled) continue;
      const c = annotateCandidate(raw, { exchangeRate, profile: { outputShare: config.usageProfile.outputShare }, budget: config.budget, config });
      const old = annotated.get(c.channelId);
      if (!old || (c.forecast?.primaryPer100mCny ?? Infinity) < (old.forecast?.primaryPer100mCny ?? Infinity)) annotated.set(c.channelId, c);
    }
    const incumbents = incumbentIds.map((id) => annotated.get(id)).filter(Boolean);
    if (incumbents.length !== incumbentIds.length) throw new Error(`部分现役渠道不在活跃挂牌中（期望 ${incumbentIds.join(',')}，找到 ${incumbents.map((c) => c.channelId).join(',')}）；拒绝不完整基线。`);
    const maxCh = Math.max(0, Number(target.maxChallengers ?? u.routeMaxChallengers ?? 3));
    const challengers = [...annotated.values()].filter((c) => !incumbentIds.includes(c.channelId) && c.priceQualified && c.metadataStable)
      .sort((a, b) => a.forecast.primaryPer100mCny - b.forecast.primaryPer100mCny || a.channelId - b.channelId).slice(0, maxCh);
    if (!challengers.length) throw new Error(`模型 ${target.model} 当前没有预算内稳定挑战渠道；未发付费请求。`);
    const subjects = [...incumbents, ...challengers];
    const tasks = u.tasks;
    const runId = `route-${target.tokenId}-${target.model.replace(/[^A-Za-z0-9_.-]/g, '_')}-${date}`;
    const outRoot = path.join(config.paths.runs, 'upstream', runId);
    if (!force) {
      const existing = readJson(path.join(outRoot, 'summary.json'), null);
      if (existing?.valid && existing.mode === 'route-evaluation') { log('今日该路由对象已完成上游评测；复用证据，不重复扣费。'); return { summary: existing, skipped: true, runDir: outRoot }; }
    }
    if (force) fs.rmSync(outRoot, { recursive: true, force: true });
    ensureDir(outRoot);
    const cpPath = path.join(outRoot, 'checkpoint.json');
    const old = readJson(cpPath, null);
    const checkpoint = { file: cpPath, entries: force ? {} : (old?.entries || {}), updatedAt: old?.updatedAt || null };
    writeJson(cpPath, { updatedAt: checkpoint.updatedAt, entries: checkpoint.entries });
    const before = ledgerStatus(config, now);
    const proxy = await startLedgerProxy({ config, creds, exchangeRate });
    log(`路由评测：令牌 #${target.tokenId} / ${target.model}；现役 ${incumbentIds.map((x) => `#${x}`).join('、')}；挑战 ${challengers.map((c) => `#${c.channelId}`).join('、')}；官方任务 ${tasks.map((t) => `${t.id}×${t.limit}`).join('、')}`);
    const startedAt = Date.now();
    const candidateResults = [];
    try {
      for (let i = 0; i < subjects.length; i++) {
        const c = subjects[i];
        log(`  [${i + 1}/${subjects.length}] #${c.channelId} ${c.model}（${incumbentIds.includes(c.channelId) ? '现役' : '挑战'}；预测 ${fmtCny(c.forecast.primaryPer100mCny, 3)}/亿）`);
        candidateResults.push(await runSubject({ config, creds, candidate: c, isAnchor: false, tasks, proxy, exchangeRate, outRoot, log, checkpoint, cpKey: `route-${c.channelId}` }));
      }
    } finally { await proxy.close(); }
    const elapsedMs = Date.now() - startedAt;
    const after = ledgerStatus(config, new Date());
    const runSpend = { calls: Math.max(0, after.calls - before.calls), actualEstimateCny: Math.max(0, after.actualEstimateCny - before.actualEstimateCny), committedDeltaCny: Math.max(0, after.committedCny - before.committedCny) };
    runSpend.requests = runSpend.calls;
    const valid = candidateResults.length === subjects.length && candidateResults.every((c) => c.status === 'ok' && tasks.every((t) => c.tasks[t.id]?.ok));
    const summary = {
      schema: 'a6ops.upstream.v1', generatedAt: nowIso(new Date()), date, runId, mode: 'route-evaluation', valid,
      verdict: valid ? 'ROUTE_EVIDENCE_ONLY' : 'NO_VERDICT',
      framework: { name: u.framework, version: runtime.version, expectedVersion: u.expectedVersion, license: 'MIT', repo: FRAMEWORK_URL, gitHash: candidateResults[0]?.tasks?.[tasks[0].id]?.upstreamGitHash || null },
      tasks: tasks.map(({ id, label, metric, limit }) => ({ id, label, metric, limit })),
      target: { tokenId: target.tokenId, model: target.model, poolId: pool?.id ?? null, pinActive: Boolean(pin), incumbentChannels: incumbentIds, challengerChannels: challengers.map((c) => c.channelId), excludedInactive: (pool?.channels || []).filter((c) => !c.routeEffective).map((c) => c.channelId) },
      anchor: null, candidates: candidateResults, ledger: after, runSpend, elapsedMs,
      executive: valid ? '已完成现役与挑战渠道的官方上游小样本实测；仅形成路由决策证据，不等于完整官方成绩。' : '路由评测未完整完成；缺失或失败证据不得用于切流。',
    };
    writeJson(path.join(outRoot, 'summary.json'), summary);
    writeText(path.join(outRoot, 'report.md'), buildUpstreamMarkdown(summary));
    writeText(path.join(outRoot, 'report.html'), buildUpstreamHtml(summary));
    log(`路由评测结束：${summary.verdict}；新增调用 ${runSpend.calls} 次，估算实耗 ${fmtCny(runSpend.actualEstimateCny, 6)}（非账单）`);
    return { summary, runDir: outRoot, skipped: false };
  });
}
