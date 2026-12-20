# Bug RCA Workspace

This standalone workspace contains the complete bug root cause analysis project, including the analysis library, replay records, tests, fixtures, skills, and ACP sandbox runtime assets.

## Workspace and Git Boundaries

- Use this directory as the sole workspace. Develop, test, build, install, and synchronize using this project's source, documentation, dependencies, and scripts. The implementation lives in `packages/core/`. Resolve paths relative to this project. Use the latest stable release without version pins for all AI and LLM libraries (`acpx`, the Claude and Codex ACP adapters, the Claude Code and Codex CLIs and SDKs, and `@modelcontextprotocol/sdk`) and the upstream Viewer. The Viewer manages its own dependencies.
- This project manages its own Git history, branches, and index. Run Git commands from this root and use this repository's configuration, index, and branch conventions. Configure a remote only after the user supplies its address and authorizes the change.
- Preserve existing uncommitted changes. Obtain user authorization before committing, pushing, or deploying. Keep environment variables, raw historical archives, and secrets out of source and commits. Supply runtime settings and external services through this project's configuration.

## Development Conventions

- When implementing, refactoring, or replacing an approach, remove superseded implementations, compatibility branches, fallback paths, obsolete interfaces, configuration, tests, and documentation. Keep the current supported implementation.
- `packages/core/` provides an independently importable TypeScript analysis library and defines and validates run state and bug snapshots. Capture session and turn metadata during new investigations and publish run bundles under the acpx Flow Trace and Replay contract.
- `sandbox/` contains image and build assets. `examples/` contains integration examples. `cases/` contains historical acceptance cases and offline replay assets. `project-profiles/` contains explicitly configured project profiles. `docs/` contains integration and operations documentation.
- Inject configuration, Git, and runtime dependencies through explicit typed interfaces. Callers supply the bug snapshot and pinned revision. Return actionable errors for missing production configuration. Keep test doubles in tests.

## ACP Investigation and Identity

- Preserve verbatim the six user-specified English startup lines (the bug ID and five responsibilities) in `packages/core/src/services/investigation/prompt.ts`.
- The host starts a persistent entry ACP session in `workspace` via `acpx/runtime`. The entry session runs directly in that workspace and decides whether and how to use native agent collaboration, such as Codex `multi_agent` or `multi_agent_v2`, or Claude `Agent` or `Task`. It uses the compact `rca_context` MCP service for shared context and evidence verification. The host owns the pinned-revision sandbox, credential and environment isolation, the global deadline, resource budgets, cancellation, process-tree cleanup, verification of actual identities, and final report assembly.
- Use the actual ACP session ID returned by the adapter and display distinct agent IDs when captured.
- Write new RCA reports and session handoffs in English by default. Preserve verbatim quotations, identifiers, and raw evidence in their original form.

## Viewer and Archives

- Publish an independent acpx Flow bundle for every new ACP investigation under `archiveRoot/replay/`. Point the upstream Replay Viewer to that directory. Associate turns with actual adapter session IDs and captured agent IDs. The graph reflects actual execution and tool categories.
- The default replay contains IDs, turn origins, timing, status, and a limited set of tool categories. Shared materials, prompt and message bodies, commands, and tool payloads belong in private reports, evidence, and redacted diagnostics. Capture replay data during new investigations. Legacy viewer data is unsupported.

## Acceptance and Test Isolation

- Put Node.js 24 on the current shell's PATH. Run `npm ci --offline` and `npm run verify` from this root. Default verification is project-local and must avoid remote services, model calls, and database startup. Run `npm update acpx --prefer-online` for online updates. Offline verification reuses the most recently resolved dependency snapshot.
- Add or update colocated regression tests for production logic changes. Cover important interactions, empty states, and rejection paths. Keep failing tests enabled. For replay changes, verify the bundle with the local ACP fixture and validate it on loopback with the latest stable upstream Viewer.
- Tests for missing analysis credentials must supply explicit empty configuration and a fetch double that rejects all requests. Shared test fetch accepts only loopback destinations and disables automatic redirects. Retain the regression proving zero outbound transport to external hosts. Verify OS-level network and subprocess credential isolation separately from the test fetch guard.
