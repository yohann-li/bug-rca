# Run Archive and ACP Replay

The library writes internal run archives under `archiveRoot/<analysisId>/`. `state.json` is updated atomically via a temporary file and rename. `@bug-rca/core/archive` validates the identity and content hash of the run state and bug snapshot.

| Path | Contents |
| --- | --- |
| `state.json` | Run and bug identity, status, pinned source revision, result, and evidence metadata |
| `evidence/bug-snapshot.json` | Bug description, observations, and attachment metadata for this run |
| `evidence/report.md`, `evidence/workflow.json` | Host-delivered formal report, workflow metadata, and review data |
| `evidence/workflow-reproduction.json` | GitHub CI observations or execution gaps bound to repository, issue, pinned commit, and run attempt |
| `evidence/runner.json` | Startup protocol, Node version, runner artifact digest, resolved dependency versions, and Docker image digests |
| `logs/bug-rca/<analysisId>/<traceId>/model-<invocationId>.jsonl` | Redacted ACP diagnostics and session records, including `archive.scope` attribution and session manifests |

Live ACP investigations collect bounded replay metadata and publish each replay bundle independently to `archiveRoot/replay/<runId>/`. `manifest.json` declares `acpx.flow-run-bundle.v1`, linking the flow snapshot, event timeline, run/turn projections, and the entry session binding and events. Replay nodes correspond to turns that actually started, and edges connect sequential turns within the same session.

The entry session uses a host label in replay, binds to the real ACP session ID, and preserves any available `acpxRecordId` and distinct entry `agentSessionId`. Turn Attempt outputs list thread IDs captured from native collaboration events during that turn, and Session shows collaboration tools under `Agent`. Viewer session messages contain turn origin and output status summaries only. Credentials, raw bug materials, message bodies, tool payloads, and execution receipts remain in the private archive. Mid-run disconnects may capture only a partial history; missing identities are recorded as observed. Write failures log `replay.write_failed` in the private trace.

Replay status reflects the ACP invocation; see `state.json` for full analysis status. For the bundle format and startup instructions, see [acpx Flow Trace And Replay](https://github.com/openclaw/acpx/blob/main/docs/2026-03-26-acpx-flow-trace-replay.md) and [README.md](../README.md#acpx-replay-viewer).
