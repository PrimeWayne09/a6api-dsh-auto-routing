# Contributing

Thanks for helping improve the workflow. This is a small, community-maintained project; focused bug reports and small pull requests are easiest to review.

## Before you start

- Open an issue for behavior changes, new dependencies, routing-policy changes, or changes to DSH runtime hooks. State which component (`a6api-key-ops` or `dsh-auto-model`) and DSH version you tested.
- **Never post secrets or private account data.** Redact API keys, access tokens, account IDs, cookie headers, gateway account reports, ledgers, and raw request logs. Use the private reporting flow in [SECURITY.md](SECURITY.md) for vulnerabilities.
- Contributions must be original or compatibly licensed. The project is MIT licensed; external tools referenced in docs are not bundled.

## Development

Requirements: Node.js ≥ 20. No npm install is needed for the default tests.

```bash
npm test
npm run check
```

Run a single component from its directory if needed:

```bash
cd a6api-key-ops && npm test
cd ../dsh-auto-model && npm test
```

CI runs on Linux with Node 20, 22, and 24. Tests must be hermetic: use local mocks/temp directories, never call real A6API endpoints, never consume quota, and never require credentials. Tests that need the optional pinned `lm-evaluation-harness` runtime should skip cleanly when it is absent.

## Change guidelines

- Keep policy changes explicit and auditable. If you change a hard gate, ranking weight, challenger rule, or budget default, update the pure tests and docs in the same pull request and explain the rationale and evidence. Do not present operational scores or small samples as official quality/IQ scores.
- Preserve fail-closed behavior: missing/malformed budget or health measurements, stale reports, or unconfigured models must not be treated as eligible.
- Keep the DSH client extension inside the declared `conversation.input.model.label` non-interactive slot. Do not replace native selection controls, patch DSH installation files, or scrape the DOM.
- Keep runtime state/config out of tracked files. Examples and fixtures must use reserved domains (`.invalid`), synthetic IDs, and synthetic credentials.
- For DSH hook changes, document the tested DSH version and whether a restart or profile recompose was required. Save/restore runtime wrappers symmetrically and verify disposal.

## Submitting

1. Make a focused branch and commit with a clear message.
2. Run `npm test` and `npm run check`.
3. Inspect `git diff --cached` and grep for accidental personal paths, tokens, real channel/token IDs, or runtime files before opening a PR.
4. Describe what changed, what you ran, and any unverified real-account behavior. Live gateway writes and paid benchmarks are explicitly out of scope for CI and maintainers' review of your PR.
