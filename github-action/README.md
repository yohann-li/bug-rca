# Bug RCA Action

This is the official GitHub Actions reference integration built on the platform-agnostic `@bug-rca/core` engine. See [Tracker & CI Integrations](../docs/integrations.md) for other Git hosts and trackers.

Rebuild the [sandbox image](../sandbox/bug-rca/image/README.md) with this revision before running investigations. The runner packages checked-out HEAD directly and uses Docker `--init`.

The composite Action uses `actions/github-script@v9` to load `github-action/src/main.mjs` from the Action revision. It supplies the event context, Octokit REST client and Actions Toolkit. The publish job skips the Core build and needs no project dependencies. Repository policy must allow `actions/github-script`. Automatic retries are disabled for comment claims and replies.

## Quickstart

Use a trusted private GitHub.com repository with Issues enabled and a GitHub-hosted Linux runner.

### Option 1 (Recommended): Least-Privilege Two-Job Workflow with Copilot CLI (`copilot-requests: write`)

Split investigation from comment publishing so the investigation sandbox never holds `issues: write`:

1. **`investigate` job** (`mode: investigate`): runs with `contents: read` and `copilot-requests: write`, sets `agent: copilot` and `copilot-token: ${{ github.token }}`, makes only read-only GitHub API checks, runs Core, and uploads the digest-bound `publish-payload-path` artifact.
2. **`publish` job** (`mode: publish`): runs after `investigate` with `contents: read` and `issues: write`, downloads the artifact into `${{ runner.temp }}`, verifies the SHA-256 digest and event binding (`repo`, `issueNumber`, `commentId`, `baseSha`, `runId`, `runAttempt`), claims `/rca`, and posts the verified Issue comment.

Set repository variable `RCA_COPILOT_IMAGE` to the [sandbox image](../sandbox/bug-rca/image/README.md). Allow npm registry access from the sandbox. The runner installs the latest stable Copilot CLI for each investigation.

```yaml
name: Bug RCA (Copilot Two-Job)
on:
  issue_comment:
    types: [created]
jobs:
  investigate:
    if: >-
      github.event.repository.private && !github.event.repository.fork &&
      !github.event.issue.pull_request && github.event.issue.state == 'open' &&
      github.event.comment.body == '/rca' && github.run_attempt == '1' &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)
    runs-on: ubuntu-latest
    timeout-minutes: 35
    permissions:
      contents: read
      copilot-requests: write
    outputs:
      status: ${{ steps.investigation.outputs.status }}
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: ${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false
      - run: git branch --force -- "$GITHUB_REF_NAME" "$GITHUB_SHA"
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24'
      - uses: OWNER/bug-rca@FULL_COMMIT_SHA
        id: investigation
        with:
          mode: investigate
          agent: copilot
          copilot-token: ${{ github.token }}
          sandbox-image: ${{ vars.RCA_COPILOT_IMAGE }}
      - uses: actions/upload-artifact@v4
        with:
          name: bug-rca-publish-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ steps.investigation.outputs.publish-payload-path }}
          retention-days: 1
      - run: test "$STATUS" = success || test "$STATUS" = skipped
        env:
          STATUS: ${{ steps.investigation.outputs.status }}

  publish:
    needs: investigate
    if: ${{ always() && needs.investigate.result == 'success' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: bug-rca-publish-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/bug-rca-publish
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24'
      - uses: OWNER/bug-rca@FULL_COMMIT_SHA
        with:
          mode: publish
          publish-payload: ${{ runner.temp }}/bug-rca-publish/publish-payload.json
```

> [!IMPORTANT]
> `copilot-token` is strictly rejected unless `mode: investigate` and `agent: copilot` are both set. `Core` forwards `COPILOT_GITHUB_TOKEN` only to the `copilot` subprocess while keeping `agentProcessEnvAllow: []` and never forwarding `GITHUB_TOKEN`.

### Option 2: Single-Job Custom Agent Image (`mode: full`)

Configure the Action with an agent name and a Docker image with registry access and runtime authentication. Post `/rca` on an open Issue in a trusted private repository to request an investigation.

Replace the Action reference below with your repository and full commit SHA. Make the image available to the runner before the investigation step.

```yaml
name: Bug RCA
on:
  issue_comment:
    types: [created]
permissions:
  contents: read
  issues: write
jobs:
  rca:
    if: >-
      github.event.repository.private && !github.event.repository.fork &&
      !github.event.issue.pull_request && github.event.issue.state == 'open' &&
      github.event.comment.body == '/rca' && github.run_attempt == '1' &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)
    runs-on: ubuntu-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: ${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false
      - run: git branch --force -- "$GITHUB_REF_NAME" "$GITHUB_SHA"
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24'
      - uses: OWNER/bug-rca@FULL_COMMIT_SHA
        id: investigation
        with:
          agent: ${{ vars.RCA_AGENT }}
          sandbox-image: ${{ vars.RCA_IMAGE }}
      - run: test "$STATUS" = success || test "$STATUS" = skipped
        env:
          STATUS: ${{ steps.investigation.outputs.status }}
```

An optional `agent-command` accepts a JSON argument array such as `["/opt/agent/bin/adapter", "--stdio"]`. Keep credentials out of arguments, image layers, and repository files. For example, a preconfigured adapter can use a workload identity supported by its execution environment. In `mode: full`, the Action uses the GitHub token only for repository and Issue operations and does not forward it to the agent sandbox. Existing workflows must supply the required inputs and arrange authentication independently.

## Run an investigation

A human with current write or admin access can post exactly `/rca` on an open Issue. The Action checks the event, actor, repository, default branch, full checkout (in `full` / `investigate` modes), and permissions. In `full` and `publish` modes, it adds an eyes reaction to claim the comment; a pre-existing reaction by the same bot skips that request. Post a new comment to retry.

The Action returns the run status, archive, replay, and (in `investigate` mode) `publish-payload-path` outputs. It builds Issue comments from Core’s accepted `run.result.evidenceReview.items`, redacting both `github-token` and `copilot-token`. For each defect, the Action checks cited source files against the pinned commit and their SHA-256 digests. It shows the reviewed basis with the causal comparison status, or the compared cause when available. A pending comparison leaves the analysis visible and does not establish causality. Report prose, session handoffs and private follow-up instructions stay out of the reply.

The optional `reproduction-receipt` input accepts a trusted workflow receipt in `RUNNER_TEMP` bound to the same Issue, commit and run attempt. Keep private diagnostics and evidence out of public artifacts. See [Action inputs and outputs](../action.yml).
