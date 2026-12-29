# dsh-auto-model — architecture and DSH adaptation notes

`dsh-auto-model` keeps DSH's native model selection on a virtual `auto` entry and substitutes a gate-qualified real model at the point the agent loop captures its per-step selection. The model label reads the selector's live state so what you see matches what DSH logs and sends.

## Behavior

- A virtual entry **自动选择** (`a6api/auto` by default) is placed first in the configured provider's catalog. Selecting it persists `model/selection auto` in the session projection; the native control stays on 自动选择.
- Before each request step, the selector reads the routing-guard report, checks the configured models and their channels against hard budget/health gates, and locks a real model and reasoning effort. DSH's `request/header`, adapter dispatch, and `assistant/message.source` record that real model. A timer tick cannot alter a selection already captured for an in-flight step.
- The built-in composer label renders `自动选择 · <real model name>` from a local read-only JSON state endpoint. Concrete models render their native name. No DOM is written and the selection controls are not replaced.
- Choosing a concrete model writes that model via native DSH selection; the plugin wrapper only substitutes when the raw recorded selection is the virtual `auto`. Choosing 自动选择 again re-enables automatic resolution.

## Catalog observation and recovery

The set of real models configured on the DSH provider is live runtime state, not a startup constant. On DSH `0.3.0-rc.5`, `dsh-llm-pi-ai`'s `listModels()` returns `[]` without throwing when the named credential temporarily resolves as `MISSING_CREDENTIAL`, and the file-backed credential provider finishes loading asynchronously. A profile plugin can therefore run a few seconds before credentials are ready, observe an empty array, and see the three real models a moment later. The plugin originally fetched the catalog once during `apply()` and froze that first set; one empty startup observation permanently marked every later-qualified model as “not configured in DSH”, while the UI collapsed the state into “暂无合格模型”.

The host now keeps an explicit catalog observation instead of a frozen set:

| Observation | Meaning | Selector `status` | Label suffix |
|---|---|---|---|
| `loading` | No read has completed yet | `catalog-loading` | `正在读取模型目录` |
| `ready` | Latest read returned at least one real model ID | `eligible` / `not-configured` / `no-eligible` after normal gates | model name or the corresponding report/gate reason |
| `empty` | Latest read succeeded but returned no real models | `catalog-empty` | `未发现已配置模型` |
| `error` | Latest read threw or returned a non-array | `catalog-unavailable` | `模型目录读取失败` |

- Only a fresh, non-empty `ready` snapshot can authorize routing. `loading`, `empty`, and `error` are fail-closed with `decision.type = blocked-unavailable` and distinct `status`/`reason` values. An empty or failed read clears the active ID set; a stale non-empty snapshot is never reused. A later ready snapshot that drops a model removes it from the allowed candidates on that refresh.
- Startup performs one read before the planner's first evaluation. While the observation is not `ready`, `catalogRetryIntervalMs` (default 1000 ms, host floor 10 ms) retries the original, unwrapped `llm.listModels(provider)` call. The first successful recovery evaluates immediately, restores routing to the saved still-qualified model, and does not advance challenger evidence.
- Each normal periodic evaluation also refreshes the catalog. DSH `llm/models-updated`, `llm/adapters-updated`, `credentials/reference-updated`, and `credentials/record-updated` events are treated only as early-refresh hints; pi-ai does not emit a catalog update by itself, so timers remain authoritative. Credential-store OAuth updates use the record event, API-key updates use the reference event.
- Recovery, hint, and retry evaluations pass `advanceChallenger: false`; only normal periodic ticks count toward `challengerStreak`. Identical fast-retry observations do not re-evaluate or rewrite logs/state, and transitions write `catalog-empty`, `catalog-read-failed`, or `catalog-refreshed` (including `previousStatus` and the observed real IDs).
- The original adapter metadata read (`resolveModelInfo`) is refreshed when the first non-empty catalog appears or when the previously used seed model disappears. It only feeds the virtual alias's display metadata; routing authorization always uses the latest catalog observation.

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
6. Timing: periodic catalog refresh + evaluation defaults to 20 s (runtime floor 5 s). While the catalog is not ready it is retried every `catalogRetryIntervalMs` (default 1 s), and DSH catalog/credential events can trigger an earlier refresh. Before request pre-step, a synchronous getter checks report modification time; if the report changed, it performs a request-time evaluation that can immediately fail over an ineligible current model but **does not advance challenger streaks**. If no report refresh is needed, the request path is a pure read of the already computed state. Request-time report refreshes do not themselves re-read the catalog; a model removed in the adapter between periodic refreshes is rejected by the provider exactly as it would be in native manual mode.

Configuration validation fails closed for missing reportPath/tokenId/models, placeholder reportPath from the example, duplicate/empty model IDs, invalid thresholds, or a malformed local config. See the README configuration table and `configProblems()` in `src/selector.mjs`.

## Implementation map

- `index.js` — Host plugin. Owns the live catalog observation and serialized refresh/evaluation scheduling described above. Adds virtual `auto` to the public `llm.listModels`, supplies metadata through `llm.resolveModelInfo`, resolves `auto` controls through `llm.resolveCallConfig`, and maps auxiliary `llm.prepareCall/stream(auto)` callers to the current eligible real model. Wraps each Agent's `model.current`; observes `agent/pre-step` to log only routes actually captured; registers `GET /dsh-auto-model/state`; runs periodic evaluation plus the catalog retry timer; restores every named wrapper and clears both timers, the route, and all catalog/credential/Agent listeners on disposal. Logs events to `var/auto-selector.jsonl`.
- `src/selector.mjs` — pure decision core (`checkChannel`, `channelScore`, `evaluateReport`, `decide`, `publicView`, `configProblems`) plus `AutoModelPlanner` (state persistence, report reads, route logging). `mergeConfig` is pure; `loadConfig` layers ignored `config.local.json` and DSH plugin-row overrides.
- `client.js` — browser module loaded via `window.__ModuleLoader__`. Registers only `conversation.input.model.label` (risk `none`). For the virtual model it polls the same-origin state endpoint every 1 s; other models render `model.name`. The server owns failure wording (`snapshot.text`): the client renders each distinct status and uses transport fallbacks only for a missing text or unreachable endpoint. On first paint it shows the plain `自动选择` prefix. Locale keys are not needed; the dynamic text is data-driven.
- `bin/auto-model.mjs` — read-only status CLI (`--json` supported). Shows invalid config reasons instead of pretending to be ready.
- `test/selector.test.mjs`, `test/host.test.mjs`, `test/client.test.mjs` — synthetic fixtures, temp directories, and a fake DSH context/event bus/adapter; no real account values or network calls. The host regression starts with an empty catalog while saved state points at an eligible model, asserts the truthful label and blocked dispatch, flips the fake catalog to ready and waits for automatic timer recovery, then exercises ready → error → ready via DSH-style events and verifies every wrapper reference and listener is restored on disposal.

## Why `agent.model.current` is wrapped

On DSH `0.3.0-rc.5`, the AgentLoop at pre-step takes `selection = this.model.current()` and strictly rejects any `agent/request` rewrite that changes provider/model/effort relative to that fixed selection. Logs/headers and dispatch all derive from it. Wrapping `model.current` on each live Agent is therefore the narrowest local interception for a provider/model alias: DSH's persisted selection stays `a6api/auto`, while the captured real selection is concrete and consistent through logging and dispatch. It is a runtime adaptation to that installed version, not a public DSH extension contract. If a future DSH refactor bypasses the instance getter, the alias may not resolve; revert to a concrete model and revalidate before using auto mode.

## State, logging, and privacy

- `var/selector-state.json`: `current`, challenger `streak`, last evaluation/report time, last 12 evaluation summaries; written atomically.
- `var/auto-selector.jsonl`: startup/restored state, periodic decision records (only when the decision signature changes), catalog state transitions (`catalog-refreshed`, `catalog-empty`, `catalog-read-failed`), blocked requests (with `reason`, `detail`, and display `text`), and `request-route` records written from observed pre-step decisions. `auxiliary-alias-locked`/blocked entries apply only to direct non-Agent callers. Session IDs in route logs identify local conversations; treat runtime logs as private.
- `GET /dsh-auto-model/state`: read-only JSON with no-store caching. Registered `auth: 'anonymous'` for the composer. Exposes only model metadata, aggregated channel scores/reasons, timestamps, the current failure `reason`, `catalog` diagnostics (status, configured real model IDs, attempt count, observation timestamps), and recent decisions. Do not expose DSH directly to the public internet. No credentials, prompts, completions, or raw report are returned. Local config contains only a path and token ID (plus optional tuning); never store API keys there.

## Validation and known limits

- Unit suite covers the pure gates/hysteresis, stateful planner, client label mapping, and host scheduling/lifecycle through a fake DSH context. It requires Node.js ≥ 20 built-ins only and exercises the actual `apply()` with an adapter that returns `[]` before becoming ready. Live credential timing is simulated offline; after deploying to a real profile, confirm `GET /dsh-auto-model/state` shows `catalog.status: "ready"` and the expected model.
- Before public export, the plugin was exercised on DSH `0.3.0-rc.5` in an isolated session with real small provider requests: display state and real locked model matched DSH session headers/assistant events and provider-side official usage logs; a manual concrete choice exited auto; reselecting auto resumed. That validation used a private account and is intentionally not shipped; reproducible offline tests are shipped.
- Final rendered pixels of the label were not captured during initial validation; the live client slot registration and state endpoint text were inspected. If modifying the client, verify visually in DSH.
- Hot reload/HMR behavior depends on DSH; after changing an installed linked bundle, recomposition or a restart may be needed. State is restored from disk on restart, but the first startup evaluation still applies gates and may fail over.
- This plugin only picks a model ID. Channel selection, pin state, upstream retries and provider compatibility remain the gateway's/DSH's responsibility. Policies and defaults are examples, not a guarantee of model quality, latency, or savings.
