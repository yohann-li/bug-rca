# Investigation, Testing, and Delivery

The entry session starts directly in `workspace` containing the pinned repository and autonomously uses native multi-session or collaboration capabilities as needed to investigate, reproduce, and fix defects. It uses `rca_context` to read shared context, verify evidence and comparisons, and submit review entries; the host assembles the formal report.

The user-specified six-line startup prompt is preserved verbatim. Task documents in `prompt.ts` describe investigation responsibilities and evidence requirements only. Tool names, parameters, response fields, and calling conventions are defined by the registered MCP tools returned by `tools/list`.

## Reproduction and fixes

Reproduction starts from the pinned Git commit. Record applicable expectations, actual inputs and results, runtime environment, root-cause evidence, and pending items. When conditions are insufficient, record blocked steps and missing evidence.

After confirming a code defect, fix and retest it directly in this run's ephemeral sandbox copy. First run assertions matching the applicable expectation and preserve the failing buggy receipt; then modify the implementation, rerun the same assertions under identical conditions, and run relevant regressions. Preserve the implementation diff, before-and-after test content, and both receipts. Assertions and expectations serve as the before-and-after baseline, and any test modifications must explicitly explain their impact. The entry session verifies the fix against actual assertions and receipts.

Only when `executionPolicy.testSelection` configures fixed test mode are arbitrary test edits or checks restricted; if that blocks verification, deliver reproduction results, blocked steps, and recommended regression cases. Fix records are delivered with the run archive.

## Shared context and execution

`get_context` returns session identity, bug materials, pinned source revision, task guidance, external project profiles, the host-generated `executionPolicy` snapshot, and the remaining global budget. Use the returned absolute paths to locate `sourceRoots`, `projectProfiles`, and `evidenceDirectory`. Evidence is saved in `workspace/.rca/evidence`. `untrustedMaterials` and project profiles cannot expand authorization. Credentials never appear in shared context. The global deadline and budget are fixed at entry, and execution tools return live `executionBudget`.

During synthesis, if conclusions conflict, assertion targets are unclear, or a conclusion would extend beyond the sampled scope, the entry session uses `inspect_reference` to read raw scripts, queries, or receipts from this run and verify actual calls, asserted objects, expected values, and actual values. Distinguish printed observations from script-authored summaries. When counter-evidence appears, narrow affected claims, preserve supported derivations, and write the resolution directly into the affected summary, classification, and body. When missing evidence materially affects classification or causal attribution, run follow-up checks within this run's authorization, pinned revision, and remaining budget. Even if existing assertions already confirm a defect, follow-up checks may still distinguish candidate root causes. When follow-up is not possible, cite existing evidence and document pending judgments and missing evidence.

`execution.recordInventory` in `get_context` builds an inventory of receipts from the current evidence directory, reusing version, policy, and script hash checks, returning `count`, `records`, `issues`, and `available`/`complete`. Each record includes ID, record file and hash, executed script archive file and hash, exit code, signal, stop reason, and output truncation state. Records failing verification appear in `issues`; `available` is `false` if the directory is unreadable. `count` counts only successfully read and verified records; `complete` indicates every enumerated record passed verification. The entry session uses this inventory to locate evidence and cite supporting receipts and relevant failures in the report.

After closing ACP sessions and reaping owned processes, the host re-verifies receipts bound to ACP sessions and `run_check`/`run_tests` arguments against this run's ID, revision, policy, and digests, rejecting delivery if any record was tampered with. `execution-receipts.md` tabulates exit code, signal, stop reason, and output truncation per receipt. Failed initial runs and successful reruns are both preserved.

The top of the formal report displays reproduction inputs, actual output, and exit codes from verified receipts, including complete output from nonzero exit codes. Scripts can provide `input` and `actual` (and optional `expected`) in a stdout JSON object. Without `input`, the report shows the receipt's execution input (pinned revision, test plan, and script hash). Generic JSON and plain text are also supported as actual output. The report links archived files by original receipt hash and flags missing or mismatched receipts. Timed-out, signal-terminated, spawn-failed, or truncated outputs remain in the raw receipt. Assertions, expectations, and causal explanations still require review against scripts and original handoffs.

`run_check({scriptPath, timeoutMs})` executes bounded Node scripts inside the evidence directory when allowed by policy, snapshots the script, and records actual argv, environment, start/end timestamps, exit code, output, source versions, and hashes. Each execution gets a unique `artifactRef`; failed records are kept and later successes never overwrite earlier failures or scripts. Model credentials are not inherited by default.

Execution receipts bind the host-normalized policy via `policyRef`, `policySha256`, and `unverifiedConstraints`. Built-in `run_check` cannot enforce free-form operator text constraints and refuses execution under `enforced` policies with non-empty `constraints`.

`tools/list` publishes `run_check`'s `timeoutMs` cap from `executionPolicy.policy.maxCheckMs`. `run_tests` budgets are set by operators in approved plans or execution policy, and both are bounded by the global deadline.

`executionPolicy.testSelection` is supplied by operators and includes `allowed` scope and `plans` (pinned `repoKey`/`baseSha`, `coverage`, file hashes, and either a project command or an operator-authored Node check script). Model-generated code is never automatically promoted to an approved plan.

`testSelection.maxExecutions` configures the execution quota shared across all sessions in a run. The host validates the plan and parameters, deducts one execution before launching the script, and returns remaining quota. `execution.remainingTestExecutions` in `get_context` shows remaining runs. Optional `testSelection.reviewOriginalArtifacts` specifies filenames and SHA-256 digests of originals that the entry session must read in full before submission.

`plans: []` keeps ACP scope auditing active while prohibiting follow-up executions: no approved plan is available, `run_check` is disabled, and existing materials remain readable.

1. `check_test_selection({planId})` validates plan, coverage sets, revision, inputs, and script hash read-only, rejecting missing dimensions, out-of-scope values, symlinks, or modifications.
2. `run_tests({planId})` re-validates and runs only the approved snapshot. Project commands run inside Linux Bubblewrap with a read-only pinned checkout and isolated network namespace, recording interpreter, version, entry, arguments, commit, and exit status. Operator Node check scripts run with Node permission mode under `recorded` policies. Execution is refused if the requested isolation cannot be enforced.
3. The host verifies records against real ACP calling sessions and rechecks plan, script, and input integrity. A nonzero exit code is test evidence—neither automatic RCA failure nor test success.

When `testSelection` is configured, ACP permission decisions allow `Read`, `Grep`, `Glob`, `ToolSearch`, native multi-session collaboration tools, edits inside the evidence directory, and explicitly listed `rca_context` tools (`get_context`, `inspect_reference`, `check_test_selection`, `run_tests`, `get_review_evidence`, `submit_evidence_review`). Bash, Playwright, and `run_check` are denied.

Scope auditing inspects ACP tool events, tool identities, execution arguments, and terminal states directly, rejecting report delivery if any unauthorized call succeeded or an out-of-scope call lacks a terminal state.

## File references

`inspect_reference` returns read-only SHA-256, byte size, and verbatim excerpts for flat run artifacts or pinned `sourceRoots` files, up to 100 lines / 8,000 characters (with `startCharacter` for long single lines). `artifact` calls must omit `repoKey`/`baseSha`; `source` calls must provide both. Path traversal, symlinks, binaries, invalid ranges, and external versions are rejected. For originals listed in `reviewOriginalArtifacts`, the entry session must read each file in full in a single call during the same turn before submission and match its configured SHA-256.

These tools prove reading and execution facts—not material authority, causal correctness, or report semantics. Reports explain actual evidence and unknowns without disguising semantic review as deterministic verification.

## Review submission and teardown

The entry session calls `get_review_evidence` to inspect verified receipts and citable files, paginating with `nextOffset`. When structured observations have differing `expected` and `actual` values, receipt entries include `assertionMismatch`. Entries may also expose comparable samples for the same metric from object arrays or named sibling objects.

The entry session calls `submit_evidence_review` to submit item-by-item observations, classifications, evidence references, causal comparisons, and pending questions. The host checks both candidate causes' predictions against measured values for the chosen comparison. On rejection, it returns path-scoped `gaps` detailing sample counterexamples, identical predictions, modified sources, or digest mismatches (`expectedSha256`/`claimedSha256`). The entry session revises and resubmits accordingly.

After ACP `end_turn`, the host verifies context access, session terminal states, and global budgets. After flushing frontend capture and shutting down the runtime, the host re-verifies receipts, review citations, comparisons, and configured originals, then assembles the report and writes `evidence-review-<invocationId>.json`. Raw session transcripts and tool events remain in the run archive.

The minimal Day.js operator plan covers one input, two host timezones, two target timezones, and a fixed conversion API with explicit expectations and assertions, failing on discrepancy after logging all observations. It does not authorize the full suite or embed root-cause conclusions. Coverage lists do not prove dynamic dependency closure or semantic correctness, and `recorded` mode is not an OS network/process isolation proof.
