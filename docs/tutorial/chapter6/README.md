# 第 6 章：真实仓库接入、自定义项目档案与综合实战

状态：🚧 核心代码与英文文档已就绪，中文实战案例完善中

## 学习目标

1. 掌握通过 `@bug-rca/core` 库 API、`bug-rca` 本地 CLI 与自定义 CI Webhook 接入真实项目的三种方式。
2. 理解如何通过显式项目档案（`project-profiles`）向调查会话补充领域契约与测试约定，而不污染核心引擎。
3. 完成面向组队学习的结课综合设计任务。

## 核心概念（导读版）

### 6.1 三种接入方式选择

| 方式 | 适用场景 | 关键入口 |
| --- | --- | --- |
| 本地 CLI（`bug-rca`） | 开发者本地针对任意已提交 `HEAD` 快速分析 | `npm run rca -- doctor` / `run` |
| 核心库（`@bug-rca/core`） | 接入自建 Webhook、Jira/Linear/Sentry 或内部平台 | `npm pack --workspace @bug-rca/core` + `createAnalyzer` |
| GitHub Actions（`/rca`） | GitHub 仓库 Issue 评论触发的最小权限自动化流水线 | [github-action/README.md](../../../github-action/README.md) |

### 6.2 项目档案（Project Profiles）的边界

项目档案由调用方显式传入，用于说明特定仓库的架构边界、关键测试命令与已知领域规则。它不能用于扩大执行权限或绕过证据门控。

## 推荐阅读

- `@bug-rca/core` 包使用说明：[packages/core/README.md](../../../packages/core/README.md)
- 外部项目档案说明：[docs/project-profiles.md](../../project-profiles.md)
- 输入模板与真实运行脚本：[examples/analysis-input.json](../../../examples/analysis-input.json) · [examples/analyze.mjs](../../../examples/analyze.mjs)
- 诊断归档说明：[docs/runtime-diagnostics.md](../../runtime-diagnostics.md)

## 结课综合实战（组队学习 Capstone）

任选你熟悉的一个开源或个人 Git 仓库（建议选一个已修复的历史 Bug，锁定修复前 Commit SHA），提交以下产出：
1. 一份脱敏后的 `input.json`（参考 `examples/analysis-input.json`），明确 `bugId`、症状描述、锁定 Commit 与执行策略。
2. 若环境支持 Docker 与 ACP Agent，运行一次 `bug-rca` 分析并附上证据门控校验摘要（或提交一份按三轴状态与六角色边界整理的模拟调查方案）。
3. 至少 1 条面向该仓库的回归测试建议（触发输入、预期断言与适用门禁环节）。

## 待补充内容（🚧）

- [ ] 完整中文项目档案（Project Profile）配置范例
- [ ] `createAnalyzer` 接入 Jira / Linear / GitLab Webhook 的最小可运行示范
- [ ] 优秀组队学习结课案例精选

---

上一章：[← 第 5 章](../chapter5/README.md) · 返回：[教程首页](../README.md)
