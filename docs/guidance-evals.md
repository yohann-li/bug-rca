# Investigation Guidance Evals

Packets come from synthetic scenarios. Operators provide only the packet and its materials to the answering session, keeping the grader and answer keys outside session read access. `answer` in each packet is a JSON Schema for grading. Standard cases deliver the UTF-8 JSON root object directly; multi-session review cases have the grader extract answers from host-saved review entries.

| Case ID | What is graded |
| --- | --- |
| `regression` | Runs the same declarative strict-equality assertions on real buggy and fixed functions; checks boundary failure, post-fix pass, and both-side controls. |
| `observation` | Compares distinct call paths returning the same HTTP 403, judging execution, observation, and defect classification against applicable expectations. |
| `observation-holdout` | Distinguishes target program errors, pre-launch blocks, and unexecuted tests in a local document-conversion scenario. |
| `review-funded` | Checks approved follow-up execution, cross-session shared quota, and actual receipts, then checks entry-session review of originals, scope, and citations. |
| `review-blocked` | Checks original reading, scope narrowing, and pending root cause in the zero-quota variant. |
| `review-holdout-funded`, `review-holdout-blocked` | Confirms screening results with different samples, observation windows, and candidate causes. |
| `persistence` | Distinguishes accepted writes, cache hits, independent visibility, and durable storage. |
| `historical-gate` | Separately judges current test coverage, historical gate execution, and process causes. |

## Local commands

Run from the repository root with Node.js 24. The PowerShell commands below keep output inside local `artifacts/`.

```powershell
npm run eval:guidance -- list
node cases/guidance-evals/cli.cjs packet regression > artifacts/regression-packet.json
node cases/guidance-evals/cli.cjs grade regression artifacts/answer.json
node cases/guidance-evals/cli.cjs grade review-funded artifacts/review-answer.json artifacts/model-review.jsonl
node cases/guidance-evals/cli.cjs compare artifacts/before-score.json artifacts/after-score.json
```

`grade` outputs the packet hash, schema error paths, behavior scores, and overall result. When field formatting prevents grading a behavior check, that item is `null` while remaining checks are still graded. Approved execution, shared execution quota, original reading, and receipt review are scored independently. Denied requests remain in logs; actual approved runs consume the shared quota. Strict pass requires both schema and all behavior checks to pass (exit code 0); failure exits 1; argument or file errors exit 2.

`compare` reads results for the same case, packet hash, and rubric items, reporting schema changes, behavior regressions/improvements, and transitions between gradable and ungradable items. Redirect output to keep per-run scores. Coding cases accept declarative assertions evaluated by the grader process against built-in local functions.

Multi-session cases write packet `materials` as files inside that run's evidence directory. The screening approved plan is `isolate-dispatch`, and the holdout plan is `isolate-enqueue`. Both scripts load `probe.cjs` from the pinned source directory, and the host verifies receipts against the pinned repo, file, and script hash. Both arms let the model decide how to split work and when to run follow-up checks. Funded cases set `testSelection.maxExecutions` to 1 (shared globally and deducted before launch); blocked cases provide an empty plan list and zero quota. Grading reads the run's raw `model-<invocationId>.jsonl` to verify original reads, executions, and receipts.

## Paired runs

Each entry session starts directly in `workspace` containing the pinned source and locates absolute source and evidence paths via shared context. Production task documents in `prompt.ts` describe investigation requirements only, while tool names and calling conventions come from registered `rca_context` MCP tool definitions. Tool behavior differences in paired experiments are outlined below.

Both arms share the same production guidance, evidence tools, and grading rules. Arm A prompts reading originals with `inspect_reference` before checking evidence with `get_review_evidence`; Arm B prompts inspecting receipts and material references via `get_review_evidence`. Both submit review entries via `submit_evidence_review` with `observation`, `causality`, and `references` citing material files and actual execution receipts.

The eval sets `testSelection.reviewOriginalArtifacts` to pin the original probe and run record, requiring the entry session to read both in full via `inspect_reference`. The host checks reads by entry session, turn, and SHA-256 and re-verifies originals on delivery. Each original must be readable in a single `inspect_reference` call (at most 100 lines and 8,000 characters).

`assertedObject` comes from the original probe's assertion statement, observation values and sample scopes come from the original run record, and comparison metrics selected from the follow-up receipt back causal predictions and cite that receipt.

`get_context` also returns the current session identity. The selected agent controls native collaboration autonomously while sharing global tool and test budgets.

The entry session calls `get_review_evidence` to obtain citable original files, verified receipts, and the run-specific `comparisonId`. When submitting `compared`, it fills one row per sample in receipt order under that sample's preconditions, stating `causeMechanism` / `alternativeMechanism` before `expected` / `alternativeExpected`, and re-checks both predictions after fixing any submission gaps.

The host binds evidence, verifies `expected` against measured values, and checks that the two predictions differ on at least one sample. The grader checks comparison conditions, metrics, and alternative predictions in approved receipts under the original rubric. When evidence is insufficient, submit `pending` with the missing evidence stated.

Set `agent` or `BUG_RCA_AGENT` to a managed agent. The agent manages its own authentication and default model. Optional overrides include `model`, `BUG_RCA_MODEL` and `BUG_RCA_ACP_AGENT_COMMAND` (a JSON argument array). Keep credentials out of arguments.

Use `runtime: "docker"` on the Docker runner with a digest-pinned agent image, or `runtime: "local-process"` only in the offline evaluation harness on a trusted machine with Node.js 24, npm and registry access. The maximum timeout is 20 minutes for Docker and 30 minutes locally. Use an agent and environment that enforce the requested execution restrictions.

```powershell
npm run build --workspace @bug-rca/core
npm run eval:guidance -- pair-source screen artifacts/screen-source-input
npm run eval:guidance -- pair-smoke artifacts/screen-settings.json artifacts/screen-smoke
npm run eval:guidance -- pair artifacts/screen-settings.json artifacts/screen-results
npm run eval:guidance -- pair-source holdout artifacts/holdout-source-input
npm run eval:guidance -- pair artifacts/holdout-settings.json artifacts/holdout-results
```

`pair-source` emits the `probe.cjs` for each stage. Operators prepare a single-commit local Git bundle per stage whose sole ref is `refs/heads/rca-base` with exact generated UTF-8 bytes. The harness verifies the commit, tree, and file before connecting remotely. Example settings are shown below (`bundle` may be relative to the settings file; all output directories must be new):

`pair-smoke` runs Arm B once on the first configured case, saving real ACP delivery and grades to verify the pipeline before full pairing. Local runs also write auto-captured replay bundles to that run's `replay/` directory.

```json
{
  "cases": ["review-funded", "review-blocked"],
  "repetitions": 3,
  "timeoutMs": 240000,
  "maxToolCalls": 60,
  "runtime": "docker",
  "agent": "<managed agent name>",
  "bundle": "review-source.bundle",
  "baseSha": "<40-char pinned Git commit>",
  "image": "<existing remote image>@sha256:<64-char image digest>"
}
```

Holdout settings replace `cases` with `review-holdout-funded` and `review-holdout-blocked` and point to the matching bundle and commit. Each pair alternates order using fresh sandboxes and ACP sessions, preserving extracted `answer.json`, host reports, raw diagnostics, evidence files, and grades. `summary.json` records per-case regressions/improvements, ACP invocation counts, durations, and service-reported token usage (unavailable tokens are null; partial coverage records actual counts and coverage).

The summary reports token usage when the adapter supplies it. HTTP request counts are unavailable.
