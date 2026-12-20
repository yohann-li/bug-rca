# Reproduction and Fix Verification

Every independent issue must include a reproduction verification record in the report. The entry session starts in `workspace`, reads the lead and reproduction verification guidance via shared context, and autonomously uses native collaboration as needed to decompose investigation and reproduction. The six-line startup responsibilities remain unchanged. Task documents in `prompt.ts` describe reproduction and evidence requirements, while tool calls and structured receipt formats are defined by the registered `rca_context` MCP tools.

Records include applicable expectations and their basis, reported symptoms, pinned source and runtime versions, preconditions affecting the outcome, actual executed steps and inputs, results, and archived evidence locations. Choose an authorized path sufficient to test the symptom, and explain how simplified repro cases map to the original scenario. Confine conclusions to the actually observed object, conditions, and scope. Claims that multiple symptoms co-occur require same-run evidence.

When an original probe exists, record the tested fields and expected values from the actual assertion statements, and extract per-sample observed values from the original run record. Comparison metrics and per-group results from follow-up checks are recorded separately alongside their receipts. When reviewing delegated deliverables, verify tested fields against original assertion statements and cite their locations.

Record execution, observation, and defect classification independently for each item:

- **Execution status**: `completed`, `blocked`, or `not_run`. When blocked, note how far execution progressed, the blocking cause, the unverified scope, and next steps.
- **Observation status**: `observed` (reported symptom appeared), `not_observed` (verification completed without the symptom), or `unknown` (insufficient observations to judge). Preserve observations collected even when execution did not finish or was blocked; record `unknown` when relevant observations are missing.
- **Defect classification**: judged independently from actual behavior and applicable expectations. When the symptom is observed but expectations are unconfirmed, keep classification pending. When the symptom is not observed, defect classification still requires independent justification.

Verify actual identity, permissions, requests, and where any rejection occurred. For example, if an authorized role calls the reported endpoint and receives the reported HTTP 403, record `observed` and check applicable expectations. If test credentials or environment permissions reject the request before reaching the target operation, record `blocked`.

The entry session synthesizes under `coordination`, using `get_review_evidence` to inspect receipts, original artifacts, and available comparisons. Whenever conclusions conflict, assertion targets are unclear, or claims generalize beyond samples, inspect the raw files with `inspect_reference`. Submit item-by-item review via `submit_evidence_review` and revise conclusions in response to host-reported counterexamples and gaps. The host assembles the report from verified review entries, receipts, and session handoffs, marking the result `pending_review`.

Core returns the accepted entry review in `run.result.evidenceReview` alongside `reportText`. Each item contains the classification, observation, basis, references and causal comparison status. Detailed samples and follow-up instructions remain in the private evidence archive. Custom analysis runtimes must return `{ text, evidenceReview }` for investigation prompts. See [the offline example](../examples/offline.mjs).

After confirming a code defect, implement and retest the fix directly inside this run's sandbox. First capture the failing receipt for the explicit assertion on the buggy version, then rerun the same assertion and relevant regressions under identical preconditions. The report cites both receipts, distinguishes the pinned baseline from the fix diff, and notes any blocked or unverified steps.
