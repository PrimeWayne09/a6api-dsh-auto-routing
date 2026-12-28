import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import {
  certificationStatus, planQualityGate, qualityKey, qualitySuite, recordQualityEvidence,
} from '../src/quality-gate.mjs';

const base = loadConfig();
const approved = {
  ...base,
  qualityGate: {
    ...base.qualityGate,
    thresholds: { mmlu_pro_computer_science: 0.7, mmlu_pro_math: 0.6, ifeval: 0.8 },
  },
};
const now = new Date('2026-12-28T02:30:00Z');

function evidenceFor(task, value, extra = {}) {
  return {
    ok: true, taskId: task.id, metric: task.metric, value, stderr: 0.01,
    n: task.expectedSamples, officialTestSize: task.expectedSamples, fullSplit: true,
    upstreamVersion: approved.upstreamBenchmark.expectedVersion, taskVersion: task.taskVersion,
    upstreamGitHash: null, output: 'runs/quality/mock/results.json', ...extra,
  };
}

function fullRecord(values = { mmlu_pro_computer_science: 0.8, mmlu_pro_math: 0.7, ifeval: 0.9 }, config = approved) {
  const registry = { schema: 'a6ops.quality-registry.v1', records: {}, enforcedModels: [] };
  for (const task of qualitySuite(config).tasks) {
    recordQualityEvidence(registry, {
      channelId: 11, model: 'm', taskId: task.id,
      evidence: evidenceFor(task, values[task.id], { upstreamVersion: config.upstreamBenchmark.expectedVersion }),
      now,
    });
  }
  return registry.records[qualityKey(11, 'm')];
}

test('quality gate: official thresholds must be explicitly approved; null never creates certification', () => {
  const record = fullRecord();
  const config = { ...approved, qualityGate: { ...approved.qualityGate, thresholds: { mmlu_pro_computer_science: null, mmlu_pro_math: null, ifeval: null } } };
  const s = certificationStatus(record, config, now);
  assert.equal(s.eligible, false);
  assert.equal(s.status, 'THRESHOLD_NOT_APPROVED');
  assert.ok(s.reasons.includes('mmlu_pro_computer_science:quality_threshold_not_approved'));
  assert.equal(s.tasks.every((t) => t.value > 0), true);
});

test('quality gate: only complete official splits at pinned versions and above every floor qualify', () => {
  const record = fullRecord();
  let s = certificationStatus(record, approved, now);
  assert.equal(s.eligible, true); assert.equal(s.status, 'CERTIFIED');
  assert.equal(s.tasks.length, 3);
  // Eight-question smoke result is structurally incomplete even with very high score.
  const sampled = structuredClone(record);
  sampled.evidence.ifeval.n = 8; sampled.evidence.ifeval.fullSplit = false;
  s = certificationStatus(sampled, approved, now);
  assert.equal(s.eligible, false);
  assert.ok(s.reasons.some((x) => x.includes('ifeval:not_full_official_split')));
  assert.ok(s.reasons.some((x) => x.includes('ifeval:sample_count:8!=541')));
  // Missing a task is never certified.
  const missing = structuredClone(record); delete missing.evidence.mmlu_pro_math;
  assert.equal(certificationStatus(missing, approved, now).eligible, false);
  // Wrong harness version or below an approved floor fails.
  const oldVersion = structuredClone(record); oldVersion.evidence.ifeval.upstreamVersion = '0.4.12';
  assert.match(certificationStatus(oldVersion, approved, now).reasons.join(','), /ifeval:upstream_version/);
  const weak = fullRecord({ mmlu_pro_computer_science: 0.8, mmlu_pro_math: 0.59, ifeval: 0.9 });
  s = certificationStatus(weak, approved, now);
  assert.equal(s.eligible, false);
  assert.ok(s.reasons.includes('mmlu_pro_math:below_threshold:0.59<0.6'));
  // Evidence expiry is anchored to oldest task timestamp.
  s = certificationStatus(record, approved, now);
  assert.equal(s.status, 'CERTIFIED');
  const expiresAt = Date.parse(s.expiresAt);
  assert.equal(expiresAt - now.getTime(), approved.qualityGate.certificateTtlHours * 3600 * 1000);
  s = certificationStatus(record, approved, new Date(expiresAt + 1));
  assert.equal(s.eligible, false); assert.equal(s.status, 'EXPIRED');
});

test('quality gate: activation needs two certified budget-qualified suppliers and never falls back after certificates expire', () => {
  const registry = { records: {}, enforcedModels: [] };
  for (const [channelId, supplierId] of [[11, 1], [12, 2]]) {
    for (const task of qualitySuite(approved).tasks) {
      recordQualityEvidence(registry, { channelId, model: 'm', taskId: task.id, evidence: evidenceFor(task, 0.9), now });
    }
  }
  const budgetDesired = [
    { channelId: 11, supplierId: 1, priority: 100 },
    { channelId: 12, supplierId: 2, priority: 90 },
    { channelId: 13, supplierId: 3, priority: 80 },
  ];
  let p = planQualityGate({ model: 'm', budgetDesired, registry, config: approved, now });
  assert.equal(p.enforced, true); assert.equal(p.alreadyEnforced, false);
  assert.equal(p.newlyActivated, true); assert.equal(p.readyToEnforce, true);
  assert.equal(p.mode, 'ENFORCED_OFFICIAL_CERTIFICATE');
  assert.deepEqual(p.desired.map((x) => x.channelId), [11, 12]);
  registry.enforcedModels.push('m');
  p = planQualityGate({ model: 'm', budgetDesired, registry, config: approved, now });
  assert.equal(p.enforced, true); assert.equal(p.alreadyEnforced, true);
  assert.deepEqual(p.desired.map((x) => x.channelId), [11, 12]);
  // Later both certificates expire: fail closed by returning an empty desired set.
  p = planQualityGate({ model: 'm', budgetDesired, registry, config: approved, now: new Date(now.getTime() + approved.qualityGate.certificateTtlHours * 3600 * 1000 + 60000) });
  assert.equal(p.enforced, true); assert.deepEqual(p.desired, []);
});

test('quality gate: production floor policy is precommitted at 70% for all three official metrics', () => {
  const gate = qualitySuite(loadConfig());
  assert.deepEqual(gate.thresholds, { mmlu_pro_computer_science: 0.7, mmlu_pro_math: 0.7, ifeval: 0.7 });
  assert.ok(gate.certificateTtlHours > 24, 'TTL must leave room for sequential full-split collection');
  assert.ok(gate.refreshBeforeHours < gate.certificateTtlHours);
  assert.ok(gate.maxJobsPerRun > 0 && Number.isInteger(gate.maxJobsPerRun));
  assert.ok(loadConfig().upstreamBenchmark.numConcurrent >= 1);
});

test('quality gate: one certified supplier is insufficient for strict activation in bootstrap', () => {
  const registry = { records: {}, enforcedModels: [] };
  for (const task of qualitySuite(approved).tasks) {
    recordQualityEvidence(registry, { channelId: 11, model: 'm', taskId: task.id, evidence: evidenceFor(task, 0.9), now });
  }
  const budgetDesired = [{ channelId: 11, supplierId: 1 }, { channelId: 12, supplierId: 2 }];
  const p = planQualityGate({ model: 'm', budgetDesired, registry, config: approved, now });
  assert.equal(p.certifiedSuppliers, 1); assert.equal(p.enforced, false); assert.equal(p.mode, 'BOOTSTRAP_BUDGET_ONLY');
  assert.deepEqual(p.desired.map((x) => x.channelId), [11, 12]);
});
