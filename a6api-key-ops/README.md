# a6api-key-ops

Channel operations toolkit for A6API-compatible multi-channel gateways. It turns public marketplace data and optional official benchmark evidence into budget-first routing decisions, audit reports, and a JSON report consumed by the DSH auto-model plugin.

[中文说明](README.zh-CN.md) · [Routing details](docs/ROUTING.md) · [Official benchmark runtime](docs/UPSTREAM.md)

> **Not affiliated with A6API.** This is an operations/probing toolkit, not a promise of model quality, uptime, or savings. All live actions are explicit and can spend account quota or change gateway routing state. Start in preview mode with your own reviewed configuration.

## What it provides

- **Market scan** (`refresh`): reads listed channel pricing and rolling reliability data.
- **Budget guard** (`guard`): recomputes forecast cost against hard CNY-per-100M-tokens caps, filters channels on health/latency/sample floors, ranks the survivors on reliability/speed/cost, and can write a bounded set of healthy channels into a gateway pool. Preview by default; `--apply` writes changes.
- **Quality gate**: optional certification from complete official MMLU-Pro CS/Math and IFEval splits through EleutherAI's `lm-evaluation-harness`, evaluated against pre-registered thresholds. Until required certificates exist, models stay in a clearly labelled budget-only bootstrap; the tool does not call this an IQ score.
- **Screening and evidence tools**: sampling/quality plans, official benchmark runner, channel speed benchmark, JSON/Markdown reports, budget ledger, and read-only control inventory.

## Requirements

- Node.js **20 or newer**.
- No npm runtime dependencies.
- An A6API-compatible account and credentials only if you run live control/probe commands.
- Optional: Python runtime with pinned `lm-evaluation-harness` for `quality-run` / upstream smoke. The runtime is **not committed**. See [docs/UPSTREAM.md](docs/UPSTREAM.md).

## Configuration and credentials

The tracked [`config/default.json`](config/default.json) is a **sanitized example**. It uses a reserved `gateway.example.invalid` URL and placeholder IDs. Do not edit tracked files with personal values; create an untracked local config instead:

```bash
cp config/default.json config/local.json
# edit config/local.json: baseUrl, budget, models, token IDs, thresholds...
```

Point the CLI at it (PowerShell syntax shown; use `export` on POSIX shells):

```powershell
$env:A6_KEY_OPS_CONFIG = (Resolve-Path .\config\local.json).Path
node bin\a6ops.mjs doctor
```

`config/local.json`, `state/`, `reports/`, `runs/`, `.runtime/`, `.env*` are ignored by Git. See [`.gitignore`](../.gitignore).

Credentials are resolved from environment variables first, then a local DSH credentials file's `refs:` section (`~/.dsh/.credentials.yaml`, or `$DSH_HOME/.credentials.yaml`):

| Variable | Used for |
|---|---|
| `A6API_API_KEY` | Forwarding key for channel speed tests / upstream proxy |
| `A6API_ACCESS_TOKEN` | Read-only/management control API session token |
| `A6API_USER_ID` | Numeric control API user ID |

Never place credentials in `config/default.json`, `config/local.json`, Git, reports, or issues. `A6_KEY_OPS_CONFIG` only selects a JSON config file and does not contain secrets. Keep the local config outside shared archives as well, because token/channel IDs and budget choices are account-specific.

## Commands

Run from this directory. Scripts in `package.json` mirror the subcommands.

| Command | What it does | Live effect |
|---|---|---|
| `node bin/a6ops.mjs doctor` | Checks config/paths/runtime readiness | Read-only |
| `node bin/a6ops.mjs refresh` | Refreshes the public marketplace snapshot | Read-only public data |
| `node bin/a6ops.mjs guard [--apply]` | Evaluates budget, health and quality gates for pools; writes `state/routing-guard-latest.json` + reports | Preview by default. `--apply` **changes gateway pools** |
| `node bin/a6ops.mjs control` | Lists tokens/pools/pins without secret keys | Read-only account inventory |
| `node bin/a6ops.mjs status` / `show` | Writes/prints readiness and upstream report | No inference |
| `node bin/a6ops.mjs ledger` | Prints daily probe commitments and estimated spend | Read-only |
| `node bin/a6ops.mjs quality-plan` | Free preview of official quality certification queue | No inference |
| `node bin/a6ops.mjs quality-run` | Runs configured official full-split evaluation jobs | **Paid inference; capped by `probeDailyCapCny`** |
| `node bin/a6ops.mjs bench [--models … --channels … --samples … --max-tokens … --concurrency …]` | Real streaming speed test on channels | **Sends paid requests and writes today's probe ledger** |
| `node bin/a6ops.mjs smoke` | Official upstream smoke on configured channel | **Paid inference** |
| `node bin/a6ops.mjs route-run [--apply]` | Legacy small-sample routing evidence | May call channels; `--apply` writes routing |
| `node bin/a6ops.mjs route [--apply]` | Evaluates routing decisions; preview unless `--apply` | `--apply` may write routing |
| `node bin/a6ops.mjs quality-…` etc. | See `node bin/a6ops.mjs --help` for the complete list | Check before running |

`guard` output is the integration point for DSH: [`dsh-auto-model`](../dsh-auto-model/README.md) reads it and only chooses among your configured models passing the gates. The DSH plugin never calls these mutation commands.

### Routing policy at a glance

- Budget is a hard gate: a finite positive predicted main price must not exceed `budget.maxCostPer100mCny`; the target price drives the cost score.
- Health floors live in `routingGuard.channelQuality` (`minSuccess24hRaw`, `minSuccess7dRaw`, `maxAvgTtftMs24h`, `minCalls24h`). Missing/zero/NaN values are rejected.
- Eligible channels are scored `reliability × w₁ + speed × w₂ + cost × w₃`; pools are capped by `maxChannelsPerPool`; fallback is disabled by default.
- Quality policy is pre-registered in `qualityGate`; without enough certified suppliers the run is clearly `budget-only bootstrap`, not a quality endorsement.
- Reports label evidence source and sampling limitations. Never present sampled or synthetic numbers as complete official benchmark scores.

More detail and safety rules: [`docs/ROUTING.md`](docs/ROUTING.md).

## Tests

```bash
npm test
```

Tests use local mock HTTP servers, temporary state/report dirs, and synthetic IDs. They do not call A6API, consume inference quota, or need credentials. One test checks the optional pinned Python `lm-evaluation-harness` runtime; it is **skipped** when `.runtime/` is not installed. The readiness-report test asserts consistency with the runtime's actual detected state.

## Directory layout

| Path | Contents |
|---|---|
| `bin/a6ops.mjs` | CLI entry point |
| `src/market.mjs`, `pricing.mjs`, `budget-guard.mjs`, `routing.mjs` | Market scan, price forecasting, budget/health guard, routing execution |
| `src/quality-gate.mjs`, `certifier.mjs`, `upstream.mjs`, `gateway.mjs`, `ledger.mjs`, `http.mjs`, `credentials.mjs`, `control.mjs` | Official evaluation/certification, ledger, gateway transport, read-only control API |
| `src/channel-bench.mjs`, `screening.mjs`, `config.mjs`, `util.mjs` | Channel speed checks, screening helpers, config/util |
| `config/default.json` | Sanitized example config |
| `scripts/*.ps1` | Optional Windows Task Scheduler registration helpers; inspect before use |
| `docs/` | Policy, upstream runtime, sanitization notes |
| `test/` | Node built-in test suite |

## License

MIT; see [LICENSE](../LICENSE). Third-party tools referenced (`lm-evaluation-harness`, datasets) are not bundled and remain under their own licenses.
