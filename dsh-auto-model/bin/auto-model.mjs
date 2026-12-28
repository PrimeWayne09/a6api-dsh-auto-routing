#!/usr/bin/env node
/** Read-only operator view over the auto selector state. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configProblems, displayNameOf, evaluateReport, loadConfig } from '../src/selector.mjs';

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cfg = loadConfig(projectRoot);
const problems = configProblems(cfg);
let saved = null;
try { saved = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8')); } catch {}
const out = { now: new Date().toISOString(), reportPath: cfg.reportPath, configProblems: problems, savedState: saved ? { current: saved.current, currentName: displayNameOf(cfg, saved.current), status: saved.status, lastEvalAt: saved.lastEvalAt, lastReportAt: saved.lastReportAt, streak: saved.streak, recentEvaluations: saved.recentEvaluations } : null };
if (problems.length > 0) out.liveReport = { ok: false, status: 'not-configured', reason: problems.join('; ') };
else try {
  const report = JSON.parse(fs.readFileSync(cfg.reportPath, 'utf8'));
  const live = evaluateReport(report, cfg, Date.now());
  out.liveReport = { ok: live.ok, status: live.status, reason: live.reason, generatedAt: live.generatedAt, ageMs: live.ageMs, ranking: live.ranking, candidates: (live.candidates || []).map((c) => ({ id: c.id, eligible: c.eligible, score: c.score, bestChannelId: c.bestChannelId, qualifiedChannels: c.qualifiedChannels, reasons: c.reasons })) };
} catch (error) { out.liveReport = { ok: false, reason: String(error?.message || error) }; }
if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`dsh-auto-model selector status @ ${out.now}`);
  if (problems.length > 0) console.log(`  not configured: ${problems.join('; ')}`);
  if (saved) { console.log(`  saved current: ${saved.current} (${displayNameOf(cfg, saved.current)})  status=${saved.status}`); console.log(`  lastEvalAt=${saved.lastEvalAt} lastReportAt=${saved.lastReportAt} streak=${JSON.stringify(saved.streak)}`); }
  else console.log('  no saved selector state yet (plugin has not evaluated)');
  if (out.liveReport.ok) { console.log(`  live report ${out.liveReport.generatedAt} age ${Math.round(out.liveReport.ageMs / 1000)}s ranking: ${out.liveReport.ranking.map((r) => `${r.id}=${r.score}`).join(' > ') || '(none eligible)'}`); for (const c of out.liveReport.candidates) console.log(`   - ${c.id}: ${c.eligible ? `ELIGIBLE score=${c.score} best=#${c.bestChannelId} qualified=${c.qualifiedChannels}` : `ineligible (${c.reasons.join('; ')})`}`); }
  else console.log(`  live report not usable: ${out.liveReport.status || 'error'} ${out.liveReport.reason || ''}`);
  if (saved?.recentEvaluations?.length) { console.log('  recent evaluations:'); for (const e of saved.recentEvaluations.slice(-6)) console.log(`   ${e.ts} ${e.trigger} autoActive=${e.autoActive} ${e.decision} current=${e.current} streak=${JSON.stringify(e.streak)}${e.delta !== undefined ? ` delta=${e.delta}` : ''}`); }
}
