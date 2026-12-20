# External Project Profiles

Callers explicitly pass `executionPolicy` in `analyze` input, with required `enforcement` (`recorded` or `enforced`) and `maxCheckMs`, and optional `constraints` and `testSelection`. `executionPolicy.constraints` is configured per case: production investigations may omit it or pass `[]` to allow network access and dependency changes, while offline benchmarks should explicitly list constraints forbidding network access or new installs. Dependency preparation should primarily happen in repository setup scripts, with package caches isolated per run. Place approved test scope in `testSelection.allowed`. The host validates input strictly, generates `schemaVersion: 1`, normalizes omitted `constraints` to `[]`, and computes `sha256` and `policyRef` as the shared runtime context for the run.

Under `recorded` mode, investigation sessions follow operator instructions and execution tools write the snapshot into `unverifiedConstraints` on receipts so reviewers can identify unenforced constraints. Under `enforced` mode, the runner must enforce constraints: built-in `run_check` refuses execution when `constraints` is non-empty, and `run_tests` always refuses execution in `enforced` mode.

When `BUG_RCA_PROJECT_PROFILES_DIR` is set in `createAnalyzer`, the library reads profiles from `<repoKey>/` under that directory and validates against the pinned source SHA. Project profiles are caller configuration independent of the analyzed repository; relative paths resolve against the caller's working directory.

## Content boundaries

- `AGENTS.md`: repository layout, build, test, environment, and operational constraints.
- `references/`: sourced, version-scoped project knowledge.
- `profile.json`: `schemaVersion`, `repoKey`, `version`, `reviewedAt`, optional `expiresAt`, applicable `commits`, maintenance `sources`, and each file's `path`/`sha256`.

Per-bug symptoms, expectations, reproduction inputs, runtime environment, and investigation boundaries remain in case materials. Root causes, historical escape assessments, and fixes belong to the run report and are never written back into profiles automatically. Models may suggest profile updates, which operators publish only after verifying sources, applicable commits, version bump, and file hashes. `sources` are maintenance references and never trigger network fetches or automatic upstream verification.

Project-specific details are kept out of generic task guidance, which retains only evidence judgment and investigation methodology. Day.js test entry points and CI path notes live in its profile, while Node 24 / UTC / London per-run boundaries remain in the case; the profile contains no answers for DAYJS-1260.

The second public profile, `project-profiles/ms/`, corresponds to `cases/ms-129.json` pinned at baseline `2.1.2` (without claiming the reporter confirmed that version). Its CommonJS entry point has zero runtime dependencies and can be verified with built-in Node modules; missing dev test tools are reported honestly as unexecuted. Run-specific inputs, short observation caps, and prohibited expansions remain in the case file without embedding root-cause answers.

## Loading and pinning

Profiles load once per run after repository pinning and before sandbox startup. Content is supplied only when the commit list matches and the profile is unexpired; missing, inapplicable, or expired states are recorded as `missing`, `not_applicable`, or `expired` with explicit notice that no project-specific instructions apply (never borrowing profiles from other commits). A missing configured root directory, missing manifest in an existing profile, hash mismatch, or unsafe path blocks startup with actionable guidance.

Content must be UTF-8, up to 64 KiB per file, up to 8 Markdown files in the manifest, up to 128 KiB combined content and manifest, and up to 160 KiB for the JSON-serialized snapshot. Path traversal, symlinks, and hard links are rejected. A registered `AGENTS.md` is required, and reference files load only via the manifest. Files use LF line endings (enforced by `.gitattributes`); update SHA-256 digests and profile version whenever content changes. Snapshot hashes cover the raw manifest and full file contents rather than just the directory name.

The host saves the snapshot as run evidence `project-profiles.json`. The entry session receives the same snapshot, writes files and an index in the invocation runtime directory, and exposes version, hash, and Read paths via `projectProfiles` in `get_context`, separate from `untrustedMaterials`. Neither `AGENTS.md` is injected into target source trees nor is the six-line startup prompt altered.

Every task-specific guidance document includes the shared scope and evidence-boundary rules. Handoffs provide the shared context entry point so receiving sessions check `executionPolicy`, pinned versions, and remaining budget; scripts and test matrices described in project profiles never expand authorization. Budgets come from `executionBudget` returned by `get_context` and execution/submission tools rather than manual recalculation or resetting timers for new sessions. See [Investigation and execution policy](investigation-tools.md) for receipt archival and citations.

Deliverables and formal reports that use a profile must cite `repoKey`, `version`, `sha256`, and the relevant files. Synthesis checks those citations, out-of-scope execution, and overbroad universal/exclusion claims: failing to reproduce in a limited environment does not prove impossibility everywhere, and passing limited tests does not prove exhaustive impact. Out-of-scope actions must be disclosed honestly while keeping raw records intact. These are behavioral requirements for native sessions—not a semantic command interceptor—and actual compliance still requires reviewing the run.

Editing profiles on disk never mutates snapshots of already-started runs, and historical runs do not re-read newer profiles. Native runs also write `project-profiles-<invocationId>.json` to correlate identity and materials.

## Actual read evidence

Delivering materials via `get_context` proves availability, not reading. The runner captures real session ID, turn ID, tool call ID, file, snapshot hash, and `offset`/`limit` from successful ACP `Read` events, writing `project-profile-reads-<invocationId>.json` alongside raw reads and messages.

An empty array means no corresponding successful `Read` was observed, not proof that no other read occurred. Failed reads are excluded, and reads are not deduplicated by text. Reads with `offset`/`limit` prove only that partial request, not full reading or comprehension. Commands like Bash `cat` are not guessed as reads. This mechanism does not alter native identities, orchestration, budgets, or report evidence gates, nor is it an OS file sandbox.

## Verification coverage

Offline regressions cover file and version validation, empty and rejection paths, pipeline snapshot archival, acpx entry material assembly, native success/failure `Read` receipts, and real Node stdio `get_context`. Model quality and instruction adherence require real controlled experiments across distinct projects and bugs.

Read receipt `schemaVersion=2` associates `sessionId`, `turnId`, and `toolCallId` with each ACP read. Historical receipts remain unchanged.
