# dsh-auto-model

A local [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) plugin that keeps the native model dropdown on **自动选择** (Auto select), resolves a real configured model that passes your routing guard's budget and health gates, and shows it in the label:

`自动选择 · DeepSeek v4.1 Flash` → `自动选择 · DeepSeek v4.1 Flash 1017`

[中文说明](README.zh-CN.md) · [Architecture and DSH adaptation notes](docs/DETAIL.md) · [Repository overview](../README.md)

> **Community plugin, not a DeepSeek or A6API official product.** It targets DSH `0.3.0-rc.5` local runtime points (`agent.model.current`, `agent.pre-step`, `conversation.input.model.label`) rather than a stable official alias API. Review [docs/DETAIL.md](docs/DETAIL.md) and test in a non-critical profile before relying on it. MIT licensed, no warranty.

## Features

- Native dropdown stays on **自动选择**. A single virtual catalog entry `auto` sits in the configured provider (`a6api` by default), and sessions persist `model/selection auto`.
- The selector reads `routing-guard-latest.json` produced by the [A6API operations toolkit](../a6api-key-ops/README.md). It only chooses among your configured `models` that are actually configured in DSH; it never writes A6 pools, pins, budgets, or ledgers.
- Every request step locks a real model. DSH's `request/header`, the actual adapter dispatch, and the assistant message record the real model; a periodic re-evaluation cannot change a step already in flight.
- The composer label shows `自动选择 · <current real model name>` via the built-in non-interactive `conversation.input.model.label` slot. Concrete models keep their native names.
- Manual choice wins: pick any concrete model and that session is fixed to it; pick **自动选择** again to resume automatic resolution.
- Hysteresis: current model fails a gate → immediate failover to the best qualified configured model. Current still qualified → a challenger needs a sustained margin across consecutive periodic evaluations. Missing/ineligible models, stale/corrupt reports, or invalid config fail closed instead of silently using an unqualified model.
- Catalog self-healing: the host continuously re-reads DSH's real-model catalog instead of freezing its startup snapshot. DSH may briefly return an empty catalog while a named credential is still starting; the plugin reports `catalog-empty`, retries in the background, and resumes routing automatically once the catalog is readable — no DSH restart needed. A failed or empty read drops readiness immediately, and a changed non-empty catalog replaces the allowed candidates; a stale snapshot is never reused.

## Requirements

- DSH desktop profile with the plugin UI (`0.3.0-rc.5` tested; other versions untested).
- A real `a6api` provider and the real models listed in your plugin config. The selector cross-checks that each model is configured in DSH.
- A periodically refreshed routing-guard JSON report with `schema: "a6ops.budget-guard.v1"` at `reportPath`; produced by [`a6api-key-ops`](../a6api-key-ops/README.md). The plugin is an adapter to that report format; it does not generate market/probe data itself.
- Node.js ≥ 20 for tests/CLI. The installed plugin has no third-party dependencies and no install scripts.

## Configure

Tracked defaults are safe and intentionally **incomplete**: there is no `reportPath`, `tokenId`, or personal account value in `src/selector.mjs`. Until configured, `GET /dsh-auto-model/state` reports `status: not-configured` and automatic requests fail closed.

```bash
cp config.example.json config.local.json
# edit config.local.json:
#   reportPath -> absolute path to your a6api-key-ops/.../routing-guard-latest.json
#   tokenId    -> your A6 forwarding token ID (used to select the right pools in the report)
```

`config.local.json` is gitignored. Precedence is **built-in defaults < `config.local.json` < DSH plugin-row `config`**. Set `DSH_AUTO_MODEL_CONFIG=/absolute/path/to/config.json` to use another local config path. Relative `reportPath`/`statePath`/`logPath` resolve against the plugin directory. A malformed local file is surfaced as a configuration error and fails closed.

| Field | Default | Notes |
|---|---|---|
| `provider` | `a6api` | DSH provider route whose catalog receives the virtual `auto` entry |
| `autoModelId` | `auto` | Virtual model ID; should not collide with a real model |
| `displayName` | `自动选择` | Virtual entry display name / label prefix |
| `models` | `deepseek-v4.1-flash`, `deepseek-v4.1-flash-1017` | Real `{ id, name }` candidates; must be a subset of your DSH provider config. Edit to match yours. |
| `initialModel` | first configured model | Only used before the first successful evaluation; must exist in `models` |
| `defaultEffort` | `high` | Reasoning effort passed when the session selection has no explicit effort |
| `reportPath` | `""` (required) | Absolute or plugin-relative path to the routing guard JSON |
| `tokenId` | `null` (required) | Positive integer; selects pools for your token in the report |
| `maxReportAgeMs` | `2700000` (45 min) | Older or >5 min future-dated report → fail closed |
| `evaluationIntervalMs` | `20000` | Periodic evaluation interval; host clamps below 5 s up to 5 s |
| `catalogRetryIntervalMs` | `1000` | Fast retry interval while DSH's real-model catalog is not ready (`loading`/`empty`/`error`); once ready, periodic evaluation keeps refreshing it. Host floor: 10 ms |
| `challengerStreak` | `3` | Consecutive clear-win periodic evaluations required to replace a qualified current model |
| `challengerMargin` | `1.5` | Minimum score lead for a clear win |
| `depthBonusPerChannel` | `0.5` | Bonus per additional qualified channel: `bonus × (qualifiedChannels − 1)` |
| `advanceChallengerOnlyWhileAutoActive` | `true` | Pause challenger streak when no live session selects auto |

Reasoning effort: when the recorded `auto` selection has no explicit `reasoningEffort`, the lock uses `defaultEffort`; an explicit recorded effort is preserved.

## Install in DSH

1. Clone or copy this directory (and optionally the sibling `a6api-key-ops`) to your machine.
2. Create `config.local.json` as above. Do not paste API keys into it; it only needs a local report path and token ID.
3. In DSH open **Plugins → Add plugin**, choose this local `dsh-auto-model/` directory; or install the local bundle through the plugin manager. Installation links this directory into your active profile.
4. Reload/recompose the plugin if your DSH build does not hot-reload a changed linked bundle. Pick **自动选择** once in the composer's model menu.

The plugin does not read or store A6 credentials; it consumes only the guard report file and asks DSH's own catalog which real models are configured. The label starts as `自动选择` while the status request settles (within about a second), then appends the current real model. Every non-routable state fails closed (automatic requests are refused with `AUTO_MODEL_NO_ELIGIBLE_MODEL`), but the label names the real cause instead of calling every failure “暂无合格模型”:

| `status` | Label | Meaning |
|---|---|---|
| `eligible` | `自动选择 · <real model name>` | A configured model passed the gates and is selected |
| `starting` / `catalog-loading` | `正在初始化` / `正在读取模型目录` | No catalog observation yet, or a read is in progress |
| `catalog-empty` | `未发现已配置模型` | DSH returned an empty catalog, commonly while credentials are still starting; retried every `catalogRetryIntervalMs` and refreshed early on credential/catalog events |
| `catalog-unavailable` | `模型目录读取失败` | The catalog read threw or returned a non-array; the previous snapshot is not reused |
| `no-eligible` | `暂无合格模型` | A non-empty catalog was read, but every candidate failed the budget/channel-health hard gates |
| `report-stale` / `report-invalid` / `report-unavailable` | `守卫报告已过期` / `守卫报告无效` / `守卫报告不可用` | The routing-guard report itself is unusable |
| `not-configured` | `配置未完成` | Plugin configuration is incomplete, or the gate-qualified models are not configured on this DSH provider |

If the polling label shows `未发现已配置模型`, the next retry (default within 1 s) normally recovers it. The `reason` in `GET /dsh-auto-model/state` explains the cause, while `catalog.attempts` and `catalog.updatedAt` show retry/read activity. Catalog recovery and catalog-driven refreshes never advance challenger evidence; only normal periodic evaluation ticks count toward a challenger streak.

## Verify what is actually sent

- `node bin/auto-model.mjs status` — saved selector state, live eligible ranking from your report, recent decisions.
- `GET /dsh-auto-model/state` — read-only JSON consumed by the label. **No authentication:** it is marked `auth: 'anonymous'` for same-origin composer polling. Keep DSH bound to loopback or front it with your own access control. It exposes model names/IDs, channel IDs and aggregate scores, timestamps, the failure `reason`, the `catalog` observation (status, configured real model IDs, attempt count, read timestamps), and recent routing decisions — no API keys, prompts, completions, or raw report. Treat it as account-specific operations metadata.
- `var/auto-selector.jsonl` — `request-route` records are written only when DSH's `agent/pre-step` actually captured a real selection while the session's stored selection was `auto`. Each record includes the display text, locked real model ID, score/report time, and decision. `agent.model.current` reads alone do not create these records. Catalog transitions write `catalog-refreshed` (with `previousStatus` and `configuredRealModels`), `catalog-empty`, or `catalog-read-failed`; identical repeated retries do not spam the log, and `request-blocked` includes the real status and display text.
- To cross-check the gateway, compare the DSH session's `request/header` + `assistant/message` model IDs and token usage against the provider's official usage logs. In our pre-publication validation on DSH `0.3.0-rc.5`, four small real requests matched exactly across plugin label state, DSH session events, and gateway logs (plain flash → 1017 after three periodic challenger wins; manual plain pinned the session; reselecting auto routed to 1017). Real accounts, IDs, logs, and spend evidence are **not** included here; your own results depend on your gateway and config.

## Tests

```bash
npm test
npm run check
```

Unit tests are hermetic: synthetic guard reports, synthetic token/pool IDs, temporary state directories, and a fake DSH host/catalog; no provider network calls or credentials. Coverage includes hard gate rejection and missing-metric fail-closed behavior, sibling channel isolation, immediate failover, challenger streaks/reset/reverse challenge, pause when no auto session is active, stale/invalid/unconfigured blocking, distinct fail-closed `loading`/`empty`/`error` catalog states and label text, automatic recovery after an empty startup catalog, later catalog failure and recovery, event-triggered refresh, recovery evaluation not advancing challenger evidence, persistence/restart, logging, config precedence, truthful client labels, and disposal restoring every `llm.*` wrapper and removing listeners/timers.

## Runtime files

- `var/selector-state.json` — current model, challenger streak, recent evaluations (atomic write).
- `var/auto-selector.jsonl` — append-only state/evaluation/routing logs. Both are gitignored.
- On teardown/HMR the plugin clears its evaluation and catalog-retry timers and its route, unregisters catalog/credential/Agent listeners, and restores the wrapped `llm.*` and per-Agent methods (the host test checks function identity and listener counts). A plugin crash or DSH version mismatch should be treated as a compatibility issue; pinned concrete models use the native path.

## License

MIT; see [LICENSE](../LICENSE). See also [SECURITY.md](../SECURITY.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).
