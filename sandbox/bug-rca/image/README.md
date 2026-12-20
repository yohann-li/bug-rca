# Bug RCA acpx Sandbox

Production investigations use `bug-rca-sandbox:acpx`, which can be overridden via `BUG_RCA_ACPX_IMAGE`. The base image installs acpx and the ACP and MCP SDKs. Managed agents require npm registry access during sandbox startup.

Each investigation creates an ephemeral non-root container on the configured Docker host, checks out the pinned `baseSha` from a verified Git bundle, prepares the repository, and launches the analysis controller over `docker exec -i`. The controller starts a persistent entry ACP session under `workspace` via `acpx/runtime`, leaving the coding agent in control of whether and how to use native multi-session collaboration.

Build on the Docker runner. Rebuild before upgrading the host package. The current image accepts a single HEAD bundle and requires Docker `--init`. The build context is limited by `.dockerignore`.

Every build of `bug-rca-sandbox:acpx` resolves `acpx@latest`, `@agentclientprotocol/sdk@latest`, and `@modelcontextprotocol/sdk@latest` online and installs them together with Playwright MCP dependencies under `/opt/rca/acpx`. When invoking `docker build` directly, pass a fresh `ACPX_REFRESH` value on each build to refresh the dependency layer. The build verifies that Playwright MCP and the Chromium installer use the exact same Playwright version.

Run from the repository root.

```bash
docker build --build-arg ACPX_REFRESH="$(date +%s)" \
  --build-arg PLAYWRIGHT_MCP_VERSION=0.0.83 \
  --build-arg PLAYWRIGHT_VERSION=1.64.0-alpha-1790635538000 \
  -t bug-rca-sandbox:acpx sandbox/bug-rca/image
```

### Local Docker verification

After building the image, run `npm run verify:docker` from the repository root with Node.js 24 and a running Linux Docker engine. The test requires the image to exist locally and uses the production runner's disk and memory checks. Set `BUG_RCA_ACPX_IMAGE` to select another local image.

The test creates a temporary Git repository containing the local ACP fixture. It checks the pinned checkout, ACP initialization, non-root execution, loopback-only networking, absence of provider tokens, and cleanup. It does not install a managed agent or call a model. The default `npm run verify` stays independent of Docker.

Temporary frontend observability uses Playwright MCP `0.0.83`, the matching Playwright/Chromium build, and the latest stable MCP SDK from the sandbox image. Runtime assets are delivered per run, and standard Trace/HAR capture is enabled via public APIs during reproduction. [Frontend observability](../../../docs/frontend-observability.md)

| File | Purpose |
| --- | --- |
| Dockerfile | Node 24, latest stable `acpx` / MCP SDK, Playwright MCP, Chromium, pnpm 11.7.0, util-linux/timeout |
| entrypoint.sh | Verifies seed bundle, performs isolated checkout, prepares the repo, writes `setup.json`, and waits until TTL. The host then validates runner and ACP startup and archives versions. |
| playwright-mcp.json | Chromium and evidence path configuration |
| /seed/.rca-runner/sandbox-collect.cjs | Read-only collector delivered per run; gathers diffs and evidence while excluding dependencies and `.env.local` files |

The [GitHub Action](../../../github-action/README.md#quickstart) uses the same [latest stable agent policy](../../../docs/acp-workflow.md#agent-versions) as local investigations. Provide runtime authentication outside the source, image layers, and command arguments.

No HTTP inference server is started, port 4096 is not published, and no SSH port forwarding is opened. The container mounts a read-only seed volume and a per-run workspace volume, with limits of 8 GiB memory (swap disabled), 4 CPUs, 2048 PIDs, and a read-only root filesystem. The pnpm store and npm cache live under `/workspace/.rca/runtime/` and are removed with the workspace volume. The image sets `npm_config_ignore_scripts=true` by default to disable npm/pnpm lifecycle scripts. CLI config and session state are stored in a per-invocation `agent-state` directory, and the container exits automatically when its TTL expires.

Use `BUG_RCA_SANDBOX_MEMORY` and `BUG_RCA_SANDBOX_CPUS` to override the default memory and CPU limits.

The entry session uses isolated state and MCP configuration for the selected agent. The runner applies ACP permission policies for the investigation. Screenshot description uses an empty MCP configuration and rejects any tool calls at runtime. The host assembles and delivers the final report from verified native session records and completion audits.

Archives are written on the host under `archiveRoot/<analysisId>/logs/bug-rca/<analysisId>/<traceId>/`, containing native session and tool records. End-to-end defect investigation acceptance runs in standalone executions.

Implementation and tests live under `packages/core/src/services/`. `analyzer.ts` orchestrates investigations, `docker-sandbox-runner.service` manages containers, `acpx-agent.service` starts analysis and screenshot description via `acpx-sessions`, and `sandbox-transport` handles transport, cancellation, and diagnostic recovery. Set `BUG_RCA_DEBIAN_MIRROR` at build time to specify a Debian mirror. [Core services](../../../packages/core/src/services/)
