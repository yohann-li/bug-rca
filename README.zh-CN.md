# Bug RCA

[English](README.md) | **简体中文**

Bug RCA 是一个平台无关、以**证据门控（Evidence-gated）**为核心的 Bug 根因分析引擎。它针对任意固定的 Git Commit 调查 Bug 报告与缺陷快照，不依赖特定的 Git 托管平台或 Issue 追踪系统。你可以接入来自 GitHub、GitLab、Jira、Linear、Trello、Sentry、本地 CLI 或自定义工作流的报告。

不同于在可变工作区里靠猜测或未经核验记忆作答的对话式 Coding Agent，Bug RCA 强制执行以下机制：
- **锁定 Commit 的 SHA-256 原文引用**：源码摘录直接从目标 Commit 的 Git Blob 读取，在拼装报告前逐字节校验。
- **症状 vs 对照组复现**：在 Node `--permission`、离线 Docker 沙箱或本地复现回执中，将故障输入与有效对照组隔离验证，严格区分已验证观察与未验证假设。
- **可审计的 ACP 回放与盲测评估**：捕获会话/轮次/工具类别回放包供 acpx Replay Viewer（`archiveRoot/replay/`）查看，并内置严格的盲测评估框架（[盲测评估](cases/blind-evals/README.md)）。

[设计思想](docs/design-philosophy.zh-CN.md)（[English](docs/design-philosophy.md)） · [实战教程与组队学习](docs/tutorial/README.md) · [公开案例报告（`bytes.js#51`）](examples/github-issue-bytes-51.md#sample-issue-reply) · [本地 CLI](#1-本地-cli-与-docker) · [Issue 平台与 CI 集成](docs/integrations.md) · [GitHub Actions `/rca`](github-action/README.md#quickstart) · [盲测评估](cases/blind-evals/README.md) · [Replay Viewer](#acpx-replay-viewer)

## 架构概览

```mermaid
flowchart LR
    Input["Issue 平台 / CLI\n(BugSnapshot + 锁定 Git SHA)"]
    Sandbox["临时 Docker 沙箱\n(只读 Git Bundle、tmpfs 凭证、\nACP Agent + rca_context MCP)"]
    Gate["宿主机证据门控\n(SHA-256 Git Blob 校验 +\n症状 vs 对照组回执)"]
    Archive["私有归档与 acpx Replay\n(state.json, report.md, replay/)"]
    Publish["可选双阶段发布\n(摘要绑定 Payload ->\n独立写权限 Job：GitHub/GitLab/Jira/Trello)"]

    Input --> Sandbox
    Sandbox --> Gate
    Gate --> Archive
    Gate --> Publish
```

## 项目受众

- **面向人群**：希望构建或落地可靠 AI Coding Agent / 排查 Agent 的开发者与学习者；关注自动化根因分析、测试验证与 CI/CD 最小权限隔离的后端、全栈、SRE 与 QA 工程师。
- **项目收获**：既可直接获得一套平台无关、可运行的证据门控 Bug RCA 引擎（`@bug-rca/core`、本地 CLI 与 GitHub Actions `/rca` 参考实现），也可通过配套的[六章实战教程](docs/tutorial/README.md)系统掌握多会话拆分、SHA-256 证据门控、三轴复现验证、沙箱隔离与盲测评估方法。
- **前置能力要求**：熟悉 Git 基础操作（Commit SHA、Diff、分支）与 Node.js 24 基础使用即可完成离线验证与第 1–3 章实验；Docker 与 GitHub Actions 经验为容器化与 CI 集成的可选前提。

## 选择运行方式

### 1. 本地 CLI 与 Docker

针对任意本地 Git 仓库运行 `bug-rca`，直接以文本或文件形式传入 Bug 报告，无需连接任何 Issue 追踪平台。

升级前请先重建[沙箱镜像](sandbox/bug-rca/image/README.md)。Runner 使用带 `--init` 参数的 Docker 启动容器，镜像内会校验单 `HEAD` Bundle 是否与锁定 Commit 一致。请将 Docker 运行在与 CLI 或 CI Job 同一台机器上。

CLI 仅分析已提交的 `HEAD`（包括分离头指针 detached checkout），未提交的文件保留在宿主机上。请在可信镜像中预置 Agent 认证信息，或显式传入 `--codex-home`，仅将选定的 Codex 登录凭证复制到容器的 `tmpfs` 中。请仅在可信镜像、仓库与 Agent 下使用此选项。容器内的登录状态变更不会持久化。

每个新沙箱都会在线解析最新的稳定版 Agent、ACP 适配器、`acpx` 与 MCP SDK。本地运行、Docker 与 CI 遵循相同的[发布策略](docs/acp-workflow.md#agent-versions)。若包源不可用，启动会直接中止。离线验证使用本地 fixture 与 lockfile。

在仓库根目录且 `PATH` 中已配置 Node.js 24 与 npm 时运行：

```sh
npm ci
npm run build
npm run rca -- doctor
npm run rca -- run --codex-home "$HOME/.codex" --issue "Duplicate ledger credit on callback retry"
```

审阅生成的 `worktree.patch`，确认无误后使用 `git apply <patch-path>` 应用到工作区。

### 2. 核心库（`@bug-rca/core`）与自定义平台或 CI 集成

在 Webhook Worker 或 CI Job 中调用 `createAnalyzer`，传入 Bug 快照、锁定仓库版本与执行策略。参见 [Issue 平台与 CI 集成](docs/integrations.md)和 [GitLab CI 示例](examples/gitlab-ci.yml)。

### 3. 官方集成：GitHub Actions（`/rca`）

GitHub Actions 是首个官方 CI 与 Issue 追踪平台集成。其双 Job 工作流是分离“调查”与“发布”权限的最小权限参考实现。

在可信的私有仓库中，针对开启状态的 Issue 配置 `/rca`：
- **推荐：双 Job Copilot CLI 工作流（`copilot-requests: write`）**：将 `mode: investigate`（`contents: read`、`copilot-requests: write`、`agent: copilot`、`copilot-token`）与 `mode: publish`（`contents: read`、`issues: write`、`publish-payload`）拆开，确保 `issues: write` 永远不会暴露给调查沙箱。
- **单 Job 自定义 Agent 镜像工作流（`mode: full`）**：使用预构建的沙箱镜像，并显式指定 `agent` 与 `agent-command`。

参见 [GitHub Action 快速上手与最小权限配置](github-action/README.md#quickstart)。

## 本地安装并体验核心库

将 Node.js 24 加入当前 Shell 的 `PATH`，在仓库根目录执行以下命令。如果 lockfile 中的依赖已缓存在本地 npm 缓存中，可用 `npm ci --offline` 替代 `npm ci`。

```sh
npm ci
npm run build
node examples/offline.mjs artifacts/demo-runs
```

该离线示例会注入测试运行时，并输出运行 ID、状态与示例报告。它使用合成输入，运行过程无需 Docker、远程 Git 检出或模型凭证。

## 调用核心库（`@bug-rca/core`）

在仓库根目录运行 `npm pack --workspace @bug-rca/core`，构建核心库与 ACP 运行时资源并生成可安装的 tarball。将该 tarball 安装到调用方项目中，然后导入 `createAnalyzer`。[包安装说明](packages/core/README.md#install) · [最小调用示例](packages/core/README.md#run-an-investigation)

如需在当前检出中执行真实调查，请将 `examples/analysis-input.json` 复制为自己的 `input.json`，填写 Bug 快照、Git URL、分支、完整 Commit SHA 与执行策略，显式设置 `BUG_RCA_AGENT` 与运行时配置后，将输入文件和归档目录传给脚本：

```sh
node examples/analyze.mjs input.json rca-workspaces/runtime
```

对于本地检出仓库，请传入绝对根路径及带完整历史的锁定 `HEAD`。对于远程 Git URL，请传入分支与完整 Commit SHA。每次远程调查都会将该分支拉取到全新的临时仓库中；复用完整的本地检出可避免重复下载。Runner 会将校验后的 Git Bundle 与运行时文件放入只读 Seed Volume 传入容器。[输入模板](examples/analysis-input.json) · [配置模板](packages/core/.env.example)

- 同一缺陷请保持 `bugId` 稳定；每次调用都会生成新的 `run.id`。观察到的现象通过 `bugSnapshot.observedBehavior` 传入，截图字节通过 `bugSnapshot.attachments`（PNG、JPEG、GIF 或 WebP）传入。
- 可通过 `analyze(input, { signal })` 取消运行。非法输入会直接抛错；执行开始后的失败或取消通过 `run.status`、`stopReason` 和 `errorMessage` 返回。
- 必要时在执行策略中指定只读模式。对于已确认的代码缺陷，沙箱可以先复现缺陷、应用修复并重跑校验；报告会引用修复前后的回执与实现 diff。[复现与修复验证](docs/reproduction-verification.md)
- 宿主机根据已核验回执与会话交接记录拼装 ACP 报告。缺陷与根因评估保持待人工复核状态。若运行时无法强制执行所需能力，调查会拒绝启动。[ACP 工作流](docs/acp-workflow.md) · [调查工具与执行策略](docs/investigation-tools.md)

## acpx Replay Viewer

每次新的 ACP 调查结束时，都会在 `<archive-root>/replay/` 下发布一份回放包。以下 PowerShell 命令使用最新稳定版 `acpx` 及其自身的包管理器与依赖。请从 Bug RCA 仓库根目录运行，并将 `rca-workspaces/runtime` 替换为你传给分析器的归档根目录。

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

打开本地 Viewer，在 **Recent runs** 中选择 `Bug RCA · <run.id>`，并在图中点击入口轮次。**Session** 展示工具类别，**Events** 展示工具状态更新，**Attempt** 包含 ACP 会话 ID、轮次 ID 及捕获到的原生协作线程 ID。如需换端口，请先停止上一个 Viewer 或传入 `--port`。[本地 Viewer](http://127.0.0.1:4173/) · [上游 Viewer 文档](https://github.com/openclaw/acpx/blob/main/examples/flows/replay-viewer/README.md)

回放仅展示单次 ACP 调查的元数据；完整分析状态、正式报告、私有证据与诊断信息位于 `<archive-root>/<run.id>/`。Viewer 使用当前 `acpx` Flow 回放包格式。[归档与回放格式](docs/archive.md)

如需在不依赖凭证与模型的情况下生成回放包，请在仓库根目录运行本地 ACP fixture，并将 Viewer 指向 `artifacts/replay-fixture`：

```powershell
$env:BUG_RCA_TEST_REPLAY_RUNS_DIR = Join-Path $PWD 'artifacts/replay-fixture'
try {
  npm test --workspace @bug-rca/core -- --runTestsByPath src/services/sessions/acpx-sessions.spec.ts -t 'publishes a replay bundle for local ACP turns'
} finally {
  Remove-Item Env:BUG_RCA_TEST_REPLAY_RUNS_DIR
}
```

## 离线验证

在仓库根目录且 Node.js 24 与本地 npm 缓存就绪时执行：

```sh
npm ci --offline
npm run verify
```

该验证套件覆盖独立 tarball 安装、JavaScript 导入、严格 TypeScript 编译、离线 ACP 协议、CLI Commit 选择与 Docker 命令校验、双 Job GitHub Action 验证，以及基于本地 ACP fixture 的回放发布。日常验证不依赖 Docker、Bash 或文件链接 fixture；全新的 npm workspace 安装仍需创建 workspace 链接的权限。

- 在 Linux 上配合日常套件运行 `npm run verify:linux`，测试硬链接、符号链接以及使用真实 Git 的生产 Bash 检出辅助脚本。链接测试在 Jest 与 Node 测试运行器中使用 `linux-only` 名称标记。
- 单独运行 `npm run verify:docker`，使用本地沙箱镜像验证生产 Runner。参见[沙箱构建说明](sandbox/bug-rca/image/README.md)。

`npm run verify:clean` 会复制 Git 索引中已知路径的当前工作区内容到临时目录进行测试；使用前请先将新文件加入索引。测试完成后会删除临时副本，并将回执与日志写入 `artifacts/`。

如需刷新缓存的 `acpx` 依赖快照，请在联网环境下运行 `npm update acpx --prefer-online`。

## 仓库目录结构

| 目录 | 说明 |
| --- | --- |
| [packages/core](packages/core/) | 可导入核心库、本地 `bug-rca` CLI、归档契约与 ACP 运行时资源 |
| [github-action](github-action/) | 官方 GitHub Actions 集成、最小权限参考实现与安装指南 |
| [sandbox](sandbox/) | 沙箱镜像、构建脚本与入口脚本 |
| [examples](examples/) | 核心库调用示例、输入模板与公开案例 |
| [cases](cases/) | 历史验收案例与离线复核资产 |
| [project-profiles](project-profiles/) | 调用方显式提供的可选项目配置档案 |
| [docs](docs/) | 集成、工作流、运维文档与[实战教程](docs/tutorial/README.md) |

## 教程与组队学习目录

配套实战教程与 2 周组队学习路线请见 [Bug RCA 实战教程与组队学习指南](docs/tutorial/README.md)：

| 章节 | 主题 | 状态 |
| --- | --- | --- |
| [第 1 章](docs/tutorial/chapter1/README.md) | 为什么需要证据门控的 Bug RCA（痛点、架构全景与离线体验） | ✅ |
| [第 2 章](docs/tutorial/chapter2/README.md) | 多会话角色拆分与提示词契约设计（六角色协作与确定性收口） | ✅ |
| [第 3 章](docs/tutorial/chapter3/README.md) | 锁定 Commit、SHA-256 证据门控与三轴复现验证 | ✅ |
| [第 4 章](docs/tutorial/chapter4/README.md) | 安全沙箱、最小权限隔离与双阶段发布实践 | ✅ |
| [第 5 章](docs/tutorial/chapter5/README.md) | ACP 回放审计与严格盲测评估体系 | 🚧 |
| [第 6 章](docs/tutorial/chapter6/README.md) | 真实仓库接入、自定义项目档案与综合实战 | 🚧 |

在线文档站（VitePress / GitHub Pages，独立隔离不改动根 `package-lock.json`）与毕业 PDF 导出方案参见：[在线文档站部署指南](docs/tutorial/site-setup.md)。

## 贡献者名单

| 姓名 | 职责 | 联系方式 | 简介 |
| --- | --- | --- | --- |
| [yohann-li](https://github.com/yohann-li) | 项目负责人 | `halloling@163.com` · [GitHub Issues](https://github.com/yohann-li/bug-rca/issues) | Bug RCA 发起人与维护者 |

## 参与贡献

提交改动前请先阅读[《Bug RCA 贡献指南》](CONTRIBUTING.zh-CN.md)（[English](CONTRIBUTING.md)）。

- 如果你发现了问题或有改进建议，欢迎通过 [GitHub Issues](https://github.com/yohann-li/bug-rca/issues) 反馈；如果提交后长时间没有人回复，可以联系 [Datawhale 保姆团队](https://github.com/datawhalechina/DOPMC/blob/main/OP.md)协助跟进。
- 如果你想参与代码、文档、教程或评估案例贡献，欢迎在通过 `npm run verify` 后提交 Pull Request。
- 如果你对 Datawhale 感兴趣并希望发起新项目，请参考 [Datawhale 开源项目指南](https://github.com/datawhalechina/DOPMC/blob/main/GUIDE.md)。

## 关注我们

<div align="center">
<p>扫描下方二维码关注公众号：Datawhale</p>
<img src="https://raw.githubusercontent.com/datawhalechina/pumpkin-book/master/res/qrcode.jpeg" width="180" height="180" alt="Datawhale QR Code">
</div>

## 开源协议

Bug RCA 基于 [Apache License 2.0](LICENSE) 开源。第三方测试 fixture 归属说明参见 [NOTICE](NOTICE)。
