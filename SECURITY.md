# Security policy

## Reporting a vulnerability

Please **do not open a public issue containing credentials, live reports, ledger entries, prompts, or account identifiers**. After this repository is published, use GitHub's private **Security → Report a vulnerability** flow so maintainers can coordinate a fix and disclosure. Include only the minimum reproducible detail; redact secrets and rotate any credential that may have been exposed.

## What this project stores

- **Credentials are never part of the repository.** `a6api-key-ops` reads `A6API_API_KEY`, `A6API_ACCESS_TOKEN`, and `A6API_USER_ID` from the environment first and optionally from a local DSH `.credentials.yaml` `refs:` section. It does not print or persist secret values into tracked files.
- **Local-only files.** Real configuration, market snapshots, routing reports, probe ledgers, gateway logs, screenshots, and runtime state must stay in untracked paths: `a6api-key-ops/config/local.json`, `a6api-key-ops/state/`, `a6api-key-ops/reports/`, `a6api-key-ops/runs/`, `a6api-key-ops/.runtime/`, and `dsh-auto-model/config.local.json`, `dsh-auto-model/var/`. `.gitignore` excludes these paths and common secret filenames. Verify with `git status` before every push.
- **DSH plugin state endpoint.** `dsh-auto-model` registers a read-only same-origin/loopback HTTP endpoint `GET /dsh-auto-model/state` on the local DSH web listener. It returns model IDs/display names, channel IDs and aggregate scores, timestamps, and recent routing decisions. It does **not** return API keys, prompts, completions, raw guard reports, or credentials. The route is marked `auth: 'anonymous'` so the desktop composer can poll it; do not expose the DSH port to untrusted networks without your own access controls. Treat its output as account-specific operations metadata: it can reveal which models and channels you use.
- **DSH runtime adaptation.** The plugin temporarily wraps live `llm.*` methods and per-Agent `agent.model.current` resolvers, restoring them on disposal. It does not modify DSH's installed files. Review [dsh-auto-model/docs/DETAIL.md](dsh-auto-model/docs/DETAIL.md) before installing on a sensitive profile. If a wrapper is bypassed by a future DSH version, the expected safe outcome is that automatic requests stop routing, not that an unqualified model is silently selected; pinned concrete models continue on the native path.
- **Fail-closed selection.** With missing/invalid config, a stale/corrupt report, or no channel meeting the hard budget/health floors, auto-mode requests fail instead of sending the virtual `a6api/auto` alias or falling back to an unqualified model.

## Entitlement and platform rules

Use only accounts, keys, and gateways you are authorized to operate. A6API control calls, paid probes, and pool writes are explicit actions. This project does not bypass billing, quotas, provider rate limits, or access controls. Report suspected abuse of your own account to your gateway operator.

## Dependencies and runtime

There are no runtime npm dependencies. GitHub Actions has read-only default permissions and receives no account secrets. Tests use synthetic data and local mocks. Optional upstream benchmark runs use a separately installed, pinned Python package and may download public datasets from the configured mirror; they are never executed by CI.
