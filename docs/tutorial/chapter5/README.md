# 第 5 章：ACP 回放审计与严格盲测评估体系

状态：🚧 核心代码与英文文档已就绪，中文分步实验详稿完善中

## 学习目标

1. 理解 `acpx` Flow 回放包（`archiveRoot/replay/`）的隐私最小化边界，并在本地用 fixture 启动 Replay Viewer。
2. 理解严格盲测评估（`eval:blind`）的四阶段流程：`run` → `seal` → `score` → `summary`。
3. 掌握如何区分技术根因评估与人工确认状态（`pending_human` vs `--review`），以及本地 CLI 的信任边界。

## 核心概念（导读版）

### 5.1 默认回放包：只留审计元数据

每次 ACP 调查结束时，会在 `<archive-root>/replay/` 生成独立回放包，供上游 `acpx` Replay Viewer 浏览：
- 默认包含：实际适配器会话 ID、轮次来源、时间戳、执行状态、捕获到的协作线程 ID 及受限的工具类别集合。
- 默认不包含：工单正文、提示词与消息正文、具体命令、工具 payload 与密钥（这些保存在私有归档、证据与脱敏诊断中）。

### 5.2 盲测评估防作弊链路

- `run`：在锁定版本上运行调查并记录挂载文件清单 `affected-mounts.manifest.json`。
- `seal`：封存报告哈希、输入哈希、证据索引哈希与回执数量到 `seal.json`。
- `score`：在读取 `key.json` 前先验证封存完整性，调用核心 `verifyReceiptRecord` 校验回执，并在断言前持久化原始对照回执。
- `summary`：汇总批次内首跑/重跑统计与 `officialPass` 状态，严格区分未人工复核的条目。

## 推荐阅读

- 运行归档与 `acpx` Replay 格式：[docs/archive.md](../../archive.md)
- 盲测评估指南（英文）：[cases/blind-evals/README.md](../../../cases/blind-evals/README.md)
- 首个盲测批次清册：[cases/blind-evals/batch-20261208/README.md](../../../cases/blind-evals/batch-20261208/README.md)
- 调查指引评估（Guidance Evals）：[docs/guidance-evals.md](../../guidance-evals.md)

## 动手实验：无需模型生成回放包

在仓库根目录（PowerShell + Node.js 24）运行本地 ACP fixture：

```powershell
$env:BUG_RCA_TEST_REPLAY_RUNS_DIR = Join-Path $PWD 'artifacts/replay-fixture'
try {
  npm test --workspace @bug-rca/core -- --runTestsByPath src/services/sessions/acpx-sessions.spec.ts -t 'publishes a replay bundle for local ACP turns'
} finally {
  Remove-Item Env:BUG_RCA_TEST_REPLAY_RUNS_DIR
}
```

生成后，可按 [README.zh-CN.md 的 acpx Replay Viewer 步骤](../../../README.zh-CN.md#acpx-replay-viewer) 将 Viewer 指向 `artifacts/replay-fixture`，观察会话、轮次与工具类别图。

## 待补充内容（🚧）

- [ ] 中文图文版 Replay Viewer 界面导览截图与事件解读
- [ ] `eval:blind` 完整单案例分步演练（Node `--permission` 模式 vs Linux `bwrap` 模式）
- [ ] `eval:guidance` 对比实验设计示例

---

上一章：[← 第 4 章](../chapter4/README.md) · 下一章：[第 6 章：真实仓库接入、自定义项目档案与综合实战 →](../chapter6/README.md)
