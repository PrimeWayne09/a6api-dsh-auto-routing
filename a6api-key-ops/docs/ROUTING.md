# Routing and quality policy

This document describes the policy implemented by `a6api-key-ops` and consumed (read-only) by `dsh-auto-model`. Values below are **configurable defaults/examples**, not a guarantee of model quality, availability, or savings. Review your local config (`config/local.json`) before any `--apply` or paid run.

## 1. Budget is a hard gate

- Prices are normalized to CNY per 100M tokens using the public market snapshot and configured FX assumptions.
- The forecast is intentionally conservative: default usage profile assumes a very small output share and **zero cache hit savings**; explicit peak/stress scenarios can be configured and evaluated alongside the primary prediction.
- A channel is budget-eligible only when its predicted price is finite, positive, and ≤ `budget.maxCostPer100mCny` (example: 1.5 CNY / 100M tokens). Channels above budget are excluded regardless of speed or advertised model quality.
- `budget.targetCostPer100mCny` (example: 1.0) influences the cost score; it is not permission to exceed the hard cap. Missing prices or failed market coverage fail closed or mark the report unusable.

## 2. Channel health gates

`routingGuard.channelQuality` defaults:

| Metric | Raw field | Default floor / rule |
|---|---|---|
| 24h rolling success | `successRate24hRaw` | ≥ `9800` (98.00%), finite |
| 7d rolling success | `successRate7dRaw` | ≥ `9700` (97.00%), finite |
| 24h average time-to-first-token | `avgTtftMs24h` | finite, > 0, ≤ `3000` ms |
| 24h call volume | `calls24h` | ≥ `1000` |

Missing, zero, NaN, or infinite latency/reliability/sample values exclude the channel. Small samples and slow channels are not admitted on the hope they improve later. These are operational measurements reported by the gateway/market, **not** independently certified correctness scores.

### Operational score among eligible channels

```
reliability = min(successRate24hRaw, successRate7dRaw) / 100
speed       = 100 × min(1, speedReferenceMs / max(1, avgTtftMs24h))
cost        = 100 × min(1, targetPrice / max(epsilon, predictedPricePer100mCny))
score       = reliability × wReliability + speed × wSpeed + cost × wCost
```

Defaults: weights `0.5 / 0.25 / 0.25`, `speedReferenceMs = 1500`, `targetPrice = budget.targetCostPer100mCny`. Weights from config override defaults; normalized totals can be configured. Score is only for choosing operating channels/models; it is not an IQ score and no official certificate is implied.

## 3. Routing guard and gateway pools

- `guard` evaluates gateway pools for configured models/tokens and writes an auditable JSON/Markdown report. Default mode is preview; only explicit `guard --apply` performs pool changes allowed by config.
- `maxChannelsPerPool` (default 5) bounds pool size. Preferred ordering favours higher configured priority and different suppliers where supported, to reduce single-merchant correlation.
- `fallbackEnabled` defaults to `false`: when no healthy pool member is available, fail closed rather than silently routing to an unchecked, over-budget, or slow channel. A single fixed merchant pin is not created by default; multi-member healthy pools are used where available. Actual routing inside the pool and provider retries remain the gateway's responsibility.
- The DSH auto-model plugin never calls `guard --apply` or other mutating operations. It reads only the generated report.

## 4. Quality gate (optional, evidence-based)

- `qualityGate` pre-registers tasks, official metric names, expected full-split sample counts, thresholds, certificate TTL and supplier diversity. The sanitized example uses three official `lm-evaluation-harness` tasks at a 0.70 floor. Choose your own thresholds **before** running, then version and justify changes; do not lower a threshold retroactively to pass.
- A valid certificate requires a successful upstream run with the pinned `lm-evaluation-harness` version, expected task version and complete official split sample count, raw official metric ≥ threshold, and freshness within TTL. Raw logs/results are kept locally for audit; reports show original metric values. No synthetic re-scoring or “IQ score”.
- While fewer than `minCertifiedSuppliers` budget-qualified suppliers hold valid complete certificates, a model stays in **budget-only bootstrap**, clearly labelled as such. It is not a quality endorsement.
- Once sufficient valid certificates exist, the enforced mode becomes persistent as designed in code: only `budget-qualified ∩ valid-certified` channels remain; expired/failing certificates are removed, and with no qualifying member the pool fails closed rather than reverting to budget-only. Changing the policy is an explicit operator decision.
- Certificates cover only configured tasks (MMLU-Pro CS/Math subsets and IFEval prompt-level strict in the example). They do not establish general intelligence, coding-agent ability, tool-use reliability, or real business acceptance. Scores are bounded by upstream sampling design; never present limited samples as complete official leaderboard results.

## 5. Evidence and paid probes (optional tools)

- `bench` performs real streaming requests with explicit models/channels/samples/max tokens/concurrency and writes an append-only probe ledger. It measures observed TTFT, throughput, latency, success and concurrency for **your channels at that time**; small samples are noisy and not an SLA. Do not equate advertised panel speed with end-to-end latency.
- `quality-run`, `smoke`, and other inference commands reserve against `budget.probeDailyCapCny` before dispatch and settle from returned usage where available. Estimates are commitments/usage estimates, not necessarily provider invoices. A hard daily cap can stop work; it cannot make a paid model free. Check real billing separately.
- Never run two paid jobs against the same local state concurrently if it could break caps/locks; scheduled helpers and locks are best-effort operational safeguards, not a substitute for monitoring your account.

## 6. Configuration and safe operation

- Start from tracked `config/default.json` (reserved `.invalid` gateway, placeholder IDs). Keep personal values in an untracked copy (`config/local.json`) selected by `A6_KEY_OPS_CONFIG`; credentials belong only in environment variables or a local credentials store, never JSON config.
- Run `doctor`, read `guard` preview and confirm `pools[].to/from` and quality mode before first `--apply`. Config defaults are examples and may not match your model catalog, quotas, or risk tolerance.
- Review generated `state/`, `reports/`, `runs/` before sharing: they can contain account/channel metadata. They are gitignored and must not be committed.
- The DSH plugin's extra ranking: model score = best eligible channel score + `depthBonusPerChannel × (qualifiedChannels − 1)`. Its complete hysteresis and fail-closed rules are in [`dsh-auto-model/docs/DETAIL.md`](../../dsh-auto-model/docs/DETAIL.md).
