# Blind Evaluations of Public Bugs

Build from the repository root with Node.js 24, then explicitly run `eval:blind`. Set `BUG_RCA_AGENT` or the intake field `agent` to the installed acpx agent. The local execution environment provides authentication. Optional overrides include `BUG_RCA_ACP_AGENT_COMMAND` (JSON argv) and `BUG_RCA_MODEL` or intake `model`. The default deadline is 12 minutes. The entry session can use native collaboration and submits the evidence review. The three rounds can run independently in parallel. Elapsed time includes model responses and waits. Offline tests check the order of sealing and scoring.

```powershell
npm run build
npm run eval:blind -- run <intake.json> <new-round-dir>
npm run eval:blind -- seal <round-dir>
npm run eval:blind -- score <round-dir> <key.json> [--review <review.json>]
npm run eval:blind -- summary <batch-dir> [--report-only]
```

The intake supplies `bugSnapshot`, `repository`, and the source repository path `source`. Two execution modes are supported:

- **Node `--permission` mode**: supplies `files` (Git blobs copied from `repository.baseSha`) and a reproduction script `probe` (run under `node --permission`). Node permission mode restricts filesystem/child-process APIs inside Node, not OS network/process namespaces.
- **Linux `commandPlan` mode (`bubblewrap`)**: sets `"commandPlan": true`, `projectPath` (e.g. `"/usr/bin"`), and optional `maxCheckMs`. The CLI creates an offline checkout at `repository.baseSha` (e.g. an affected upstream tag plus a `.ci/`-only overlay containing `.ci/project.json`, `.ci/prepare.py`, `.ci/test.py`, and `.ci/rca-plans.json`), stages regular-file `mounts` into the checkout, loads the hashed policy via `loadProjectTestPolicy`, and runs the entry script under `/usr/bin/bwrap` (`isolatedProject`) on Linux/WSL2 with `--unshare-all` and `--clearenv`.
- **Candidate file lists**: In both modes, `files` in `.ci/rca-plans.json` or `intake.json` is an operator hash-bound inventory for the approved execution plan; source exploration within the pinned checkout is governed by scoped read-only rules and recorded in receipts/reports.

Both sides record deterministic, code-point sorted, chunked SHA-256 mount manifests (`affected-mounts.manifest.json` during `run` and `scores/<scoreId>-fixed-mounts.manifest.json` during `score`), and verify post-execution mount integrity (`unchanged`). Diffing both manifests computes `targetChanged` vs `nonTargetChanged` files and `controlScope` (`single_patch`, `module_isolated`, or `release_upgrade`) so multi-dependency version upgrades (such as release trains) are explicitly distinguished from isolated single-module fixes.

After a successful investigation, `seal` records `reportSha256`, `inputSha256`, `versionSha256`, `affectedMountManifestSha256`, `evidenceIndexSha256`, and `receiptCount` in `seal.json`. Scoring verifies the seal before reading `key.json` and calls the core `verifyReceiptRecord` validator (`packages/core/src/services/runtime/execution-evidence.cjs`) without silently skipping policy/source/runtime checks. Every control execution persists an immutable raw control receipt (`scores/<scoreId>-control.record.json`) **before** pass/fail or JSON-parse assertions so failed control runs remain inspectable. Reproduction also evaluates `behaviorCheck` to reject version-only differences (while supporting declarative field assertions).

### Human Confirmation & Status Separation (`--review`, `summary`)

- `key.json` holds the technical rubric (`verdict`: `pass` / `partial` / `fail`, `reviewStatus`: `pending_human` / `rejected`, verbatim `excerpt`, `reason`, `patch`). Self-attested `reviewStatus: "confirmed"` inside `key.json` without `--review` is rejected.
- Passing `--review <review.json>` binds an explicit non-agent `reviewer`, ISO `reviewedAt`, `analysisId`, `reportSha256`, `keySha256`, `decision` (`confirmed` / `rejected`), `verdict`, `reason`, and matching `patch`, and archives an immutable copy to `reviews/<scoreId>.review.json`. Because this local CLI lacks an external identity provider, the review record is explicitly labeled `trustBoundary: "local-unauthenticated-record"`. Any edit to `report.md` or `key.json` invalidates prior reviews.
- `score.json` records `scorerVersion` (`trackedDiffSha256`, `cliSha256`, `libSha256`, `coreEvidenceSha256`, `node`) and forms a verifiable history chain (`scores/<scoreId>.score.json`, preserving first-time legacy `score.json` migrations verbatim in `scores/legacy-*.score.json`). Historical real archives are strictly read-only and are never mutated or re-scored in place.
- `score` and `summary` share `evaluateRoundStatus` (`cases/blind-evals/lib.cjs`), separating `investigationStatus`, `executionStatus` (`zero_receipts` vs `executed`), `reproductionStatus`, `evidenceStatus`, `technicalRootCause`, `rootCauseReviewStatus`, `effectiveRootCause`, and `officialPass`. Legacy scores lacking structured confirmation default conservatively to `pending_human`. `summary <batch>` reads optional `batch-meta.json` (`eligible` / `superseded` / `disqualified`), reports first-attempt vs rerun counts, and exits nonzero unless every eligible round achieves `officialPass === true` (use `--report-only` for non-gating inspection). Also note that captured ACP flow replay bundles (`archive/replay/`) verify the host-bound entry session and tool categories, whereas sub-investigations delegated inside native agent collaboration may only appear in entry handoff summaries.

Run `npm run eval:blind -- summary <batch-dir>` to summarize round status, scores, duration, and errors. See the first batch's [intake files](batch-20261208/intake) and [scoring keys](batch-20261208/keys). Prepare the pinned versions listed in the [batch inventory](batch-20261208/README.md), then pass the intake and scoring files to the respective commands.

### Trust boundary and isolation limits

- The built-in `eval:blind` runner invokes the ACP coding agent directly on the host (`runLocalAcp`) rather than inside a network-isolated Docker container. `node --permission` restricts only the reproduction probe script, and Linux `bwrap --unshare-all` restricts only the command-plan test subprocess; read-only and offline rules on the host agent are recorded policy constraints rather than OS-enforced isolation.
- Because `intake.json`, `keys/`, and `artifacts/` reside under the same local repository tree, this CLI is intended for **public workflow calibration and reproducible regression checks**, not strict leakage-proof holdout benchmarking.
- For strict leakage-proof holdout evaluations, run the ACP agent itself inside an offline container with answer keys, fixed controls, and upstream fix history excluded from the container filesystem and network.

## Rescore a sealed historical round

Use the scorer from the source revision or source snapshot used when the round was sealed. `seal.json` records the report hash and seal time. Use the batch's run records or saved source snapshot to identify the matching scorer. In a separate local copy of that source, place a copy of the round, its original scoring key, and its pinned control inputs under that copy's repository root. Retain the relative paths used by the key. From that root, run `npm run eval:blind -- score <round-dir> <key.json>` with Node.js 24. Preserve the sealed report and its excerpts byte for byte.
