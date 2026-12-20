# CLAUDE.md

## Development

Read [AGENTS.md](AGENTS.md) first. See the [README](README.md) for installation, usage, and the Viewer. Read the [ACP workflow](docs/acp-workflow.md) when changing ACP investigation, sessions, or identity capture.

From the repository root, use Node.js 24 to run `npm ci --offline` and `npm run verify`. Windows tests also require Git for Windows' `usr/bin` on PATH.

## Code Map

| Task | Entry point |
| --- | --- |
| Call the library | [index.ts](packages/core/src/index.ts) |
| Analysis and input contract | [analyzer.ts](packages/core/src/services/analysis/analyzer.ts) · [analysis.types.ts](packages/core/src/services/analysis/analysis.types.ts) |
| ACP scheduling and persistent sessions | [acpx-sessions.ts](packages/core/src/services/sessions/acpx-sessions.ts) · [Runtime assets](packages/core/src/services/runtime/) |
| ACP replay | [Bundle publishing](packages/core/src/services/sessions/acpx-replay.ts) · [Upstream Replay Viewer](README.md#acpx-replay-viewer) |
