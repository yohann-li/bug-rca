# Tracker and CI Integrations

Bug RCA takes a snapshot of a defect and a fixed Git revision. Your integration reads the ticket or alert, selects the repository and commit, and decides what to publish. The Git host and tracker can be different services. For example, a Jira issue can describe a failure in a GitLab checkout.

## Input contract

Start with [analysis-input.json](../examples/analysis-input.json). The three required parts of [`AnalysisInput`](../packages/core/src/services/analysis/analysis.types.ts) come from the ticket, the source checkout, and your execution policy.

| Input | Mapping |
| --- | --- |
| `bugSnapshot` (`BugSnapshot`) | Use a stable, scoped string for `bugId` and a short display key for `serialNumber`, such as `BUG-17`. Map the title to `subject` and the description, steps, and expected outcome to `descriptionText`. All four are required strings. |
| `repository` (`AnalysisRepository`) | Set `repoKey` to a stable project key, `gitUrl` to an absolute checkout root or Git URL, `branch` to the branch name, and `baseSha` to the full 40-character lowercase commit SHA. Optional `layer` is `frontend` or `backend`. |
| `executionPolicy` (`ExecutionPolicy`) | Set `enforcement` to `recorded` or `enforced` and `maxCheckMs` to the check time limit in milliseconds. The template uses `recorded`, `30000`, and an empty `constraints` string array. This adds no restrictions. See [fixed test selection](investigation-tools.md#reproduction-and-fixes) for optional `testSelection`. |

Use a GitLab project and issue number, Jira or Linear issue ID, Trello card ID, Sentry issue ID, or internal ticket ID to identify the same defect across runs. Put actual results or a redacted stack trace in optional `bugSnapshot.observedBehavior`. For screenshots, pass `bugSnapshot.attachments` through the library as an array of objects with `filename`, `mime` (`image/png`, `image/jpeg`, `image/gif`, or `image/webp`), and `content` as a `Uint8Array`. Plain JSON cannot carry that byte type directly.

Select the repository and policy from trusted configuration. A full local checkout must have the requested commit at `HEAD`. For a remote URL, the fetched branch must contain the pinned commit.

## Run from CI or a local checkout

Install the [CLI from the core package](../packages/core/README.md#install) on a runner with Node.js 24, Git, local Docker, a [sandbox image](../sandbox/bug-rca/image/README.md), and [agent authentication](../packages/core/README.md#runtime-and-provider-setup). With `bug-rca` on `PATH`, run these commands in the target checkout. Save the report text in a UTF-8 file named `issue.txt`.

```sh
bug-rca doctor
bug-rca run --issue-file issue.txt --bug-id team/app#17 --serial BUG-17 --archive runs --json > run.json
```

The CLI reads plain text, uses the first nonempty line as the default subject, and analyzes committed `HEAD`. The [GitLab CI example](../examples/gitlab-ci.yml) checks that revision against `$CI_COMMIT_SHA` before running. Replace the sample serial and report with your ticket key and UTF-8 text. Use the library for a custom execution policy.

## Run from a webhook worker

Authenticate the webhook and map its data to `input` as described above. Pass runtime settings explicitly to [`createAnalyzer`](../packages/core/README.md#run-an-investigation).

```js
import { createAnalyzer } from '@bug-rca/core'

export async function investigate(input, archiveRoot, config) {
  const analyzer = createAnalyzer({ archiveRoot, config })
  return analyzer.analyze(input)
}
```

To try a JSON input from a built Bug RCA checkout, set `BUG_RCA_AGENT` and the [runtime settings](../packages/core/.env.example), then run [analyze.mjs](../examples/analyze.mjs).

```sh
node examples/analyze.mjs input.json rca-workspaces/runtime
```

## Read the results

Handle input errors thrown by the library. Check `run.status` (`running`, `success`, `failed`, or `cancelled`) and inspect `run.stopReason` and `run.errorMessage` on failure or cancellation. Both command examples exit nonzero for an unsuccessful run. Their JSON summaries omit the full review.

**Success means the run completed.** Read `run.result?.evidenceReview?.items` from the library or archived state. If the review is missing, withhold findings. Keep `pending_review` assessments and items classified as `pending` open for review. A defect with `causality.status` set to `pending` still has no established cause. Preserve that distinction in tracker comments.

| Path under `archiveRoot` | Use |
| --- | --- |
| `<run.id>/state.json` | Read the analysis status and result, including the review when present. |
| `<run.id>/evidence/report.md` | Review the private Markdown report when available. |
| `<run.id>/worktree.patch` | Inspect the suggested changes. Only the CLI writes this file, and only for a nonempty, untruncated diff. |
| `replay/` | Point the [acpx Replay Viewer](../README.md#acpx-replay-viewer) here for ACP session metadata. Use the [run archive](archive.md) for analysis status. |

## Publish in two stages

Follow the [official GitHub Actions reference integration](../github-action/README.md#quickstart) when posting back to GitLab, Jira, Trello, or another tracker.

1. **Investigate** on an isolated runner with read-only repository and tracker access. Keep tracker write credentials out of this job. Verify cited source digests against the pinned commit. Build a minimal redacted payload from accepted review items, binding it to the project, ticket, triggering event, commit, run, and attempt. Archive the payload and record its SHA-256 digest through a trusted CI channel.
2. **Publish** in a separate trusted job with only the required comment permission. Verify the digest and compare the bindings with trusted event data before posting. Reject mismatches. Treat the payload as data, keep pending findings explicit, and never post private reports or execute checkout code in this job.

The GitLab example checks a receipt and stops without posting. Its co-located checksum detects accidental corruption. Before enabling writes, verify artifact provenance and the expected digest independently, then validate the event binding and reviewed findings.
