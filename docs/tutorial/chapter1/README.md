# 第 1 章：为什么需要证据门控的 Bug RCA

状态：✅ 已就绪

## 学习目标

1. 理解直接让 Coding Agent 在可变工作区「猜 Bug 原因」会触发哪些典型工程失真。
2. 掌握 Bug RCA 的核心架构与五阶段数据流（输入快照 → 隔离沙箱 → 证据门控 → 归档回放 → 可选双阶段发布）。
3. 在无需模型凭证和 Docker 的情况下，跑通第一个离线示例并看懂一份真实公开案例报告。

## 核心概念

### 1.1 聊天式排障 vs 证据门控式排查

| 维度 | 随意对话式 Coding Agent | Bug RCA（证据门控） |
| --- | --- | --- |
| 代码版本 | 可变工作树，易受未提交改动干扰 | 锁定单一 Git Commit SHA |
| 源码引用 | 依赖模型记忆或近似行号 | 直接读取目标 Commit Git Blob，逐字节 SHA-256 校验 |
| 复现结论 | 容易把「没跑通」当「没复现」 | 症状 vs 对照组隔离验证，保留原始回执 |
| 报告输出 | 由模型自由总结，易夸大定论 | 宿主代码确定性拼装，默认标记 `pending_review` |
| 可审计性 | 散落在聊天记录中 | 结构化归档 + `acpx` Flow 回放包 |

### 1.2 系统架构全景

```mermaid
flowchart LR
    Input["Issue 平台 / CLI\n(BugSnapshot + 锁定 Git SHA)"]
    Sandbox["临时 Docker 沙箱\n(只读 Git Bundle、tmpfs 凭证、\nACP Agent + rca_context MCP)"]
    Gate["宿主机证据门控\n(SHA-256 Git Blob 校验 +\n症状 vs 对照组回执)"]
    Archive["私有归档与 acpx Replay\n(state.json, report.md, replay/)"]
    Publish["可选双阶段发布\n(摘要绑定 Payload ->\n独立写权限 Job)"]

    Input --> Sandbox
    Sandbox --> Gate
    Gate --> Archive
    Gate --> Publish
```

## 推荐阅读

- 项目中文总览：[README.zh-CN.md](../../../README.zh-CN.md)
- 公开案例样板报告（`bytes.js#51`）：[examples/github-issue-bytes-51.md](../../../examples/github-issue-bytes-51.md)
- 离线示例脚本：[examples/offline.mjs](../../../examples/offline.mjs)

## 动手实验：零凭证离线体验

请确保当前 Shell 的 `PATH` 已配置 Node.js 24，在仓库根目录依次执行：

```sh
npm ci --offline
npm run build
node examples/offline.mjs artifacts/demo-runs
```

观察终端输出的 `run.id`、状态与生成的示例报告内容，并打开 `artifacts/demo-runs/` 查看产出的归档结构。

> 如果你是首次克隆仓库且本地没有 npm 缓存，请先联网执行一次 `npm ci`。

## 思考与打卡题

1. 对比 `examples/github-issue-bytes-51.md` 中的样例回复与你平时用 AI 查 Bug 的输出，列出 3 个你认为最能提升可信度的字段或约束。
2. 为什么 Bug RCA 强调把分析目标锁定到一个**完整的 Commit SHA**，而不是直接分析当前分支名（如 `main`）？
3. 运行离线示例后，在归档目录中你能找到哪些文件？它们各自记录什么信息？

---

下一章：[第 2 章：多会话角色拆分与提示词契约设计 →](../chapter2/README.md)
