#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { loadCredentials, maskKey } from '../src/credentials.mjs';
import { ledgerStatus } from '../src/ledger.mjs';
import { fmtCny, readJson, safeErrorMessage } from '../src/util.mjs';
import { inspectRuntime, runRouteEvaluation, runUpstreamBenchmark, writeUpstreamStatus } from '../src/upstream.mjs';
import { fetchControlInventory, refreshControlInventory } from '../src/control.mjs';
import { applyRouteDecision, decideRouteSwitch, loadRouteHistories, writeRoutingReport } from '../src/routing.mjs';
import { runBudgetGuard } from '../src/budget-guard.mjs';
import { runQualityCertification } from '../src/certifier.mjs';
import { runChannelBench } from '../src/channel-bench.mjs';
import { localDate } from '../src/util.mjs';

function help() {
  console.log(`A6API Key Ops — 上游开源基准版

只使用 EleutherAI lm-evaluation-harness（MIT）及其官方 MMLU-Pro / IFEval 任务。
本项目不提供自编题集、不自写 grader、不输出自制“IQ 分”。

用法：
  node bin/a6ops.mjs doctor          只读检查：上游框架版本、题集计划、凭据存在性、今日探针账本
  node bin/a6ops.mjs refresh         旧版小样本筛查（人工使用；正式质量认证请用 quality-run）
  node bin/a6ops.mjs refresh --force 忽略今日完成记录重跑（会再次消耗探针额度；已完成单题 checkpoint 仍默认复用）
  node bin/a6ops.mjs smoke           付费冒烟：只对一条候选跑 1 道官方 MMLU-Pro 题，仅验证链路，不形成推荐
  node bin/a6ops.mjs status          写入“上游已接入、尚未实测”的只读状态报告，不发请求
  node bin/a6ops.mjs control         只读盘点账户全部转发令牌、路由池与固定渠道；不读取密钥、不写路由
  node bin/a6ops.mjs guard [--apply] 唯一自动路由执行器：预算硬闸 + 已启用的官方质量认证硬闸；默认预览，--apply 才写入
  node bin/a6ops.mjs quality-plan    免费预览每日¥1官方完整题集认证队列、认证状态和已启用质量闸的模型
  node bin/a6ops.mjs quality-run     自动花当日测评预算：完整官方 MMLU-Pro CS/Math、IFEval；只写认证证据和报告，不改路由
  node bin/a6ops.mjs route-run       旧版单对象小样本质量报告（apply=false，只报告）
  node bin/a6ops.mjs route [--apply] 只读裁决（--apply 才执行写入）；默认不切流
  node bin/a6ops.mjs show [--json]   查看最新上游评测报告
  node bin/a6ops.mjs ledger          查看今日探针承诺与估算实耗
  node bin/a6ops.mjs bench           自测渠道真实流式速度（TTFT、生成tok/s、端到端tok/s、并发）；写今日探针账本，默认只测当前健康池
    --models a,b --channels 1001,1002 --samples 1 --max-tokens 512 --concurrency 1 --include-unhealthy

上游题目、few-shot、生成参数、答案提取与评分都由 lm-eval 决定；本地仅做渠道转发与预算账本。
`);
}

async function doctor() {
  const config = loadConfig();
  const creds = loadCredentials();
  const runtime = inspectRuntime(config);
  const u = config.upstreamBenchmark;
  const led = ledgerStatus(config);
  console.log('A6API Key Ops · 上游开源基准 · 只读诊断');
  console.log(`项目：${config.paths.root}`);
  console.log(`站点：${config.baseUrl}`);
  console.log(`凭据源：${creds.source || '(未找到)'}；API Key：${creds.apiKey ? `present (${maskKey(creds.apiKey)})` : 'MISSING'}`);
  console.log(`上游框架：${u.framework}，要求 v${u.expectedVersion}（MIT）；运行时：${runtime.ok ? `✓ v${runtime.version}` : `✗ ${runtime.error}`}`);
  console.log('上游任务（官方题面与评分；本项目不自编题）：');
  for (const t of u.tasks) console.log(`  - ${t.id}｜${t.label}｜指标 ${t.metric}｜每日抽样上限 ${t.limit}`);
  console.log(`预算：目标 ≤${fmtCny(config.budget.targetCostPer100mCny, 2)}/亿，硬上限 ≤${fmtCny(config.budget.maxCostPer100mCny, 2)}/亿；探针独立硬闸 ${fmtCny(config.budget.probeDailyCapCny, 2)}/天`);
  const qg = config.qualityGate || {};
  console.log(`质量闸：证书有效期 ${qg.certificateTtlHours ?? '—'}h；至少 ${qg.minCertifiedSuppliers ?? '—'} 家不同供应商；门槛已批准：${(qg.tasks || []).every((t) => typeof qg.thresholds?.[t.id] === 'number') ? '是' : '否（未批准前不会自动强制质量闸）'}`);
  console.log(`今日探针账本：已承诺 ${fmtCny(led.committedCny, 6)} / ${fmtCny(led.capCny, 2)}，剩余约 ${fmtCny(led.remainingCny, 6)}，调用 ${led.calls} 次（${led.date}；估算非账单）`);
  if (creds.accessToken && /^\d+$/.test(String(creds.userId || ''))) {
    try {
      const inv = await fetchControlInventory({ config, creds });
      console.log(`系统访问令牌：✓ 只读验证通过；账户 ${inv.account.displayName || inv.account.id}；有效转发令牌 ${inv.summary.activeTokens}；路由池 ${inv.summary.subscriptions}（空池 ${inv.summary.emptyPools}）；固定渠道 ${inv.summary.pins}。`);
    } catch (err) {
      console.log(`系统访问令牌：✗ ${safeErrorMessage(err)}`);
      return 2;
    }
  } else {
    console.log('系统访问令牌：未配置（只读诊断仍可运行；自动路由管理不可用）');
  }
  if (!runtime.ok || !creds.apiKey) return 2;
  console.log('诊断结果：上游运行时就绪，APIKey 只读检查通过（未发送付费请求）。');
  return 0;
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  let code = 0;
  try {
    if (['help', '--help', '-h'].includes(cmd)) help();
    else if (cmd === 'doctor') code = await doctor();
    else if (cmd === 'refresh' || cmd === 'daily' || cmd === 'run' || cmd === 'benchmark') {
      const { summary, runDir, skipped } = await runUpstreamBenchmark({ force: rest.includes('--force'), log: console.log });
      console.log(`\n结论：${summary.verdict}${skipped ? '（复用今日已完成结果）' : ''}`);
      console.log(`运行证据：${path.join(runDir, 'summary.json')}`);
      console.log(`最新报告：${path.join(loadConfig().paths.reports, 'latest.html')}`);
      code = summary.valid ? 0 : 2;
    } else if (cmd === 'smoke') {
      const { summary, runDir } = await runUpstreamBenchmark({ smoke: true, log: console.log });
      console.log(`\n冒烟：${summary.verdict}`);
      console.log(`证据：${path.join(runDir, 'summary.json')}`);
      console.log(`报告：${path.join(loadConfig().paths.reports, 'upstream-smoke.html')}（不覆盖最新正式报告）`);
      code = summary.valid ? 0 : 2;
    } else if (cmd === 'status') {
      const config = loadConfig();
      const latest = readJson(path.join(config.paths.reports, 'latest.json'), null);
      if (latest?.schema === 'a6ops.upstream.v1' && latest.mode === 'upstream-screening' && latest.valid) {
        console.log('最新报告已是有效上游筛查结果，不覆盖。');
      } else {
        writeUpstreamStatus(config);
        console.log(`已写入上游接入状态报告：${path.join(config.paths.reports, 'latest.html')}`);
      }
    } else if (cmd === 'control') {
      const config = loadConfig();
      const inv = await refreshControlInventory({ config, ledger: ledgerStatus(config) });
      console.log(`只读盘点完成：有效转发令牌 ${inv.summary.activeTokens}/${inv.summary.tokens}；路由池 ${inv.summary.subscriptions}（空池 ${inv.summary.emptyPools}）；固定渠道 ${inv.summary.pins}；覆盖模型 ${inv.summary.models.length} 个。`);
      console.log(`报告：${path.join(config.paths.reports, 'control-inventory.md')}`);
      console.log('未读取任何令牌密钥，未修改生产路由。');
    } else if (cmd === 'guard' || cmd === 'budget-guard') {
      const config = loadConfig();
      if (config.routingGuard?.enabled === false) throw new Error('routingGuard 未启用。');
      const apply = rest.includes('--apply');
      const report = await runBudgetGuard({ config, apply, log: console.log });
      console.log(`预算+质量守卫（${apply ? 'APPLY' : 'DRY_RUN'}）：池 ${report.summary.total}；符合 ${report.summary.unchanged}；已更新 ${report.summary.changed}；无预算候选 ${report.summary.noBudget}；无认证候选 ${report.summary.noCertified}；失败 ${report.summary.failed}。`);
      console.log(`质量闸已强制模型：${report.quality.enforcedModels.length ? report.quality.enforcedModels.join('、') : '无'}；仅预算临时模型：${report.quality.bootstrapModels.join('、') || '无'}。`);
      console.log(`报告：${path.join(config.paths.reports, 'routing-guard-latest.md')}`);
      if (report.problems?.length) { console.log('待处理：'); for (const p of report.problems) console.log(`  - ${p}`); }
      code = report.summary.failed ? 2 : 0;
    } else if (cmd === 'quality-plan' || cmd === 'quality-run') {
      const planOnly = cmd === 'quality-plan';
      const config = loadConfig();
      if (JSON.stringify(config.qualityGate?.thresholds || {}).includes('null')) console.log('提示：质量地板仍有未批准的 null；本轮只积累官方证据，不会使渠道获得质量认证资格。');
      const report = await runQualityCertification({ config, maxJobs: planOnly ? 0 : null, log: console.log });
      console.log(`\n${planOnly ? '只读队列' : '认证运行'}：待处理 ${report.summary.queuedJobs} 项；实际执行 ${report.summary.executedJobs}；完成完整证据 ${report.summary.completedJobs}；失败/不完整 ${report.summary.failedJobs}。`);
      console.log(`今日测评账本：承诺 ${fmtCny(report.ledger.committedCny, 6)} / ${fmtCny(report.ledger.capCny, 2)}，估算实耗 ${fmtCny(report.ledger.actualEstimateCny, 6)}（估算非账单）。`);
      console.log(`认证报告：${path.join(config.paths.reports, 'quality-latest.md')}`);
      code = report.summary.failedJobs && !report.summary.completedJobs ? 2 : 0;
    } else if (cmd === 'route-run') {
      const config = loadConfig();
      const auto = config.routeAutomation || {};
      if (!auto.enabled || !auto.targets?.length) throw new Error('routeAutomation 未启用或没有 targets。');
      const creds = loadCredentials();
      let switched = 0;
      for (const target of auto.targets) {
        const { summary } = await runRouteEvaluation({ target: { ...target, maxChallengers: target.maxChallengers ?? auto.maxChallengers }, force: rest.includes('--force'), log: console.log });
        const inv = await fetchControlInventory({ config, creds });
        const histories = loadRouteHistories(config, target);
        const decision = decideRouteSwitch({ target, histories, today: localDate(new Date(), config.timezone) });
        let action = { status: 'DRY_RUN', message: '未启用自动写入。' };
        if (decision.action === 'SWITCH' && auto.apply === true) action = await applyRouteDecision({ config, creds, target, decision });
        if (action.status === 'APPLIED') switched++;
        writeRoutingReport(config, { generatedAt: new Date().toISOString(), target, inventory: { account: inv.account }, evidence: histories.map((h) => ({ date: h.date, runId: h.runId, valid: h.valid, verdict: h.verdict, target: h.target, tasks: h.tasks })), decision, action });
        console.log(`\n路由裁决 #${target.tokenId} ${target.model}：${decision.action} / ${decision.reason}；执行 ${action.status}${decision.selected ? `；候选 #${decision.selected.channelId}` : ''}`);
      }
      console.log(`路由自动任务完成：本次实际切换 ${switched} 条；报告 ${path.join(config.paths.reports, 'routing-latest.md')}`);
      code = 0;
    } else if (cmd === 'route') {
      const config = loadConfig();
      const creds = loadCredentials();
      const inv = await fetchControlInventory({ config, creds });
      const today = localDate(new Date(), config.timezone);
      const targets = config.routeAutomation?.targets || [];
      if (!targets.length) throw new Error('routeAutomation.targets 为空。');
      let last;
      for (const target of targets) {
        const histories = loadRouteHistories(config, target);
        const decision = decideRouteSwitch({ target, histories, today });
        const action = rest.includes('--apply') ? await applyRouteDecision({ config, creds, target, decision }) : { status: 'DRY_RUN', message: '未传 --apply，仅裁决。' };
        last = { generatedAt: new Date().toISOString(), target, inventory: { account: inv.account }, evidence: histories.map((h) => ({ date: h.date, runId: h.runId, valid: h.valid, verdict: h.verdict, target: h.target, tasks: h.tasks })), decision, action };
        writeRoutingReport(config, last);
        console.log(`#${target.tokenId} ${target.model}：${decision.action} / ${decision.reason}；执行 ${action.status}${decision.selected ? `；候选 #${decision.selected.channelId}` : ''}`);
      }
      console.log(`路由审计：${path.join(config.paths.reports, 'routing-latest.md')}`);
    } else if (cmd === 'show') {
      const config = loadConfig();
      if (rest.includes('--json')) console.log(JSON.stringify(readJson(path.join(config.paths.reports, 'latest.json')), null, 2));
      else {
        const f = path.join(config.paths.reports, 'latest.md');
        if (!fs.existsSync(f)) { console.error('还没有报告；先运行 node bin/a6ops.mjs status。'); code = 1; }
        else console.log(fs.readFileSync(f, 'utf8'));
      }
    } else if (cmd === 'bench' || cmd === 'speed-test') {
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log('用法：node bin/a6ops.mjs bench [--models m1,m2] [--channels 1001,1002] [--samples 2] [--max-tokens 512] [--concurrency 1..4] [--include-unhealthy]\n会真实发送小额付费请求并写入今日探针账本；不加任何参数会使用默认候选实际自测，不是预览。');
        return 0;
      }
      const config = loadConfig();
      const creds = loadCredentials();
      if (!creds.apiKey) throw new Error('缺少 A6API_API_KEY，无法自测。');
      const opt = (name, fallback) => {
        const i = rest.indexOf(`--${name}`);
        return i >= 0 && rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : fallback;
      };
      const models = String(opt('models', 'deepseek-v4.1-flash-1017,deepseek-v4.1-flash')).split(',').map((x) => x.trim()).filter(Boolean);
      const channels = String(opt('channels', '')).split(',').map((x) => Number(x.trim())).filter((x) => Number.isSafeInteger(x) && x > 0);
      const samples = Math.max(1, Math.min(10, Math.floor(Number(opt('samples', '1')))));
      const maxTokens = Math.max(64, Math.min(4096, Math.floor(Number(opt('max-tokens', '512')))));
      const concurrency = Math.max(1, Math.min(4, Math.floor(Number(opt('concurrency', '1')))));
      const report = await runChannelBench({
        config, creds, models, channelIds: channels, samples, maxTokens, concurrency,
        includeUnhealthy: rest.includes('--include-unhealthy'), log: console.log,
      });
      console.log(`\n自测完成：${report.summary.length} 组结果；承诺 ¥${report.ledger.after.committedCny.toFixed(6)} / ¥${report.ledger.after.capCny.toFixed(2)}，估算实耗 ¥${report.ledger.after.actualEstimateCny.toFixed(6)}（估算非账单）。`);
      console.log(`报告：${path.join(config.paths.reports, 'channel-bench-latest.md')}`);
      code = report.summary.some((x) => x.succeeded > 0) ? 0 : 2;
    } else if (cmd === 'ledger') console.log(JSON.stringify(ledgerStatus(loadConfig()), null, 2));
    else { console.error(`未知命令：${cmd}`); help(); code = 1; }
  } catch (err) {
    console.error(`失败：${safeErrorMessage(err)}`);
    if (process.env.A6_KEY_OPS_DEBUG === '1') console.error(err?.stack || '');
    code = 1;
  }
  process.exitCode = code;
}

await main();
