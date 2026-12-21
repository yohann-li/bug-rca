# 第 4 章：安全沙箱、最小权限隔离与双阶段发布实践

状态：✅ 已就绪

## 学习目标

1. 理解为什么让 AI 调查 Agent 直接接触宿主机凭证和写权限存在严重安全风险。
2. 掌握 Bug RCA 临时 Docker 沙箱的隔离设计（只读 Git Bundle Seed Volume、`tmpfs` 凭证注入、进程树清理）。
3. 掌握 GitHub Actions `/rca` 双 Job 最小权限架构（`mode: investigate` vs `mode: publish`）。

## 核心概念

### 4.1 宿主机 vs 沙箱容器的信任边界

Bug RCA 明确由**宿主机**掌握高敏感与确定性控制权：
- 检出并校验目标 Commit，生成单 `HEAD` Git Bundle，通过只读 Seed Volume 挂载进容器。
- 凭证隔离：未提交的本地文件留在宿主机；仅在显式传入 `--codex-home` 时将选定登录态复制到容器 `tmpfs` 中，容器内状态变更不会持久化回宿主机。
- 全局超时、资源预算、取消信号（`AbortSignal`）、进程树清理与最终证据门控均在宿主机执行。

### 4.2 双 Job 最小权限参考实现（GitHub Actions）

把「调查」和「向 Issue 写评论」拆成两个独立的 Job，是防止 Prompt Injection 越权写入的关键设计：

```mermaid
flowchart LR
    Job1["Job 1: mode: investigate\n权限: contents: read\ncopilot-requests: write\n无 issues: write"]
    Payload["摘要绑定的 publish-payload\n(artifact 传递)"]
    Job2["Job 2: mode: publish\n权限: contents: read\nissues: write\n不运行 Agent"]

    Job1 --> Payload --> Job2
```

- 调查阶段永远拿不到 `issues: write`。
- 发布阶段不启动 Agent，只负责校验摘要并把已审核的载荷写入目标平台（GitHub / GitLab / Jira / Trello 等）。

## 推荐阅读

- 沙箱镜像构建与启动说明：[sandbox/bug-rca/image/README.md](../../../sandbox/bug-rca/image/README.md)
- GitHub Actions `/rca` 快速上手与最小权限说明：[github-action/README.md](../../../github-action/README.md)
- Issue 平台与自定义 CI 集成文档：[docs/integrations.md](../../integrations.md)
- GitLab CI 集成示例：[examples/gitlab-ci.yml](../../../examples/gitlab-ci.yml)

## 动手实验

1. 在仓库根目录运行与 GitHub Action 权限/流程相关的离线测试（无需真实 GitHub Token）：

   ```sh
   npm run test:action
   ```

2. 阅读 [github-action/README.md](../../../github-action/README.md) 中的两种模式对比（推荐双 Job 工作流 vs 单 Job 自定义镜像工作流），检查权限声明差异。
3. （可选，需本地安装 Docker）阅读 [sandbox/bug-rca/image/README.md](../../../sandbox/bug-rca/image/README.md)，了解沙箱镜像如何校验 `HEAD` Bundle。

## 思考与打卡题

1. 如果一条恶意的 Bug Issue 试图通过 Prompt Injection 让调查 Agent 给仓库所有 Issue 打标签或修改代码，双 Job 最小权限架构如何阻断这一攻击？
2. 为什么说 Node `--permission` 只限制 Node 进程内的 API，而不能替代 OS/容器层的网络与进程隔离？

---

上一章：[← 第 3 章](../chapter3/README.md) · 下一章：[第 5 章：ACP 回放审计与严格盲测评估体系 →](../chapter5/README.md)
