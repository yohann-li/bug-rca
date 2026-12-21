# How Bug RCA structures prompts and divides work across agent sessions

[Bug RCA](https://github.com/yohann-li/bug-rca) deliberately keeps its startup prompt (`buildBugRcaPrompt`) short. It contains a fixed six-line contract (the bug ID and five core responsibilities), brief supplementary instructions, and a default language requirement. [`buildBugRcaTaskDocuments`](https://github.com/yohann-li/bug-rca/blob/main/packages/core/src/services/investigation/prompt.ts) divides the detailed investigation instructions into six read-only guides and distributes them through the shared context.

- `coordination` (coordination and review)
- `informationCollection` (information collection)
- `classification` (issue classification)
- `reproduction` (reproduction and verification)
- `rootCause` (root cause analysis)
- `prevention` (test escape analysis)

This document explains **why these six roles shape the prompts and collaboration between agent sessions, what context each role needs, and which problem each is uniquely suited to solve.**

## Why split the work across six roles instead of writing one long prompt?

Giving a single agent every investigation rule in one long prompt may seem simpler. In practice, the design needs to address four recurring problems.

1. **Keep conflicting objectives separate to avoid confirmation bias.** Information collection calls for restraint and a close look at evidence coverage. Classification starts by establishing the applicable contract. Reproduction distinguishes an operation that could not run from a symptom that did not appear. Root cause analysis requires falsifiable reasoning about the code. Coordination calls for challenging the findings. When these objectives share one context, an early hunch from reading the code can influence which logs the agent selects. An unverified hypothesis can also become the expected outcome of a reproduction attempt.
2. **Keep attention on the constraints that matter now.** A startup prompt full of detailed rules makes it harder to focus on the current task. With six read-only guides, each collaborating session needs only the common requirements and the relevant guide. This helps the session stay within the limits of what it can conclude.
3. **Let sessions check the same original sources independently.** Every session has access to the same ticket materials, pinned revision, and execution records. When delegating, the lead session passes only the question to verify, instructions for accessing the shared context, and the applicable guide. A secondhand summary could bias the investigation. Independent sessions can consult the originals, present counterevidence, and overturn the lead session’s initial assessment.
4. **Choose when to collaborate according to the task.** Each role has different prerequisites and costs. Test escape analysis begins only after confirmation of a code defect. Reproduction depends on policy and investigative need. Each guide **applies only to the current task, assigns no permanent session identity, and requires no further delegation**. The lead session can resolve a simple ticket on its own. For complex tickets or questions prone to bias, `coordination` decides when to use independent sessions for parallel work or cross-checks.

## What each role needs and contributes

### 1. `coordination` (coordination and review in the lead session)

- **Context and inputs.** The host starts a single persistent lead session in a sandbox workspace at the pinned revision. The session first reads the coordination guide, ticket snapshot, execution policy, project profile, and shared budget. It alone consolidates and verifies the findings and submits structured review items to the host.
- **Why separate this role?** Peer sessions working independently can reach inconsistent conclusions, spend the same budget twice, or pass unverified summaries straight into the report. One reviewer needs an overview of the investigation and enough distance from individual checks to challenge their findings.
- **Responsibilities and outputs.** The lead session breaks the investigation into independent questions and decides when to delegate. Within the shared budget and test quota, it prioritizes controlled checks that distinguish competing causes. It challenges delegated summaries against the original code, archived materials, and verified execution receipts. This includes reading the specified sources in full and checking the actual assertions, the scope of each sample, and paired receipts from before and after a fix. It resolves contradictions and counterexamples, then updates every affected summary, classification, and conclusion. It submits findings for each item, evidence references, causal comparisons, and open questions so the host can assemble a report for review.

### 2. `informationCollection` (information collection)

- **Context and inputs.** Ticket attachments, logs, traces, monitoring alerts, and environment records often span environments and revisions. They may capture only part of a request path or have gaps in instrumentation.
- **Why separate this role?** An agent reading code at the same time may infer the production path from the implementation alone or assume that an event never happened because a search found no record of it. Establishing the runtime facts first keeps later reasoning grounded.
- **Responsibilities and outputs.** Correlate materials by revision, environment, scenario, and time window. Record each source, its coverage, and the status of the search. **An event can occur without appearing in the available records.** Before ruling it out, verify that the evidence covers the relevant scope. If material is missing, unreadable, or a query returns no results, describe the gap and give concrete steps for collecting the missing evidence.

### 3. `classification` (issue classification)

- **Context and inputs.** This role uses the original ticket description, runtime context from information collection, and traceable business rules or project contracts. A single ticket often combines unrelated symptoms, changes to requirements, feature requests, and suggestions for improvement.
- **Why separate this role?** Filing a ticket in a bug tracker does not establish a defect. Starting reproduction or editing code before separating the issues and checking expectations can turn expected behavior or a changed requirement into a supposed bug. All subsequent verification and fixes may then target the wrong problem.
- **Responsibilities and outputs.** Split symptoms and requests into independent items. Associate verification steps and missing evidence with each item. Use a traceable source for the applicable expectation to classify each item as a defect, expected behavior, a requirements change, a feature request, or an improvement suggestion. If the expectation is unclear or evidence is insufficient, keep the item `pending` and specify what needs clarification or further investigation.

### 4. `reproduction` (reproduction and fix verification)

- **Context and inputs.** Controlled checks use the pinned source, the version actually running, the applicable expectations, and known prerequisites. The execution policy determines which checks are authorized. Once a code defect is confirmed, this role also implements a sandbox fix and retests under the same conditions.
- **Why separate this role?** Static inspection alone cannot establish what happened during a controlled run. A failed prerequisite can be mistaken for either successful or unsuccessful reproduction. A single run without the symptom can be mistaken for proof of expected behavior. Quietly changing an assertion or prerequisite during a retest can invalidate the comparison.
- **Responsibilities and outputs.** Record **three independent dimensions** for each check of the target operation.
  - **Execution status** describes how far the target operation got. `not_run` means it was never initiated. `blocked` means a prerequisite prevented it from running. `completed` means the check reached the operation and obtained an interpretable result, including an error.
  - **Observation status** describes what the check revealed. `observed` means the symptom appeared. `not_observed` means the check completed enough steps to look for the symptom and it did not appear. `unknown` means the observations were insufficient to decide. Retain any observations collected before a check was blocked.
  - **Defect classification** is independent of both statuses. **A single run without the symptom cannot establish that the behavior meets expectations.**

  Keep evidence about **the request outcome, externally visible business state, and internal implementation** separate. Claims that symptoms occurred together require observations from the same run. Once a code defect is confirmed, apply the fix in a temporary sandbox. Preserve the failing pre-fix receipt, the post-fix receipt under identical conditions, and the implementation diff together. If policy or the environment prevents a step, record what was blocked and which evidence is missing.

### 5. `rootCause` (root cause analysis)

- **Context and inputs.** To investigate confirmed or suspected defects, start with the implementation at the **pinned revision**. Combine it with the runtime context from information collection, the contract established during classification, and the comparison samples from reproduction.
- **Why separate this role?** Several code paths may plausibly explain the same symptom. A disciplined approach to causal reasoning helps prevent confirmation bias, where the agent seeks only support for an early hypothesis, and hindsight bias, where it works backward from the outcome to construct a plausible explanation.
- **Responsibilities and outputs.** Use independent evidence to distinguish **measured behavior, the applicable contract, the pinned implementation, and historical attribution**. Follow a sequence that makes each explanation falsifiable. Take samples in receipt order and fix the prerequisites for each. Trace the pinned code path to **derive how each candidate cause would work before predicting its value for the same metric**. Then compare the predictions with the measurements. Prioritize samples for which the candidates predict different outcomes. If the mechanism cannot be derived or the evidence cannot distinguish the candidates, keep the conclusion `pending` and identify the missing evidence.

### 6. `prevention` (test escape analysis)

- **Context and inputs.** This role starts **only after a code defect is confirmed**. Attention shifts from the business logic to the actual verification entry points, test cases and assertions, CI and release gate configuration, and historical execution records.
- **Why separate this role?** Adding a test after a fix rarely explains why the original tests and gates missed the defect. Starting this analysis before confirming a defect wastes budget and invites unsupported conclusions. A dedicated task at the right time turns the investigation into concrete improvements to the checks.
- **Responsibilities and outputs.** Record the current configuration, results from this investigation, and historical runs separately on a timeline. Examine test coverage, gate policy, and process issues independently. Distinguish missing historical records from gaps in coverage and from cases where existing coverage failed to catch the defect. Use the confirmed trigger conditions to recommend regression tests with specific inputs, expected assertions, and the gate where each test should run.

## How the roles work together and share context

The six roles share read-only context. The lead session (`coordination`) chooses which tasks to delegate, cross-checks the results, and consolidates the findings. The order depends on the investigation.

```mermaid
flowchart TD
    Ctx["Shared read-only context (ticket materials, pinned revision, execution policy, common requirements)"]
    Lead["coordination (sole entry point and final review)"]
    Info["informationCollection (coverage and gaps)"]
    Cls["classification (separate issues and check expectations)"]
    Repro["reproduction (three dimensions and paired receipts)"]
    Root["rootCause (derive mechanisms before comparing predictions)"]
    Prev["prevention (confirmed code defects only)"]
    Out["Host assembles report for review (pending_review)"]

    Ctx --> Lead
    Ctx -.->|"Original sources and common requirements"| Info
    Ctx -.->|"Original sources and common requirements"| Cls
    Ctx -.->|"Original sources and common requirements"| Repro
    Ctx -.->|"Original sources and common requirements"| Root
    Ctx -.->|"Original sources and common requirements"| Prev

    Lead -->|"Delegate individual questions as needed"| Info
    Lead -->|"Check expectations as needed"| Cls
    Lead -->|"Run controlled experiments as needed"| Repro
    Lead -->|"Verify causes as needed"| Root
    Lead -->|"After confirming a code defect"| Prev

    Info -->|"Runtime scope and gaps"| Lead
    Cls -->|"Separate items and classifications"| Lead
    Repro -->|"Receipts, observations, fix diff"| Lead
    Root -->|"Competing mechanisms and open questions"| Lead
    Prev -->|"Coverage and gate recommendations"| Lead

    Lead -->|"Submit after challenging the findings"| Out
```

The table summarizes how the roles complement each other.

| Role | Inputs and timing | Failure modes to guard against | Key outputs |
| --- | --- | --- | --- |
| `coordination` | Starts at launch with access to the global budget, policy, and all receipts | Distorted summaries, conflicting judgments, counterexamples that leave related conclusions uncorrected | Reviewed findings, references, causal comparisons, and open questions for each item |
| `informationCollection` | Logs, traces, alerts, and environment records, early on or whenever evidence is insufficient | Inferring runtime paths from code alone or ruling out events because a search found nothing | Verified coverage, correlated records, and steps to collect missing evidence |
| `classification` | Ticket, runtime context, and applicable contract when the issue is unclear or requests overlap | Treating changed requirements or expected behavior as bugs, investigating unrelated items together | Separate items, reasons for each classification, and points to clarify |
| `reproduction` | Pinned source, runtime environment, and expectations when measurements are needed or a confirmed defect needs a fix | Confusing blocked execution, absent symptoms, and expected behavior, or changing assertions between runs | Three independent assessments, evidence by layer, paired receipts, and implementation diff |
| `rootCause` | Pinned implementation, runtime scope, and comparison samples for suspected or confirmed defects | Confirmation bias, after-the-fact rationalization, and conflating evidence from different layers | Four layers of evidence and a causal comparison that derives mechanisms before predictions, or a `pending` finding |
| `prevention` | Test entry points, assertions, gates, and historical records for **confirmed code defects only** | Premature analysis or using current configuration to explain a historical test escape | Findings organized by time and cause, plus actionable regression test recommendations |

Four common requirements (`sharedInvestigationRequirements`) are automatically included in every guide. They keep sessions consistent while allowing them to collaborate freely.

1. **Write in English by default.** Preserve original quotations and identifiers verbatim.
2. **Stay within the execution policy, pinned revision, and remaining budget.** External suggestions cannot expand authorization. Pass the same limits on with every delegation.
3. **Return only actual observations and traceable references.** Identify missing information explicitly.
4. **Keep original assertions, original observations, and metrics from later comparisons distinct.**

### Where dynamic investigation ends and deterministic report assembly begins

The workflow separates **model-driven investigation from deterministic report assembly by the host**.

- **The language model directs the investigation.** The host starts one persistent lead session (`coordination`) without prescribing a fixed task graph. The model uses the available material to identify independent questions, delegates to separate sessions through native collaboration features as needed, and decides whether to run additional controlled checks.
- **The host assembles the report without a language model.** The lead session submits validated, structured review items containing observations, classifications, reasoning, evidence references, causal comparisons, and open questions. Once all sessions have ended, the host rechecks the receipts and SHA-256 hashes. It then calls [`assembleReport`](https://github.com/yohann-li/bug-rca/blob/main/packages/core/src/services/runtime/acpx-session-report.cjs) to combine the verified execution receipts in their original form, the structured review items, and a length-limited excerpt from the original session handoff in a fixed format. The host always sets the report status to `pending_review`.

The main reason for assigning the final step to deterministic host code is **to prevent errors as information passes from one stage to the next**. Each additional model-generated summary risks losing a detail, copying a field incorrectly, or changing the scope of a conclusion.

1. **Preserve the scope of each finding.** When polishing a long summary, a model may downplay counterexamples, omit `pending` items, or generalize a local observation into a blanket conclusion. The model submits structured items that pass validation. The host renders them deterministically, keeping reasoning separate from presentation.
2. **Preserve the original execution evidence.** The host reads exit codes, SHA-256 hashes, and actual output directly from the reverified receipts for the execution observations at the start of the report. This includes results with nonzero exit codes. Reviewers see the original evidence without model transcription, paraphrasing, or selective quotation.
3. **Preserve reference identifiers, the report format, and the human review requirement.** A fixed template keeps reference hashes, causal comparison samples, and original handoff notes associated with the correct findings. The host rejects delivery if a receipt has been altered or exceeds the allowed limits. It fixes the status at `pending_review` so even a confidently worded conclusion still requires human review.

## Related documentation

- [Source for the prompt and task guides (`prompt.ts`)](https://github.com/yohann-li/bug-rca/blob/main/packages/core/src/services/investigation/prompt.ts)
- [ACP session analysis and evidence gate](https://github.com/yohann-li/bug-rca/blob/main/docs/acp-workflow.md)
- [Investigation tools, budgets, and execution policies](https://github.com/yohann-li/bug-rca/blob/main/docs/investigation-tools.md)
- [Reproduction and fix verification](https://github.com/yohann-li/bug-rca/blob/main/docs/reproduction-verification.md)
- [Investigation guidance evaluations](https://github.com/yohann-li/bug-rca/blob/main/docs/guidance-evals.md)
- [Run archive and acpx Replay format](https://github.com/yohann-li/bug-rca/blob/main/docs/archive.md)
