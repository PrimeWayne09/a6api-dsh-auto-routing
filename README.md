# A6API screening + DSH auto model routing

An evidence-driven routing workflow for A6API-style multi-channel gateways, plus a [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) plugin that keeps the native model selector on **自动选择** while resolving a concrete model behind it.

[中文说明](README.zh-CN.md) · [A6API operations toolkit](a6api-key-ops/README.md) · [DSH plugin](dsh-auto-model/README.md)

> **Community project, not affiliated with A6API or DeepSeek.** The DSH integration targets `0.3.0-rc.5` internals and is not an official plugin API. It is provided as-is under the MIT License; evaluate it against your own budget and risk tolerance.

## What is in this repository?

| Directory | What it does |
|---|---|
| [`a6api-key-ops/`](a6api-key-ops/README.md) | A6API channel operations toolkit: public market price scan, **budget-first routing guard**, optional **official benchmark screening** (`EleutherAI/lm-evaluation-harness`), channel speed tests, and auditable reports. |
| [`dsh-auto-model/`](dsh-auto-model/README.md) | DSH bundle that turns the guard's JSON report into a dynamic model-selection policy. The native dropdown stays on `自动选择`, the label shows the active real model, and every request is dispatched to the model shown. |

Both components are plain Node.js ESM with **no runtime npm dependencies** and no build step.

## How the flow works

```mermaid
flowchart LR
    M["A6 public market data"] --> G["a6api-key-ops<br/>price + success + latency gates"]
    T["Optional: official<br/>lm-eval full-split certificates"] --> Q["Quality gate"]
    G --> R["state/routing-guard-latest.json"]
    Q --> G
    R -- read-only --> S["dsh-auto-model selector"]
    S --> L["Native DSH dropdown<br/>自动选择 · DeepSeek v4.1 Flash 1017"]
    S --> C["Request 1…n<br/>locked real model per step"]
    C --> P["A6 healthy channel pools"]
```

### 1. A6API automatic screening

- **Budget hard gate.** A channel must have a valid, finite predicted price at or below the configured cap (example: CNY 1.5 per 100M tokens, target CNY 1.0).
- **Channel health hard gate.** Rolling 24h and 7d success rates, 24h average TTFT, and 24h call volume must meet configured floors. Missing or malformed latency/health data is excluded (fail-closed).
- **Operational score.** Eligible channels are ranked on reliability, speed, and cost. This is an operations score, not an IQ score or a claim of model quality.
- **Routing execution.** `guard` previews by default. `guard --apply` is the explicit executor that writes healthy pools when enabled; it is not meant to pin a single merchant. Fallback to unverified or over-budget channels is disabled by configuration.
- **Quality evidence is separate.** The optional official `lm-evaluation-harness` workflow records complete-split results and certificates. A model stays in clearly labelled budget-only bootstrap until the configured quality policy is satisfied. Small-sample speed checks are not official scores.

### 2. DSH dynamic model selection

The DSH plugin reads the guard's latest report **without modifying A6 routes, pins, budgets, or ledgers**.

- It inserts one virtual catalog entry, `a6api/auto` (**自动选择**), into the native DSH model catalog. The session log keeps that virtual selection; the native control stays checked on 自动选择.
- At each request's pre-step, the per-agent selector locks a real, configured model that has at least one channel passing every hard gate. DSH's `request/header`, dispatched model, and assistant message record that real model, so an in-flight step cannot switch models midway.
- The composer label renders `自动选择 · <current real model name>` from the plugin's local read-only state endpoint. A concrete real model renders its native name.
- The plugin continuously re-reads DSH's real-model catalog instead of freezing its startup snapshot. If DSH temporarily returns an empty catalog while credentials are still starting, automatic routing pauses and the label says `未发现已配置模型`; a short retry recovers without a restart. Only a fresh, non-empty catalog can authorize routing.
- Clicking a real model uses DSH's native per-session selection and pins that **session's model choice** to it. Clicking 自动选择 resumes dynamic resolution. This is unrelated to a merchant/channel pin on A6.
- When the current model drops below a gate, the selector fails over immediately to the best qualified configured candidate. A challenger must lead by the configured margin for several consecutive periodic evaluations before replacing a still-qualified current model. With no qualified model, a stale report, or invalid configuration, automatic requests fail closed instead of silently falling back.

Details, configuration, and the exact DSH hooks are in [`dsh-auto-model/docs/DETAIL.md`](dsh-auto-model/docs/DETAIL.md).

## Quick start

Requirements: Node.js **20 or newer**, Git, and a DSH desktop profile only if you want to install the plugin. Optional official benchmark screening additionally needs Python and the pinned `lm-evaluation-harness` runtime; see [`a6api-key-ops/docs/UPSTREAM.md`](a6api-key-ops/docs/UPSTREAM.md).

```bash
git clone https://github.com/PrimeWayne09/a6api-dsh-auto-routing.git
cd a6api-dsh-auto-routing
npm test
```

Then:

1. **Configure A6API ops.** Copy [`a6api-key-ops/config/default.json`](a6api-key-ops/config/default.json) to an untracked `config/local.json`; set your gateway `baseUrl`, your own token/channel IDs, budgets, and thresholds. Point `A6_KEY_OPS_CONFIG` at that file. Provide credentials only through environment variables or your DSH credentials store.
2. **Generate a report** with `node bin/a6ops.mjs refresh` / `guard` from [`a6api-key-ops/`](a6api-key-ops/). Read the budget and paid-call warnings below first.
3. **Configure the DSH plugin.** In [`dsh-auto-model/`](dsh-auto-model/), copy `config.example.json` to the untracked `config.local.json`; set `reportPath` to your generated `routing-guard-latest.json` and `tokenId` to your A6 token ID. The models list must be a subset of models actually configured on your DSH `a6api` provider.
4. **Install the local bundle** through DSH's plugin manager (Plugins → Add plugin, local directory `dsh-auto-model/`), then pick **自动选择** once in the model dropdown.

> The example configuration uses reserved `.invalid` endpoints and placeholder IDs. Nothing in the repository contains your real gateway credentials, account IDs, state, or reports.

## Commands you should read before running

Run from `a6api-key-ops/` (or via `npm run <script>`):

| Command | Purpose | Spends money / writes gateway state? |
|---|---|---|
| `npm test` | Unit tests with local mocks only | No |
| `node bin/a6ops.mjs guard` | Preview budget/health pool decisions and generate the report | No paid inference; report preview only |
| `node bin/a6ops.mjs guard --apply` | Execute pool changes on the gateway | **Writes gateway routing state.** Review the preview and config first. |
| `node bin/a6ops.mjs refresh` | Refresh market snapshot | Reads public market data; check `docs/ROUTING.md` |
| `node bin/a6ops.mjs bench`, `smoke`, `quality-run`, `route-run` | Paid/real channel probes or benchmark jobs | **May spend money / consume quota.** Small probes can still accrue cost. Review daily caps and run manually first. |
| `node bin/a6ops.mjs status`, `show`, `ledger`, `quality-plan`, `control` | Readiness reports, asset inventory or ledger views | No inference; `control` reads gateway account configuration |

The public defaults are conservative examples, not a warranty. Pool writes and paid calls are always explicit actions. See the subproject READMEs for exact commands and environment variables.

## Privacy and sanitization

This repository is intended to be a **clean public export**, not a dump of an operating account:

- Real API keys, system access tokens, account UIDs, gateway hostnames, personal paths, forwarding token IDs, pool/channel IDs, and runtime logs are **not included**. Deployment IDs in tests are synthetic.
- Runtime folders (`state/`, `reports/`, `runs/`, `var/`, `.runtime/`) and local configs/secrets are gitignored. The DSH plugin's built-in configuration has no report path or token ID and fails closed until configured.
- Public A6API ops docs recommend environment variables or an untracked local config for credentials. The DSH plugin only needs a local report path and a token ID; it stores no API keys.
- Before publishing or contributing, run the repository's local checks and read [`SECURITY.md`](SECURITY.md). Never paste a live report, ledger, or gateway log into an issue.

## Tests and continuous integration

```bash
npm test        # from repository root: runs both components' tests
npm run check   # syntax checks for the DSH plugin + A6API ops
```

`a6api-key-ops` tests use local mock HTTP servers and temp directories. The optional real lm-eval runtime test is skipped automatically when `.runtime/` is not installed. The DSH plugin tests use synthetic guard reports, a fake DSH host/catalog, and temp state; they cover empty-to-ready startup recovery, later catalog loss/recovery, truthful label statuses, and hook restoration. GitHub Actions runs the same checks on Linux with Node.js 20/22/24 without any API credentials.

## License

[MIT](LICENSE) © 2026 PrimeWayne09. See [`SECURITY.md`](SECURITY.md) for safe configuration and vulnerability reporting, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for development notes.
