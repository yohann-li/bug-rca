# ACP Session Analysis and Evidence Gate

The host launches a persistent entry ACP session inside the dedicated sandbox `workspace` directory using `acpx/runtime` and sends the startup prompt. The coding agent autonomously decides whether and how to use its native multi-session or collaboration capabilities to split and coordinate work; the host handles sandbox isolation, global budgets, and deterministic evidence verification. [prompt.ts](../packages/core/src/services/investigation/prompt.ts) · [AGENTS.md](../AGENTS.md) · [README.md](../README.md)

## Docker runtime

The Docker backend invokes `/seed/.rca-runner/runner-cli.cjs` via the runner Docker CLI. The pinned Git bundle and runner assets enter a read-only seed volume for each run, while events and diagnostics are streamed incrementally via independent cursors from `/workspace/.rca/runtime/transport`. The image still verifies and prepares the repository from `/seed/<repoKey>.bundle`. `sandbox-collect.cjs` from the same read-only directory collects Git diffs and frontend capture files.

Run the job on a Linux Docker host or a machine with Linux containers. The host owns deadlines, cancellation and forced container removal. Docker `--init` reaps orphan processes. Per-invocation cleanup uses Linux process identities so cancelling one invocation does not terminate unrelated work. Use `--codex-home` only for trusted images and projects. It copies auth.json over stdin to the container’s private /home/node tmpfs. No host directory is mounted.

## Source isolation

For CLI and Actions, check out the requested revision with full history. Git creates a bundle from HEAD and the host rejects any mismatch with the supplied SHA. A remote repository or a file bundle uses a temporary bare repository for the selected branch. Git checks ancestry before exporting the requested commit. The temporary repository is removed before transfer. There is no shared Git cache.

The host hashes the bundle as a stream and uses Docker CLI directory copy to transfer the bundle and packaged runtime scripts. The seed volume is read-only for the investigation. Credentials are supplied separately. The container verifies the digest, the single HEAD ref and checkout contents before reporting readiness.

## Agent versions

Each new Docker sandbox, including a GitHub Action investigation, installs the current npm `latest` releases of acpx, the MCP SDK and the selected managed agent in a private directory. The same installation serves the readiness check and all sessions in that sandbox. The runner records actual versions in `runner.dependencies`. Global installs, Desktop binaries and the development lockfile do not select these releases.

- Managed npm agents include `codex`, `claude`, `copilot`, `gemini`, `pi`, `opencode`, `openclaw`, `kilocode`, `qwen`, `grok-build`, `qoder`, `kimi` and `droid`. Codex and Claude resolve the CLI separately from the ACP adapter. Claude also resolves the Agent SDK.
- acpx supplies the ACP command and arguments. Use an explicit launcher for agents without a directly installable npm distribution or a built-in launch command, including mux and Antigravity.
- Provide Node.js 24 with npm, outbound registry access and enough time and disk space to download the toolchain. Setup fails if resolution or initialization fails. The runner never retries with an older installed CLI.
- An explicit `BUG_RCA_ACP_AGENT_COMMAND` (Action input `agent-command`) hands version selection to that executable. For other agents provide a launcher that resolves the current stable release at startup. The runner cannot verify the version of a private executable.

`doctor` checks local prerequisites without downloading packages. Offline verification uses the checked-in dependency snapshot and explicit fixture commands. Running the standalone `acpx` command outside Bug RCA uses its own configuration.

## Shared context and verification tools

- `get_context` returns the bug snapshot, pinned source revision, project profiles, operator execution policy, task guidance, evidence inventory, and remaining global budget.
- `inspect_reference`, `run_check`, `check_test_selection`, and `run_tests` read original materials or execute approved checks and persist structured receipts.
- `get_review_evidence` lists verified receipts, `assertionMismatch`, comparable samples, and citable files; `submit_evidence_review` verifies reference hashes, per-sample mechanism derivations, and comparison predictions, returning `gaps` (including discrepancy details such as `expectedSha256`/`claimedSha256`). Native subagents reading context or originals through the shared `rca_context` MCP do not satisfy the entry session's own context-observation and original-artifact verification gates, and only the entry session may call `submit_evidence_review`. When session creation also yields a distinct `agentSessionId`, the replay bundle preserves that identity in turn metadata.

## Investigation, evidence, and delivery

Agents write new RCA reports, evidence-review explanations, and session handoffs in English by default. Quotations, identifiers, and raw evidence keep their original form.

When browser reproduction is needed, temporary Trace, HAR, console, and network capture starts on the first Playwright MCP call. Inspect the capture manifest for time windows, truncation, unfinished requests, and flush state. The browser runs against the reproduction environment prepared by the caller, and the archive records actual runtime evidence. [Frontend observability](frontend-observability.md)

The global tool budget deduplicates counts by ACP session, turn, and tool call ID. When `testSelection` is configured, scope is audited across ACP permission requests and tool events, running approved test plans and verifying actual receipts. [Investigation and execution policy](investigation-tools.md)

Before finishing with `end_turn`, the entry session must read `get_context` and submit a verified `submit_evidence_review`. The host flushes frontend capture, closes runtime connections via acpx `shutdown()`, waits for host audits to finish writing, closes the control service, and reaps owned processes. The host then re-verifies execution receipts and assembles the formal report. Global cancellation signals propagate to ACP turns, while invocation markers and the sandbox process tree remain host-managed.

Archived session manifests and ACP events link real session IDs, turn IDs, and tool call IDs. The upstream Replay Viewer shows the turns actually started during the investigation along with tool statuses. Task materials remain in the private archive. Screenshot description uses a single ACP session with MCP, filesystem, and terminal capabilities disabled, rejecting the result if any tool call occurs.
