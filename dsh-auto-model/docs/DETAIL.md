# dsh-auto-model — architecture and DSH adaptation notes

`dsh-auto-model` keeps DSH's native model selection on a virtual `auto` entry and substitutes a gate-qualified real model at the point the agent loop captures its per-step selection. The model label reads the selector's live state so what you see matches what DSH logs and sends.

## Behavior

- A virtual entry **自动选择** (`a6api/auto` by default) is placed first in the configured provider's catalog. Selecting it persists `model/selection auto` in the session projection; the native control stays on 自动选择.
- Before each request step, the selector reads the routing-guard report, checks the configured models and their channels against hard budget/health gates, and locks a real model and reasoning effort. DSH's `request/header`, adapter dispatch, and `assistant/message.source` record that real model. A timer tick cannot alter a selection already captured for an in-flight step.
- The built-in composer label renders `自动选择 · <real model name>` from a local read-only JSON state endpoint. Concrete models render their native name. No DOM is written and the selection controls are not replaced.
- Choosing a concrete model writes that model via native DSH selection; the plugin wrapper only substitutes when the raw recorded selection is the virtual `auto`. Choosing 自动选择 again re-enables automatic resolution.

## Selection rules

Input: `reportPath` → a JSON routing-guard report with `schema: "a6ops.budget-guard.v1"`. The plugin reads it only; it never writes gateway pools, pins, budgets, or ledgers.

1. Candidates are the configured `models` entries that are also present in the live provider catalog. A model not configured on the DSH provider side is never selected even if the report marks it eligible.
2. For each candidate model, find the pool with `tokenId === config.tokenId` (default token is not hardcoded in the published source; set it in local configuration) and `model === model.id`. Check every `surviving` channel by recomputing gates from raw measurements rather than trusting a precomputed listing:
   - predicted price `pricePer100mCny` finite, > 0, and ≤ report `capCny` (default cap 1.5 CNY / 100M tokens when omitted);
   - `successRate24hRaw` ≥ `minSuccess24hRaw` (default 9800);
   - `successRate7dRaw` ≥ `minSuccess7dRaw` (default 9700);
   - `avgTtftMs24h` finite, > 0, and ≤ `maxAvgTtftMs24h` (default 3000 ms);
   - `calls24h` ≥ `minCalls24h` (default 1000);
   - missing, NaN, or infinite measurements fail closed.
3. A model is eligible iff at least one of its channels passes every gate. A bad sibling channel does not disqualify a model that has another qualified channel.
4. Model ranking score = best qualified channel's operational score + depth bonus.
   - Operational score = normalized reliability (minimum of 24h/7d success) × weight₁ + speed score × weight₂ + cost score × weight₃. Defaults: 0.5 / 0.25 / 0.25; speed reference 1500 ms; target price 1.0 CNY per 100M tokens.
   - Depth bonus = `depthBonusPerChannel` × (qualifiedChannels − 1), default 0.5 per extra qualified channel.
   - This measures channel operating quality and redundancy, **not model intelligence**. It is not an official quality certificate.
5. Control policy (`decide()`):
   - Report unusable (stale beyond `maxReportAgeMs`, more than 5 minutes in the future, wrong schema, missing fields) → `blocked-unavailable`, no model exposed.
   - No configured eligible model → `blocked-no-eligible`, fail closed. Do not fall back to an unqualified real model or send the virtual ID upstream.
   - Current real model no longer eligible/configured → immediate `failover` to the top-ranked eligible configured model.
   - Current still eligible → hold through ordinary score drift. A challenger must beat current by ≥ `challengerMargin` on each of `challengerStreak` consecutive **periodic** evaluations. Any weaker tick resets the streak; a different challenger restarts it; a successful switch resets it. Reverse switches follow the same evidence rule.
   - By default a streak advances only while at least one live agent's recorded selection is `auto`; otherwise it pauses.
6. Timing: periodic evaluation defaults to 20 s (runtime floor 5 s). Before request pre-step, a synchronous getter checks report modification time; if the report changed, it performs a request-time evaluation that can immediately fail over an ineligible current model but **does not advance challenger streaks**. If no report refresh is needed, the request path is a pure read of the already computed state.

Configuration validation fails closed for missing reportPath/tokenId/models, placeholder reportPath from the example, duplicate/empty model IDs, invalid thresholds, or a malformed local config. See the README configuration table and `configProblems()` in `src/selector.mjs`.

## Implementation map

- `index.js` — Host plugin. Adds virtual `auto` to `llm.listModels`, supplies metadata through `llm.resolveModelInfo`, resolves `auto` controls through `llm.resolveCallConfig`, and maps auxiliary `llm.prepareCall/stream(auto)` callers to the current eligible real model. Wraps each Agent's `model.current`; observes `agent/pre-step` to log only routes actually captured; registers `GET /dsh-auto-model/state`; runs periodic evaluation; restores wrappers and clears timer/route/listeners on disposal. Logs events to `var/auto-selector.jsonl`.
- `src/selector.mjs` — pure decision core (`checkChannel`, `channelScore`, `evaluateReport`, `decide`, `publicView`, `configProblems`) plus `AutoModelPlanner` (state persistence, report reads, route logging). `mergeConfig` is pure; `loadConfig` layers ignored `config.local.json` and DSH plugin-row overrides.
- `client.js` — browser module loaded via `window.__ModuleLoader__`. Registers only `conversation.input.model.label` (risk `none`). For the virtual model it polls the same-origin state endpoint every 1 s; other models render `model.name`. On mount failure it degrades to the plain `自动选择` prefix. Locale keys are not needed; the dynamic text is data-driven.
- `bin/auto-model.mjs` — read-only status CLI (`--json` supported). Shows invalid config reasons instead of pretending to be ready.
- `test/selector.test.mjs` — synthetic fixtures and temp directories; no real account values or network calls.

## Why `agent.model.current` is wrapped

On DSH `0.3.0-rc.5`, the AgentLoop at pre-step takes `selection = this.model.current()` and strictly rejects any `agent/request` rewrite that changes provider/model/effort relative to that fixed selection. Logs/headers and dispatch all derive from it. Wrapping `model.current` on each live Agent is therefore the narrowest local interception for a provider/model alias: DSH's persisted selection stays `a6api/auto`, while the captured real selection is concrete and consistent through logging and dispatch. It is a runtime adaptation to that installed version, not a public DSH extension contract. If a future DSH refactor bypasses the instance getter, the alias may not resolve; revert to a concrete model and revalidate before using auto mode.

## State, logging, and privacy

- `var/selector-state.json`: `current`, challenger `streak`, last evaluation/report time, last 12 evaluation summaries; written atomically.
- `var/auto-selector.jsonl`: startup/restored state, periodic decision records (only when the decision signature changes), blocked requests, and `request-route` records written from observed pre-step decisions. `auxiliary-alias-locked`/blocked entries apply only to direct non-Agent callers. Session IDs in route logs identify local conversations; treat runtime logs as private.
- `GET /dsh-auto-model/state`: read-only JSON with no-store caching. Registered `auth: 'anonymous'` for the composer. Exposes only model metadata, aggregated channel scores/reasons, timestamps and recent decisions. Do not expose DSH directly to the public internet. No credentials, prompts, completions, or raw report are returned. Local config contains only a path and token ID (plus optional tuning); never store API keys there.

## Validation and known limits

- Unit suite covers the pure gates/hysteresis and stateful planner. It requires Node.js ≥ 20 built-ins only.
- Before public export, the plugin was exercised on DSH `0.3.0-rc.5` in an isolated session with real small provider requests: display state and real locked model matched DSH session headers/assistant events and provider-side official usage logs; a manual concrete choice exited auto; reselecting auto resumed. That validation used a private account and is intentionally not shipped; reproducible offline tests are shipped.
- Final rendered pixels of the label were not captured during initial validation; the live client slot registration and state endpoint text were inspected. If modifying the client, verify visually in DSH.
- Hot reload/HMR behavior depends on DSH; after changing an installed linked bundle, recomposition or a restart may be needed. State is restored from disk on restart, but the first startup evaluation still applies gates and may fail over.
- This plugin only picks a model ID. Channel selection, pin state, upstream retries and provider compatibility remain the gateway's/DSH's responsibility. Policies and defaults are examples, not a guarantee of model quality, latency, or savings.
