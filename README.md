# Bug RCA

**English** | [简体中文](README.zh-CN.md)

Bug RCA is a platform-agnostic, evidence-gated root cause analysis engine. It investigates bug reports and defect snapshots against any fixed Git commit, regardless of Git host or issue tracker. Bring reports from GitHub, GitLab, Jira, Linear, Trello, Sentry, the CLI, or a custom workflow.

Unlike ad-hoc coding agent chats that guess causes from mutable working trees or unverified memories, Bug RCA enforces:
- **Pinned-commit SHA-256 verbatim citations**: source excerpts are read directly from Git blobs at the target commit and checked byte-for-byte before report assembly.
- **Symptom-vs-control reproduction**: isolates failing inputs against valid controls in Node `--permission`, offline Docker sandboxes, or local reproduction receipts, separating verified observations from unverified hypotheses.
- **Auditable ACP Replay & blind evaluation**: captures session/turn/tool-category bundles for the acpx Replay Viewer (`archiveRoot/replay/`) and ships a strict blind-evaluation harness ([Blind evaluations](cases/blind-evals/README.md)).

[Design Philosophy](docs/design-philosophy.md) ([中文](docs/design-philosophy.zh-CN.md)) · [Tutorial & Group Study](docs/tutorial/README.md) · [Sample evidence-gated RCA report (public `bytes.js#51`)](examples/github-issue-bytes-51.md#sample-issue-reply) · [Local CLI](#1-local-cli-with-docker) · [Tracker & CI Integrations](docs/integrations.md) · [GitHub Actions `/rca`](github-action/README.md#quickstart) · [Blind Evaluations](cases/blind-evals/README.md) · [Replay Viewer](#acpx-replay-viewer)

## Architecture

```mermaid
flowchart LR
    Input["Tracker / CLI\n(BugSnapshot + pinned Git SHA)"]
    Sandbox["Ephemeral Docker Sandbox\n(read-only Git bundle, tmpfs auth,\nACP agent + rca_context MCP)"]
    Gate["Host Evidence Gate\n(SHA-256 Git blob checks +\nsymptom-vs-control receipts)"]
    Archive["Private Archive & acpx Replay\n(state.json, report.md, replay/)"]
    Publish["Optional Two-Stage Publish\n(digest-bound payload ->\nseparate write job for GitHub/GitLab/Jira/Trello)"]

    Input --> Sandbox
    Sandbox --> Gate
    Gate --> Archive
    Gate --> Publish
```

## Target audience

- **Who it is for**: backend, full-stack, SRE, and QA engineers building or adopting automated root cause analysis, AI Coding Agent developers studying evidence-gated reliability patterns, and open-source learners exploring verifiable multi-session agent workflows.
- **What you gain**: a runnable, platform-agnostic RCA engine (`@bug-rca/core`, local CLI, and GitHub Actions `/rca` reference), plus a structured [6-chapter practical tutorial](docs/tutorial/README.md) covering pinned-commit citations, orthogonal reproduction states, sandbox isolation, ACP replay auditing, and blind evaluation.
- **Prerequisites**: basic Git (commit SHAs, diffs, branches) and Node.js 24 familiarity for offline verification and Chapters 1–3. Docker and GitHub Actions knowledge are optional for local/CI sandbox execution.

## Choose how to run Bug RCA

### 1. Local CLI with Docker

Run `bug-rca` against any local Git repository. Supply the report as text or a file without connecting an issue tracker.

Rebuild the [sandbox image](sandbox/bug-rca/image/README.md) before upgrading. The runner uses Docker with `--init` and the image verifies a single `HEAD` bundle against the pinned commit. Run Docker on the same machine as the CLI or CI job.

The CLI analyzes committed HEAD, including a detached checkout. Uncommitted files stay on the host. Supply agent authentication in a trusted image or explicitly pass `--codex-home` to copy only the selected Codex login into container tmpfs. Only do this with a trusted image, repository and agent. Login changes inside the container do not persist.

Each new sandbox resolves the latest stable agent, ACP adapter, acpx and MCP SDK online. Local runs, Docker and CI use the same [release policy](docs/acp-workflow.md#agent-versions). A registry outage stops startup. Offline verification uses fixtures and the lockfile.

From the repository root with Node.js 24 and npm on `PATH`:

```sh
npm ci
npm run build
npm run rca -- doctor
npm run rca -- run --codex-home "$HOME/.codex" --issue "Duplicate ledger credit on callback retry"
```

Review any generated `worktree.patch` and apply it to your working tree with `git apply <patch-path>` when ready.

### 2. Core library (`@bug-rca/core`) and custom tracker or CI integrations

Call `createAnalyzer` from a webhook worker or CI job with a bug snapshot, pinned repository revision, and execution policy. See [Tracker & CI Integrations](docs/integrations.md) and the [GitLab CI example](examples/gitlab-ci.yml).

### 3. Official integration: GitHub Actions (`/rca`)

GitHub Actions is the first official CI and issue tracker integration. Its two-job workflow is the least-privilege reference implementation for separating investigation from publishing.

Configure `/rca` on open Issues in a trusted private repository:
- **Recommended two-job Copilot CLI workflow (`copilot-requests: write`)**: splits `mode: investigate` (`contents: read`, `copilot-requests: write`, `agent: copilot`, `copilot-token`) from `mode: publish` (`contents: read`, `issues: write`, `publish-payload`) so `issues: write` is never exposed to the investigation sandbox.
- **Single-job custom agent-image workflow (`mode: full`)**: runs your prebuilt sandbox image with an explicit `agent` and `agent-command`.

See [GitHub Action Quickstart and least-privilege setup](github-action/README.md#quickstart).

## Install and try the core library locally

Put Node.js 24 on your shell’s `PATH`. Run these commands from the repository root. Use `npm ci --offline` in place of `npm ci` if the lockfile’s dependencies are already in your npm cache.

```sh
npm ci
npm run build
node examples/offline.mjs artifacts/demo-runs
```

The offline example injects a test runtime and prints the run ID, status, and a sample report. It uses synthetic input and runs without Docker, a remote checkout, or model credentials.

## Call the library (`@bug-rca/core`)

From the repository root, run `npm pack --workspace @bug-rca/core` to build the library and ACP runtime assets and produce an installable tarball. Install that tarball in your calling project and import `createAnalyzer`. [Package installation](packages/core/README.md#install) · [Minimal call](packages/core/README.md#run-an-investigation)

To run a real investigation from this checkout, copy `examples/analysis-input.json` to your own `input.json`. Fill in the bug snapshot, Git URL, branch, full commit SHA, and execution policy. Set `BUG_RCA_AGENT` and the runtime settings explicitly and pass the input file and archive directory to the CLI.

```sh
node examples/analyze.mjs input.json rca-workspaces/runtime
```

For a local checkout, pass its absolute root and pinned HEAD with full history. For a remote Git URL, pass the branch and full commit SHA. Each remote investigation fetches that branch into a fresh temporary repository. Reuse a full local checkout to avoid repeated downloads. The runner sends the verified Git bundle and runtime files in a read-only seed volume. [Input template](examples/analysis-input.json) · [Configuration template](packages/core/.env.example)

- Keep `bugId` stable for the same defect. Every call gets a new `run.id`. Pass observed behavior in `bugSnapshot.observedBehavior` and screenshot bytes in `bugSnapshot.attachments` (PNG, JPEG, GIF, or WebP).
- Cancel with `analyze(input, { signal })`. Invalid input throws. Failures or cancellations after execution starts are returned through `run.status`, `stopReason`, and `errorMessage`.
- Specify read-only operation in the execution policy when appropriate. For a confirmed code defect, the sandbox can reproduce it, apply a fix, and rerun the check. The report cites the before-and-after receipts and the implementation diff. [Reproduction and fix verification](docs/reproduction-verification.md)
- The host assembles the ACP report from checked receipts and session handoffs. Defect and root-cause assessments remain pending review. If the runtime cannot enforce a required capability, the investigation refuses to start. [ACP workflow](docs/acp-workflow.md) · [Investigation and execution policy](docs/investigation-tools.md)

## acpx Replay Viewer

Each new ACP investigation publishes a bundle under `<archive-root>/replay/` when the run ends. The PowerShell commands below use the latest stable acpx release and that release’s own package manager and dependencies. Start from the Bug RCA repository root and replace `rca-workspaces/runtime` with the archive root you passed to the analyzer.

```powershell
$runs = Join-Path $PWD 'rca-workspaces/runtime/replay'
$root = (New-Item -ItemType Directory -Force artifacts/acpx-viewer).FullName
$tag = (Invoke-RestMethod 'https://api.github.com/repos/openclaw/acpx/releases/latest').tag_name
if ($tag -notmatch '^v\d+\.\d+\.\d+$') { throw 'Could not resolve the latest stable acpx release' }
$source = Join-Path $root ('acpx-' + $tag.Substring(1))
if (-not (Test-Path -LiteralPath $source)) {
  $archive = Join-Path $root "$tag.tgz"
  Invoke-WebRequest "https://codeload.github.com/openclaw/acpx/tar.gz/refs/tags/$tag" -OutFile $archive
  tar -xf $archive -C $root
  if ($LASTEXITCODE -ne 0) { throw 'Could not extract the acpx Viewer source' }
}
Push-Location -LiteralPath $source
try {
  $manager = node -p "require('./package.json').packageManager"
  npm exec --yes "--package=$manager" -- pnpm install --frozen-lockfile --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw 'Could not install the acpx Viewer dependencies' }
  npm exec --yes "--package=$manager" -- pnpm viewer --host 127.0.0.1 --runs-dir $runs
} finally {
  Pop-Location
}
```

Open the local Viewer and select `Bug RCA · <run.id>` under **Recent runs**. Choose the entry turn in the graph. **Session** shows tool categories, **Events** shows tool status updates, and **Attempt** includes the ACP session ID, turn ID, and any captured native collaboration thread IDs. Stop the previous Viewer or pass `--port` to use another port. [Local Viewer](http://127.0.0.1:4173/) · [Upstream Viewer documentation](https://github.com/openclaw/acpx/blob/main/examples/flows/replay-viewer/README.md)

Replay shows metadata for one ACP investigation. See `<archive-root>/<run.id>/` for the overall analysis state, full report, private evidence, and diagnostics. The Viewer uses the current acpx Flow bundle format. [Archive and replay format](docs/archive.md)

To generate a bundle without credentials or a model, run the local ACP fixture from the repository root and point the Viewer at `artifacts/replay-fixture`.

```powershell
$env:BUG_RCA_TEST_REPLAY_RUNS_DIR = Join-Path $PWD 'artifacts/replay-fixture'
try {
  npm test --workspace @bug-rca/core -- --runTestsByPath src/services/sessions/acpx-sessions.spec.ts -t 'publishes a replay bundle for local ACP turns'
} finally {
  Remove-Item Env:BUG_RCA_TEST_REPLAY_RUNS_DIR
}
```

## Verify offline

Run the following in the repository root with Node.js 24 and a populated npm cache.

```sh
npm ci --offline
npm run verify
```

The suite covers standalone tarball installation, JavaScript imports, strict TypeScript compilation, the offline ACP protocol, CLI commit selection and Docker command verification, two-job GitHub Action verification, and replay publication from a local ACP fixture. Daily verification does not require Docker, Bash, or file link fixtures. A fresh npm workspace installation still needs permission to create workspace links.

- Run `npm run verify:linux` on Linux alongside the daily suite to test hard links, symbolic links, and the production Bash checkout helper with real Git. Link tests use the `linux-only` name marker in Jest and Node's test runner.
- Run `npm run verify:docker` separately to exercise the production runner with a local sandbox image. See the [sandbox build instructions](sandbox/bug-rca/image/README.md).

`npm run verify:clean` tests a temporary copy of the current working-tree contents for paths known to the Git index. Add new files to the index before using this command. It removes the temporary copy and writes receipts and logs to `artifacts/`.

To refresh the cached acpx dependency snapshot, run `npm update acpx --prefer-online` with network access.

## Repository layout

| Directory | Contents |
| --- | --- |
| [packages/core](packages/core/) | Importable library, local `bug-rca` CLI, archive contract, and ACP runtime assets |
| [github-action](github-action/) | Official GitHub Actions integration, least-privilege reference implementation, and installation guide |
| [sandbox](sandbox/) | Sandbox image, build scripts, and entrypoints |
| [examples](examples/) | Library calls, sample input, and worked issue |
| [cases](cases/) | Historical acceptance cases and offline reviews |
| [project-profiles](project-profiles/) | Optional project profiles supplied by callers |
| [docs](docs/) | Integration, workflow, operations documentation, and the [tutorial](docs/tutorial/README.md) |

## Tutorial & learning roadmap

For hands-on learning and Datawhale group-study sessions, start with the [Tutorial & Group-Study Guide](docs/tutorial/README.md) (Simplified Chinese):

| Chapter | Topic | Status |
| --- | --- | --- |
| [Chapter 1](docs/tutorial/chapter1/README.md) | Why evidence-gated Bug RCA: pitfalls, architecture, and offline walkthrough | ✅ |
| [Chapter 2](docs/tutorial/chapter2/README.md) | Six-role multi-session prompt design and deterministic report assembly | ✅ |
| [Chapter 3](docs/tutorial/chapter3/README.md) | Pinned commits, SHA-256 evidence gate, and three-axis reproduction | ✅ |
| [Chapter 4](docs/tutorial/chapter4/README.md) | Ephemeral Docker sandbox, least-privilege isolation, and two-stage publish | ✅ |
| [Chapter 5](docs/tutorial/chapter5/README.md) | ACP replay auditing and strict blind evaluation harness | 🚧 |
| [Chapter 6](docs/tutorial/chapter6/README.md) | Real-repository integration, project profiles, and capstone practice | 🚧 |

See [VitePress / GitHub Pages site setup & PDF export](docs/tutorial/site-setup.md) for the isolated online reading site blueprint (without modifying root `package-lock.json`).

## Contributors

| Name | Role | Contact | Bio |
| --- | --- | --- | --- |
| [yohann-li](https://github.com/yohann-li) | Project Lead | `halloling@163.com` · [GitHub Issues](https://github.com/yohann-li/bug-rca/issues) | Creator and maintainer of Bug RCA |

## Contributing

Read the [Contributing Guide](CONTRIBUTING.md) ([简体中文](CONTRIBUTING.zh-CN.md)) before submitting changes.

- Report bugs, documentation gaps, or ideas via [GitHub Issues](https://github.com/yohann-li/bug-rca/issues). If you do not receive a reply, contact the [Datawhale Support Team (保姆团队)](https://github.com/datawhalechina/DOPMC/blob/main/OP.md) for follow-up.
- Submit improvements via Pull Requests after passing `npm run verify`.
- To propose a new open-source project in Datawhale, follow the [Datawhale Open-Source Project Guide](https://github.com/datawhalechina/DOPMC/blob/main/GUIDE.md).

## Follow Datawhale

<div align="center">
<p>Scan the QR code below to follow the official Datawhale WeChat account (扫描下方二维码关注公众号：Datawhale)</p>
<img src="https://raw.githubusercontent.com/datawhalechina/pumpkin-book/master/res/qrcode.jpeg" width="180" height="180" alt="Datawhale QR Code">
</div>

## License

Bug RCA is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party test fixture attributions.
