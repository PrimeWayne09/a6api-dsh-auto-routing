import path from 'node:path';
import { ensureDir, nowIso, readJson, writeJson } from './util.mjs';

export const QUALITY_REGISTRY_SCHEMA = 'a6ops.quality-registry.v1';

/** Registry of official-benchmark evidence. Only the certifier writes evidence; only the router writes A6 routes. */
export function qualityRegistryPath(config) {
  return path.join(config.paths.state, 'quality-registry.json');
}

export function loadQualityRegistry(config) {
  const stored = readJson(qualityRegistryPath(config), null);
  if (stored?.schema === QUALITY_REGISTRY_SCHEMA && stored.records && Array.isArray(stored.enforcedModels)) return stored;
  return {
    schema: QUALITY_REGISTRY_SCHEMA,
    createdAt: nowIso(),
    updatedAt: null,
    enforcedModels: [],
    records: {},
  };
}

export function saveQualityRegistry(config, registry) {
  ensureDir(path.dirname(qualityRegistryPath(config)));
  registry.updatedAt = nowIso();
  writeJson(qualityRegistryPath(config), registry);
}

export function qualityKey(channelId, model) {
  return `${channelId}|${model}`;
}

export function qualitySuite(config) {
  const gate = config.qualityGate;
  if (!gate || !Array.isArray(gate.tasks) || !gate.tasks.length) throw new Error('qualityGate.tasks 未配置');
  const ids = new Set();
  for (const task of gate.tasks) {
    if (!task.id || !task.metric || !Number.isInteger(task.expectedSamples) || task.expectedSamples < 1) {
      throw new Error(`qualityGate 任务配置不完整：${task.id || '(missing id)'}`);
    }
    if (ids.has(task.id)) throw new Error(`qualityGate 任务重复：${task.id}`);
    ids.add(task.id);
  }
  return gate;
}

/** A configured official minimum must be a finite probability in [0, 1], never a self-invented default. */
export function thresholdFor(taskId, config) {
  const raw = config.qualityGate?.thresholds?.[taskId];
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
}

/**
 * Validate one stored official result. A small --limit run, failed run, wrong evaluator version,
 * or incomplete official split is never certificate evidence.
 */
export function validateTaskEvidence(record, task, config) {
  const reasons = [];
  const ev = record?.evidence?.[task.id];
  const expectedVersion = config.upstreamBenchmark?.expectedVersion;
  if (!ev) return { ok: false, reasons: ['missing_evidence'], evidence: null };
  if (ev.ok !== true) reasons.push('official_run_failed');
  if (ev.taskId !== task.id) reasons.push('task_mismatch');
  if (ev.metric !== task.metric) reasons.push('metric_mismatch');
  if (ev.fullSplit !== true) reasons.push('not_full_official_split');
  if (ev.n !== task.expectedSamples) reasons.push(`sample_count:${ev.n ?? 'unknown'}!=${task.expectedSamples}`);
  if (ev.officialTestSize !== task.expectedSamples) reasons.push(`official_test_size:${ev.officialTestSize ?? 'unknown'}!=${task.expectedSamples}`);
  if (ev.upstreamVersion !== expectedVersion) reasons.push(`upstream_version:${ev.upstreamVersion || 'unknown'}!=${expectedVersion}`);
  if (task.taskVersion != null && ev.taskVersion !== task.taskVersion) reasons.push(`task_version:${ev.taskVersion ?? 'unknown'}!=${task.taskVersion}`);
  if (!Number.isFinite(ev.value) || ev.value < 0 || ev.value > 1) reasons.push('value_not_a_probability');
  if (!Number.isFinite(Date.parse(ev.evaluatedAt || ''))) reasons.push('evaluated_at_missing');
  const threshold = thresholdFor(task.id, config);
  if (threshold === null) reasons.push('quality_threshold_not_approved');
  else if (Number.isFinite(ev.value) && ev.value < threshold) reasons.push(`below_threshold:${ev.value}<${threshold}`);
  return { ok: reasons.length === 0, reasons, evidence: ev, threshold };
}

export function certificationStatus(record, config, now = new Date()) {
  const gate = qualitySuite(config);
  const tasks = gate.tasks.map((task) => ({ taskId: task.id, ...validateTaskEvidence(record, task, config) }));
  const reasons = [];
  let effective = tasks.every((t) => t.ok);
  if (!effective) reasons.push(...tasks.flatMap((t) => t.reasons.map((r) => `${t.taskId}:${r}`)));
  const ttlHours = Number(gate.certificateTtlHours);
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    effective = false;
    reasons.push('certificate_ttl_not_configured');
  }
  const timestamps = tasks.map((t) => Date.parse(t.evidence?.evaluatedAt || '')).filter(Number.isFinite);
  // Validity is anchored to the oldest task's run time, never to when the report was rendered.
  const oldestMs = timestamps.length ? Math.min(...timestamps) : null;
  const expiresMs = oldestMs !== null && Number.isFinite(ttlHours) && ttlHours > 0 ? oldestMs + ttlHours * 3600 * 1000 : null;
  const expired = expiresMs !== null && now.getTime() > expiresMs;
  if (expired && effective) {
    effective = false;
    reasons.push('certificate_expired');
  }
  return {
    eligible: effective,
    status: effective ? 'CERTIFIED' : (expired ? 'EXPIRED' : (reasons.some((r) => r.endsWith(':quality_threshold_not_approved')) ? 'THRESHOLD_NOT_APPROVED' : 'NOT_CERTIFIED')),
    reasons: [...new Set(reasons)],
    tasks: tasks.map(({ taskId, ok, reasons: taskReasons, threshold, evidence }) => ({
      taskId, ok, threshold, value: evidence?.value ?? null, n: evidence?.n ?? null,
      expectedSamples: gate.tasks.find((t) => t.id === taskId)?.expectedSamples ?? null,
      metric: evidence?.metric ?? null, evaluatedAt: evidence?.evaluatedAt ?? null, reasons: taskReasons,
    })),
    issuedAt: timestamps.length ? new Date(oldestMs).toISOString() : null,
    expiresAt: expiresMs !== null ? new Date(expiresMs).toISOString() : null,
  };
}

export function recordQualityEvidence(registry, { channelId, model, taskId, evidence, now = new Date() }) {
  const key = qualityKey(channelId, model);
  const record = registry.records[key] || { channelId, model, evidence: {}, updatedAt: null };
  record.evidence[taskId] = { ...evidence, evaluatedAt: nowIso(now) };
  record.updatedAt = nowIso(now);
  registry.records[key] = record;
  return record;
}

/**
 * A model enters enforced mode only after at least N distinct suppliers have complete, approved,
 * unexpired certificates inside today's budget-qualified set. Activation is persistent: losing
 * certificates later makes the pool fail closed, never falls back to budget-only promotion.
 */
export function planQualityGate({ model, budgetDesired, registry, config, now = new Date() }) {
  const minSuppliers = Math.max(1, Number(config.qualityGate?.minCertifiedSuppliers ?? 2));
  const statuses = budgetDesired.map((d) => {
    const record = registry.records[qualityKey(d.channelId, model)];
    return { channelId: d.channelId, supplierId: d.supplierId, ...certificationStatus(record, config, now) };
  });
  const certified = statuses.filter((s) => s.eligible);
  const certifiedIds = new Set(certified.map((s) => s.channelId));
  const suppliers = new Set(certified.map((s) => s.supplierId)).size;
  const alreadyEnforced = (registry.enforcedModels || []).includes(model);
  const readyToEnforce = suppliers >= minSuppliers;
  const enforced = alreadyEnforced || readyToEnforce;
  const desired = enforced ? budgetDesired.filter((d) => certifiedIds.has(d.channelId)) : budgetDesired;
  return {
    model, enforced, alreadyEnforced, readyToEnforce, newlyActivated: !alreadyEnforced && readyToEnforce,
    minCertifiedSuppliers: minSuppliers, certifiedSuppliers: suppliers,
    mode: enforced ? 'ENFORCED_OFFICIAL_CERTIFICATE' : 'BOOTSTRAP_BUDGET_ONLY',
    budgetDesired, desired, statuses,
  };
}
