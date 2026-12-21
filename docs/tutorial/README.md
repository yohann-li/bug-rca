# Bug RCA 实战教程与组队学习指南

> 本教程基于 **Bug RCA** 开源仓库编写，定位为「**证据门控型 AI Bug 根因分析引擎 + Agent 工程化实战课**」。你将从零理解并亲手运行一套面向真实软件工程的 AI 排查系统：锁定 Git Commit、SHA-256 逐字节源码校验、六角色多会话协作、受控复现、最小权限沙箱隔离、ACP 回放审计与盲测评估。

## 面向受众与前置要求

- **适合人群**：
  - 希望构建可靠 AI Coding Agent / 排查 Agent 的开发者与学习者
  - 关注自动化根因分析、测试验证与 CI/CD 安全隔离的后端、全栈、SRE 与 QA 工程师
  - 对「如何用确定性工程护栏约束大模型幻觉」感兴趣的开源爱好者
- **前置能力**：
  - 熟悉 Git 基础操作（提交 SHA、Diff、分支）
  - 具备 Node.js 24 基础使用经验（离线实验与第 1–3 章无需模型 API Key）
  - 可选：了解 Docker 与 GitHub Actions（用于第 4 章与第 6 章的完整容器化实战）

## 课程目录

| 章节 | 主题与核心内容 | 状态 |
| --- | --- | --- |
| [第 1 章](chapter1/README.md) | 为什么需要证据门控的 Bug RCA（痛点、架构全景与离线体验） | ✅ |
| [第 2 章](chapter2/README.md) | 多会话角色拆分与提示词契约设计（六角色协作与确定性收口） | ✅ |
| [第 3 章](chapter3/README.md) | 锁定 Commit、SHA-256 证据门控与三轴复现验证 | ✅ |
| [第 4 章](chapter4/README.md) | 安全沙箱、最小权限隔离与双阶段发布实践 | ✅ |
| [第 5 章](chapter5/README.md) | ACP 回放审计与严格盲测评估体系（中文实验详稿完善中） | 🚧 |
| [第 6 章](chapter6/README.md) | 真实仓库接入、自定义项目档案与综合实战（中文案例完善中） | 🚧 |

> 状态说明：`✅` 表示本章对应的中文学习导读、仓库技术文档与可运行示例已就绪；`🚧` 表示核心代码与英文参考文档已实现，面向组队学习的中文分步实验详稿正在补充中。

## 推荐学习路线：2 周（6 单元）组队学习

| 日程 | 对应章节 | 动手任务与打卡产出 |
| --- | --- | --- |
| 第 1–2 天 | [第 1 章](chapter1/README.md) | 完成离线构建并运行 `examples/offline.mjs`，提交运行输出与对 `bytes.js#51` 报告结构的阅读笔记 |
| 第 3–4 天 | [第 2 章](chapter2/README.md) | 精读六角色拆分设计，绘制你理解的「动态调查 vs 确定性拼装」边界图 |
| 第 5–6 天 | [第 3 章](chapter3/README.md) | 用「三轴正交状态」分析一个自己遇到的真实 Bug 复现过程（区分受阻/未观察/正常） |
| 第 7–9 天 | [第 4 章](chapter4/README.md) | 阅读双 Job GitHub Actions 配置与沙箱隔离文档，梳理哪些权限绝对不能交给 Agent 容器 |
| 第 10–12 天 | [第 5 章](chapter5/README.md) | 运行本地 ACP 回放 fixture，查看 `artifacts/replay-fixture` 或阅读盲测评估 `batch-20261208` |
| 第 13–14 天 | [第 6 章](chapter6/README.md) | 结课实战：为目标仓库编写 `BugSnapshot` 输入模板或自定义项目档案，输出一份带证据引用的分析设计方案 |

## 在线文档站与 PDF 导出

- 如需将本教程部署为 Datawhale 风格的 VitePress 在线阅读网站（支持 GitHub Pages 与 EdgeOne，且**不修改根目录 `package-lock.json`**），请参见：[在线文档站与 PDF 导出部署指南](site-setup.md)。
- 参与教程共创与勘误请先阅读根目录 [《Bug RCA 贡献指南》](../../CONTRIBUTING.zh-CN.md)。
