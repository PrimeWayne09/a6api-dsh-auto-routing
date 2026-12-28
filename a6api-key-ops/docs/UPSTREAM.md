# Optional upstream evaluation runtime

The quality-gate path uses the unmodified upstream CLI from EleutherAI's [lm-evaluation-harness](https://github.com/EleutherAI/lm-evaluation-harness). It is **optional**: the Node.js unit tests run without installing it, and its real runtime is never committed.

## Pinned versions and tasks

- `lm-evaluation-harness` (`lm-eval`) **0.4.13**, installed in an isolated `.runtime/` Python environment. See [`requirements-upstream.lock.txt`](../requirements-upstream.lock.txt) for the full resolved freeze.
- Python **3.12** created via `uv` (the project was developed with uv 0.14.0 and managed CPython 3.12.16). `.runtime/` is ignored by Git.
- Official upstream task definitions, not local reimplementations:

| Task | Upstream dataset | Metric | Full split expected |
|---|---|---|---:|
| `mmlu_pro_computer_science` | `TIGER-Lab/MMLU-Pro` (Apache-2.0 code; see upstream dataset terms) | `exact_match,custom-extract` | 410 |
| `mmlu_pro_math` | `TIGER-Lab/MMLU-Pro` | `exact_match,custom-extract` | 1351 |
| `ifeval` | `google/IFEval` | `prompt_level_strict_acc,none` | 541 |

Task IDs, metric names, versions and expected sample counts are set in `config/default.json` (`upstreamBenchmark`, `qualityGate`). The example quality thresholds (0.70 each) are operator choices and must be reviewed for your own use. This project does not ship GPQA, LiveCodeBench, BFCL or other benchmarks; do not claim it does.

## Install (example for Windows; adapt paths on other platforms)

Prerequisites: `uv` available, network access to PyPI and a dataset mirror you trust. Project `.runtime/` is optional and gitignored. From `a6api-key-ops/`:

```powershell
# Example only. You may instead point config.local.json's upstreamBenchmark.python
# at an existing Python 3.12 venv containing lm-eval==0.4.13.
uv python install 3.12
uv venv .runtime/venv --python 3.12
uv pip install --python .runtime/venv/Scripts/python.exe 'lm-eval[api,ifeval]==0.4.13'
uv pip freeze > requirements-upstream.lock.txt
```

On POSIX systems the virtualenv interpreter is `.runtime/venv/bin/python`; set `upstreamBenchmark.python` in your untracked config accordingly. `hfEndpoint` defaults to a public mirror for Hugging Face datasets in the example; set it to a source you trust or remove it to use your environment's default. Datasets cache under `.runtime/hf` when the runtime configures `HF_HOME`; no model weights/GPU are needed because inference is remote via the gateway.

`doctor` checks the runtime and rejects an unexpected `lm-eval` version rather than silently using another one. A missing optional runtime causes runtime-dependent tests to skip and official upstream commands to report not ready; unit tests still run.

## How evaluation is executed

1. `quality-plan` previews which models/certificates would be evaluated under `qualityGate`; it is free.
2. `quality-run` starts configured official full-split jobs for candidates whose certificates need issue/refresh. It uses a local HTTP bridge (`src/upstream.mjs`) that forwards `lm-eval`'s OpenAI Chat Completions requests to the gateway's `/v1/chat/completions` endpoint, replacing only the authorization with the configured credential. Messages/metrics/tasks come from the upstream harness.
3. Before each outbound request the bridge reserves probe budget in the local ledger; after response it settles from upstream usage where available. Caps (`probeDailyCapCny`, concurrency, max retries, rate limits) are best-effort local safeguards and usage estimates are not provider bills. Stop the job if billing or behavior looks wrong.
4. Raw stdout/stderr/results/samples are retained under `runs/` and certificates/reports under `state/` and `reports/`; all are untracked. The upstream code is not modified and this repository does not re-grade responses or compute an “IQ score”.
5. Network/rate-limit failures, incomplete splits, wrong task version or stale certificate do not count as a pass. Models remain in clearly labelled budget-only bootstrap until the configured certified-supplier policy is satisfied.

## Cost and safety

Real evaluation and `smoke` spend account quota. Defaults in `budget` and `qualityGate` are examples, not a guarantee. Run with a small plan first, check your gateway pricing, monitor the ledger, and never commit `.runtime/`, logs, raw outputs, or credentials. Public unit tests and CI never run real inference.

## Evidence boundaries

- Only configured MMLU-Pro subject subsets and IFEval are covered. Results do not generalize to all of MMLU-Pro or to coding/tool-use ability.
- Small smoke/limited samples verify plumbing only; they are not official full-split scores.
- The public repository ships unit tests with local mocks, not private smoke logs or account evidence. Reproduce any score yourself on your pinned runtime and gateway.
