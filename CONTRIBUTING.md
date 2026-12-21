# Contributing to Bug RCA

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

Thank you for your interest in contributing to Bug RCA! This guide covers how to report issues, improve tutorials and documentation, contribute code or evaluation cases, and submit pull requests.

This project also participates in the Datawhale open-source community. Contributors should follow the [Datawhale Open-Source Project Code of Conduct](https://github.com/datawhalechina/DOPMC/blob/main/CODE_OF_CONDUCT.md). If you open an Issue or Pull Request and do not receive a timely response, you can contact the [Datawhale Support Team (保姆团队)](https://github.com/datawhalechina/DOPMC/blob/main/OP.md) for follow-up.

## Ways to Contribute

- **Issues & Bug Reports**: Report defects, documentation gaps, reproduction problems, or feature proposals via [GitHub Issues](https://github.com/yohann-li/bug-rca/issues). Include exact steps, environment details (OS, Node.js version, Docker if used), and redacted logs when relevant.
- **Tutorials & Documentation**: Improve guides under `docs/` and the Datawhale group-study tutorial under [`docs/tutorial/`](docs/tutorial/README.md), fix broken links, translate pages between English and Simplified Chinese, or clarify onboarding steps.
- **Core Engine, CLI & Integrations**: Contribute to `packages/core/`, `github-action/`, `sandbox/`, or `examples/` with clear scope and colocated regression tests.
- **Evaluation Cases**: Add or refine blind-evaluation and guidance-evaluation cases under `cases/` while preserving historical sealed archives as read-only.

## Local Development & Offline Verification

### Prerequisites

- **Node.js 24** (`engines: ">=24 <25"`) and `npm` on your `PATH`.
- A populated local npm cache for offline verification (`npm ci` once online, or `npm ci --offline` afterward).
- **Docker** (optional, required only for `npm run verify:docker` and sandbox image changes).
- **Linux / WSL2** (optional, required only for `npm run verify:linux`).

### Standard Verification Commands

Run from the repository root:

```sh
npm ci --offline
npm run verify
```

`npm run verify` runs workspace build, ESLint/runtime checks, and the default offline test suite (`@bug-rca/core`, `github-action`, `scripts/verify-clean.test.cjs`, tarball import check, and evaluation CLI tests). It requires no remote services, model credentials, or Docker.

Additional checks when touching specific areas:

- **Linux-specific link and checkout tests**: `npm run verify:linux`
- **Sandbox Docker smoke test**: `npm run verify:docker` (see [sandbox build instructions](sandbox/bug-rca/image/README.md))
- **Clean tracked-index copy check**: `npm run verify:clean`

## Engineering Conventions

- **Preserve the 6 startup lines**: Do not alter the six English startup lines (the bug ID and five responsibilities) in [`packages/core/src/services/investigation/prompt.ts`](packages/core/src/services/investigation/prompt.ts).
- **Colocated regression tests**: Add or update colocated tests alongside production logic changes. Cover important interactions, empty states, and rejection paths. Keep test doubles in tests.
- **Remove superseded paths cleanly**: When replacing an implementation, remove obsolete compatibility branches, unused config, tests, and documentation in the same change.
- **No secrets or raw archives**: Keep `.env` files, credentials, API tokens, and raw historical archives out of source code and Git commits.
- **Report & handoff language**: Default new RCA reports and session handoffs to English while preserving verbatim quotations, identifiers, and raw evidence in their original form.
- **Replay & isolation boundaries**: Default replay bundles (`archiveRoot/replay/`) contain metadata only (IDs, turn origins, timing, status, and tool categories). Do not leak prompt bodies, commands, or secrets into replay artifacts.

## Pull Request Workflow

1. Fork the repository and create a descriptive feature or docs branch from `main`.
2. Make focused, minimal edits and follow the conventions above.
3. Run `npm run verify` (plus `verify:linux` or `verify:docker` if applicable) and confirm it exits cleanly.
4. Ensure no `.env`, secrets, build artifacts, or unintended `package-lock.json` edits are staged.
5. Open a Pull Request summarizing **what changed**, **why**, and the **verification commands and results**.
6. Respond to review feedback constructively. Keep PR discussions public and traceable on GitHub.

## Community & Contact

- **Project Lead**: [@yohann-li](https://github.com/yohann-li) (`halloling@163.com`)
- **Datawhale Project Guide**: [DOPMC GUIDE.md](https://github.com/datawhalechina/DOPMC/blob/main/GUIDE.md)
- **Datawhale Code of Conduct**: [DOPMC CODE_OF_CONDUCT.md](https://github.com/datawhalechina/DOPMC/blob/main/CODE_OF_CONDUCT.md)
- **Datawhale Support Team**: [DOPMC OP.md](https://github.com/datawhalechina/DOPMC/blob/main/OP.md)
