# How Bug RCA uses coding agents to investigate production bugs

[Bug RCA](https://github.com/yohann-li/bug-rca) is an open-source root cause analysis project released under Apache-2.0. You can connect it to an issue tracker or CI workflow, or start an investigation from a local Git checkout.

When you debug with a coding agent at your desk, you know you just switched branches, that the test account lacks a permission, and which parameter you changed before the last retry. The engineer who picks up the issue tomorrow may see only the agent’s final explanation.

Consider a ticket about a user getting a 403 when they open the orders page after signing in. The investigation log also shows a 403. A glance at the request reveals that the test account failed to sign in. The script never reached the orders page. If the handoff just says “reproduced,” the next engineer might spend the afternoon reading authorization code in the orders service.

That handoff shaped the design of Bug RCA. **The agent chooses how to investigate. Reviewers need a way to trace its findings back to the code and records it used.** The project separates investigation from report assembly to make that possible.

## What an investigation covers

The [startup prompt](https://github.com/yohann-li/bug-rca/blob/main/packages/core/src/services/investigation/prompt.ts) assigns five responsibilities. They reflect questions that come up when developers, testers, and product owners review a bug together.

| Responsibility | Questions to resolve |
| --- | --- |
| Coordination | How many distinct issues does the ticket describe? Do the findings conflict? |
| Information collection | Do the logs, traces, and screenshots cover the same environment, request, and revision? Where are the gaps? |
| Classification | Which business rule applies? Is this a defect, expected behavior, or a requirement that needs clarification? |
| Root cause analysis | Which conditions lead to this code path at the specified revision? How far can we trace the failure with the available records? |
| Escape analysis | For a confirmed code defect, why did existing checks miss it? What scenario did the test cover and what did it actually assert? |

One session can cover several responsibilities. Bug RCA connects to coding agents such as Codex and Claude Code through ACP. The lead session coordinates the work and can use the agent’s native collaboration features when splitting up an issue would help.

For the orders ticket, the gateway log and service trace for the same request might already show where the rejection occurred. The agent can compare that path with the authorization code and the applicable business rule. If the only missing detail is the user’s role at the time, the most useful next step may be to retrieve the role change history. Retrying locally with a different account won’t answer that historical question.

**Reproduction and controlled experiments are ways to fill a gap in the evidence.** Some questions can be answered from existing records. Others may have to stay open until the right information becomes available.

## How the agent and host share the work

This diagram shows the default Docker workflow. The host is the program that prepares the workspace, controls permissions and resource use, checks evidence, and assembles the report.

```mermaid
flowchart TD
    Input["Issue snapshot and commit"] --> Workspace["Prepare isolated workspace"]
    Workspace --> Agent["Investigate in an ACP session"]
    Agent --> Review["Submit findings and references"]
    Review --> Gate{"Host checks"}
    Gate -->|Mismatch or counterexample| Agent
    Gate -->|Accepted| Report["Assemble report for review"]
    Report --> Archive["Private archive and replay"]
    Report --> Publish["Optional issue reply"]
```

### Pin the code under investigation

The caller supplies a `BugSnapshot` with the report, observed behavior, and attachments, along with the full Git commit SHA to investigate.

The host exports a Git bundle, checks the revision and digest, and supplies the bundle to a temporary container as read-only input. The agent works in a checkout inside the container. Local edits stay on the developer’s machine. Even if several fixes land on the main branch during the investigation, source references still resolve to the original revision.

For a production incident, the caller needs deployment records to identify the revision that was running at the time. Git can pin a commit, but the ticket timestamp alone can’t tell us which one to choose.

### Keep the original material and execution records

The lead session reads the investigation context and original material through the `rca_context` MCP service. Its `inspect_reference` tool retrieves excerpts and file digests from the pinned source or archived files.

When a check is useful, `run_check` executes a script allowed by the investigation policy. Projects with approved test plans can validate a plan with `check_test_selection` and execute it with `run_tests`. Each controlled execution gets a separate receipt identifying what ran, when it ran, its exit status, and bounded output. If a change of parameters gets a retry past an environment failure, both records remain available.

Reviewers need to distinguish how far the operation got, what the investigator observed, and whether that behavior violated an expectation. In the login example, the operation was blocked and the behavior of the orders page remains unknown. Even a 403 from the orders endpoint would leave us with a question about whether that role was entitled to view the orders.

### Check the references and assemble the report

The lead session submits observations, classifications, reasoning, references, and open questions through `submit_evidence_review`. The host reopens referenced files, compares SHA-256 digests, and verifies execution receipts. When the operator restricts test selection, the host also audits actual tool calls against that scope.

If the agent submits a comparison of two possible causes, the host checks whether their predictions differ on the same samples and flags conflicts with the measurements. It returns discrepancies or counterexamples to the lead session. An unresolved item can stay open with a description of what’s missing and how to obtain it.

The host assembles the report from accepted items and records, with the status `pending_review`. This is the scope of the evidence gate in Bug RCA. A matching digest lets a reviewer identify the same source file. Establishing that a particular branch ran during the incident still takes request evidence and context.

## A public example

[bytes.js #51](https://github.com/visionmedia/bytes.js/issues/51) reported a thousands separator appearing in the fractional part of a number. The issue specified `GB` but showed output in `KB`, so the [historical investigation](https://github.com/yohann-li/bug-rca/blob/main/examples/github-issue-bytes-51.md) recorded both.

The calls used [a pinned revision of bytes 3.1.0](https://github.com/visionmedia/bytes.js/blob/1d09eb71cc2f8488c03f730178f512d11846b14f/index.js#L112-L123) with `10241456` bytes, `decimalPlaces: 4`, `fixedDecimals: false`, and `unitSeparator: ' '`.

| Options | Expected | Recorded actual |
| :--- | :--- | :--- |
| `unit: 'KB'`, `thousandsSeparator: ','` | `10,001.4219 KB` | `10,001.4,219 KB` |
| `unit: 'KB'`, separator omitted (**control**) | `10001.4219 KB` | `10001.4219 KB` |
| `unit: 'GB'`, `thousandsSeparator: ','` | `0.0095 GB` | `0.0,095 GB` |

The formatter rounds the number to a string and applies the grouping regex to the entire string. Omitting the separator leaves the KB fraction intact. With GB, the regex still matches fractional digits even though the integer part is a single zero.

The record accounts for both outputs while leaving the reporter’s installed version and exact options open. Grouping just the integer part produced the expected string in a separate check. That result supports a possible fix. Verification of a patched formatter and the full regression suite remains open.

## Reviewing and using the results

Developers can follow references back to the source and execution receipts. Testers can review inputs, assertions, and gaps in coverage. The acpx Replay Viewer shows sessions, turns, timing, and tool statuses. The default replay carries limited metadata. The private archive holds the underlying materials, messages, and execution output.

The GitHub Actions example splits investigation and publishing into two jobs. The investigation job has no permission to write issue comments. In the Copilot example, the investigation job passes its GitHub token to Copilot as `COPILOT_GITHUB_TOKEN`. The publish job checks the payload and its association with the triggering event before posting a reply.

The [repository](https://github.com/yohann-li/bug-rca) includes a local CLI, the independently importable TypeScript library `@bug-rca/core`, and integration examples. The [sample issue reply](https://github.com/yohann-li/bug-rca/blob/main/examples/github-issue-bytes-51.md#sample-issue-reply) shows what a reviewer would see for the bytes.js case. If you have a historical ticket you can share publicly, I’d welcome a discussion in [Issues](https://github.com/yohann-li/bug-rca/issues) about what made the investigation easy or difficult to review.

## Further reading

- [ACP session analysis and evidence gate](https://github.com/yohann-li/bug-rca/blob/main/docs/acp-workflow.md)
- [Investigation tools, budgets, and execution policies](https://github.com/yohann-li/bug-rca/blob/main/docs/investigation-tools.md)
- [Reproduction and fix verification](https://github.com/yohann-li/bug-rca/blob/main/docs/reproduction-verification.md)
- [Run archive and acpx Replay format](https://github.com/yohann-li/bug-rca/blob/main/docs/archive.md)
- [GitHub Actions `/rca` quickstart](https://github.com/yohann-li/bug-rca/blob/main/github-action/README.md#quickstart)
- [Blind evaluations of public bugs](https://github.com/yohann-li/bug-rca/blob/main/cases/blind-evals/README.md)
