import path from 'node:path';
import { appendJsonl, localDate, randomId, readJsonl, round } from './util.mjs';

let pacingChain = Promise.resolve();

export function ledgerPath(config) {
  return path.join(config.paths.state, 'probe-ledger.jsonl');
}

export function committedByDate(entries) {
  const calls = new Map();
  for (const e of entries) {
    if (!e?.id) continue;
    const c = calls.get(e.id) || { reservedCny: 0, actualCny: 0, date: e.date, settled: false };
    if (e.kind === 'reserved') {
      c.reservedCny = Number(e.reservedCny || 0);
      c.date = e.date;
    }
    if (e.kind === 'settled') {
      c.actualCny = Number.isFinite(Number(e.actualCny)) ? Number(e.actualCny) : 0;
      c.settled = true;
    }
    calls.set(e.id, c);
  }
  const byDate = new Map();
  for (const c of calls.values()) {
    const cur = byDate.get(c.date) || { committedCny: 0, reservedCny: 0, actualCny: 0, calls: 0 };
    cur.reservedCny += c.reservedCny;
    cur.actualCny += c.actualCny;
    cur.committedCny += Math.max(c.reservedCny, c.actualCny || 0);
    cur.calls += 1;
    byDate.set(c.date, cur);
  }
  return { calls, byDate };
}

export function ledgerStatus(config, now = new Date()) {
  const entries = readJsonl(ledgerPath(config));
  const { calls, byDate } = committedByDate(entries);
  const date = localDate(now, config.timezone);
  const today = byDate.get(date) || { committedCny: 0, reservedCny: 0, actualCny: 0, calls: 0 };
  return {
    date,
    capCny: config.budget.probeDailyCapCny,
    committedCny: round(today.committedCny, 9),
    reservedCny: round(today.reservedCny, 9),
    actualEstimateCny: round(today.actualCny, 9),
    remainingCny: round(Math.max(0, config.budget.probeDailyCapCny - today.committedCny), 9),
    calls: today.calls,
    entries: entries.length,
  };
}

export function reserveProbe(config, { reservedCny, channelId, model, listingId, taskId, now = new Date() }) {
  const status = ledgerStatus(config, now);
  const reserve = Math.ceil(Number(reservedCny) * 1e9) / 1e9;
  if (!(reserve > 0)) throw new Error('预留金额必须为正数');
  if (status.committedCny + reserve > status.capCny + 1e-12) {
    const err = new Error(`探针日预算封顶：已承诺 ¥${status.committedCny.toFixed(6)}，本次需预留 ¥${reserve.toFixed(6)}，上限 ¥${status.capCny}`);
    err.code = 'PROBE_BUDGET_EXCEEDED';
    throw err;
  }
  const id = randomId('probe');
  appendJsonl(ledgerPath(config), {
    kind: 'reserved', id, date: status.date, ts: now.toISOString(),
    reservedCny: reserve, channelId, model, listingId: listingId ?? null, taskId: taskId || null,
  });
  return { id, reservedCny: reserve, date: status.date };
}

/**
 * The gateway treats sk-<key>-<channel> as a marketplace self-test and applies a platform-side
 * account limit (observed: 5/min with a 429 that says the request was not sent or billed).
 * Reserve a sliding-window slot from the durable ledger BEFORE each paid request. The default is
 * deliberately 4/min, leaving headroom for clock and accounting skew. This also serializes
 * concurrent candidates in this single-process runner.
 */
export function reserveProbePaced(config, { reservedCny, channelId, model, listingId, taskId, now = new Date() }) {
  const task = async () => {
    const max = Math.max(1, Math.floor(Number(config.probes.maxRequestsPerMinute || 4)));
    const windowMs = Math.max(1000, Number(config.probes.rateWindowMs || 60000));
    for (;;) {
      const current = new Date();
      const entries = readJsonl(ledgerPath(config));
      const recent = entries.filter((e) => e.kind === 'reserved' && Number.isFinite(Date.parse(e.ts)))
        .map((e) => Date.parse(e.ts)).filter((t) => t > current.getTime() - windowMs).sort((a, b) => a - b);
      if (recent.length < max) {
        const res = reserveProbe(config, { reservedCny, channelId, model, listingId, taskId, now: current });
        res.now = current;
        return res;
      }
      const waitMs = Math.max(100, recent[recent.length - max] + windowMs - current.getTime() + 80);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  };
  const p = pacingChain.then(task, task);
  pacingChain = p.catch(() => {});
  return p;
}

export function settleProbe(config, reservation, { actualCny, ok, usage, requestId, channelId, model, listingId, taskId, httpStatus, now = new Date() }) {
  const actual = Number(actualCny);
  appendJsonl(ledgerPath(config), {
    kind: 'settled', id: reservation.id, date: reservation.date, ts: now.toISOString(),
    reservedCny: reservation.reservedCny,
    actualCny: Number.isFinite(actual) ? Math.ceil(actual * 1e9) / 1e9 : null,
    chargedToCapCny: Math.max(reservation.reservedCny, Number.isFinite(actual) ? actual : 0),
    ok: Boolean(ok), httpStatus: httpStatus ?? null, usage: usage || null, requestId: requestId || null,
    channelId, model, listingId: listingId ?? null, taskId: taskId || null,
  });
}
