# RCA Diagnostic Archives

State, evidence, and logs for each analysis are stored under `archiveRoot/<analysisId>/`. Replay bundles for new ACP investigations are published under `archiveRoot/replay/`.

## Auditing sessions and reports

Correlate session manifests, `acp.turn_started`, `acp.event`, `evidence_review.submitted`, and the final report using the same `analysisId`, `traceId`, and `invocationId`. Link real sessions, tool call IDs, and execution receipt digests via `execution_check.recorded`. Report bodies should match the entry turn's final output and verified review entries.

Reconstructing historical model inputs requires native references from the target session's requests. Preserve evidence gaps when encountering missing blobs, missing bases, or capture truncation. Verify separately what the model saw, what actual execution produced, and what the report claimed.

When log extraction fails, record the capture gap first, then verify progress against native session turn states and any complete deliverables already received. Before concluding whether an event happened historically, check whether the evidence actually covers that time window.

## Capture and transport

Each ACP invocation writes its own `model-<invocationId>.jsonl`, preserving raw message and tool records under real IDs. HTTP diagnostics use up to 32 MiB to leave room for native session and tool records within the 64 MiB per-invocation budget. Inspect `capture-status` and `diagnostics.collected` to verify capture and transfer completeness.

acpx's file session store provides persistent session logs. Tests verify inputs, assistant outputs, tool results, and pre-failure/pre-cancellation contents using synthetic turns. The host records tool update ordering, message origins, callers, and turn states in real time, redacting sensitive values when writing diagnostic logs. CLI `sessions read` previews session content, while `sessions export` may contain unredacted data.

Public `watchSession` reads the CLI shared session owner's event log. The shared runtime's public options cannot hook into this invocation's isolated file store and process lifecycle callbacks, and shutting down the shared runtime only disconnects clients. Instead, the host observes turn lifecycle and tool status from the embedded runtime to emit the upstream Flow Replay format. Publishing writes `replay.saved` with the Viewer-visible `runId`. [Replay Viewer](../README.md#acpx-replay-viewer)

Transient Docker transport errors during evidence download trigger a single read-only retry. Integrity or persistence failures are recorded in run state and `sandbox.collection.failed`, stopping and preserving the sandbox under this run's ID for manual recovery. If a report was already generated, it stays in the archive while run state marks archival failure. Operators inspect the recorded sandbox ID, archive, and Docker host before cleaning up retained resources.
