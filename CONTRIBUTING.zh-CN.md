# Bug RCA 贡献指南

[English](CONTRIBUTING.md) | **简体中文**

感谢你关注并参与 Bug RCA 开源项目！本指南说明如何反馈问题、完善教程与文档、提交代码或评估案例，以及发起 Pull Request（PR）。

本项目遵循 [《Datawhale 开源项目行为准则》](https://github.com/datawhalechina/DOPMC/blob/main/CODE_OF_CONDUCT.md)。如果你提交了 Issue 或 Pull Request 后长时间未收到回复，可以联系 [Datawhale 保姆团队](https://github.com/datawhalechina/DOPMC/blob/main/OP.md)协助跟进。

## 参与贡献的方式

- **问题反馈与功能建议**：通过 [GitHub Issues](https://github.com/yohann-li/bug-rca/issues) 反馈缺陷、文档缺口、复现问题或新特性建议。请尽量附上复现步骤、环境信息（操作系统、Node.js 版本、是否使用 Docker）及脱敏后的日志。
- **教程与文档完善**：完善 `docs/` 技术文档与 [`docs/tutorial/`](docs/tutorial/README.md) 组队学习实战教程，修复失效链接、补充中英文对照或优化新手上手说明。
- **核心引擎、CLI 与集成**：为 `packages/core/`、`github-action/`、`sandbox/` 或 `examples/` 贡献代码，需保持改动范围聚焦并配套单元测试/回归测试。
- **评估案例贡献**：完善 `cases/` 下的盲测评估或指引评估案例（注意：历史已封存的真实归档保持只读，不得原地修改或重新打分）。

## 本地开发与离线验证

### 环境前置要求

- 将 **Node.js 24**（`engines: ">=24 <25"`）和 `npm` 加入当前 Shell 的 `PATH`。
- 离线验证需本地 npm 缓存已就绪（首次联网执行 `npm ci`，后续可使用 `npm ci --offline`）。
- **Docker**（可选，仅在运行 `npm run verify:docker` 或修改沙箱镜像时需要）。
- **Linux / WSL2**（可选，仅在运行 `npm run verify:linux` 时需要）。

### 常用验证命令

在仓库根目录执行：

```sh
npm ci --offline
npm run verify
```

`npm run verify` 会执行工作区构建、ESLint / 运行时校验及默认离线测试套件（覆盖 `@bug-rca/core`、`github-action`、`scripts/verify-clean.test.cjs`、独立 tarball 导入检查与评估 CLI 测试）。默认验证不依赖远程服务、模型凭证或 Docker。

涉及特定模块时的补充验证：

- **Linux 链接与检出脚本测试**：`npm run verify:linux`
- **沙箱 Docker 冒烟测试**：`npm run verify:docker`（详见[沙箱镜像构建说明](sandbox/bug-rca/image/README.md)）
- **洁净 Git 索引副本验证**：`npm run verify:clean`

## 工程规范

- **保留 6 行英文启动契约**：不要改动 [`packages/core/src/services/investigation/prompt.ts`](packages/core/src/services/investigation/prompt.ts) 中固定的 6 行英文启动提示词（缺陷 ID 与五项核心职责）。
- **就近补齐回归测试**：修改生产逻辑时同步添加或更新同目录测试，覆盖关键交互、空状态与拒绝路径；测试替身仅保留在测试代码中。
- **及时清理被替代实现**：重构或替换方案时，一并移除已废弃的兼容分支、无用配置、旧测试与过时文档。
- **严禁提交敏感信息与原始归档**：不要将 `.env`、凭证、API Token 或原始历史归档提交到源码与 Git 历史中。
- **报告与交接语言约定**：新的 RCA 报告和会话交接默认使用英文输出，并逐字保留原始引用、标识符与证据原貌。
- **回放与隔离边界**：默认回放包（`archiveRoot/replay/`）仅记录元数据（ID、轮次来源、时间、状态与工具类别），不得将提示词正文、命令内容或密钥写入回放产物。

## 提交 Pull Request 流程

1. Fork 本仓库，并从 `main` 创建语义清晰的分支（功能或文档分支）。
2. 完成聚焦、清晰的修改，并遵守上述工程规范。
3. 运行 `npm run verify`（如涉及 Linux/Docker 模块，同步运行对应验证），确保全部通过。
4. 检查 `git status` 与 `git diff`，确认未混入 `.env`、密钥、构建产物或无关的 `package-lock.json` 改动。
5. 提交 Pull Request，说明**改动内容**、**改动原因**以及**验证命令与结果**。
6. 在 GitHub 上公开、及时地跟进 Review 意见并完善修改。

## 社区链接与联系方式

- **项目负责人**：[@yohann-li](https://github.com/yohann-li)（`halloling@163.com`）
- **Datawhale 开源指南**：[DOPMC GUIDE.md](https://github.com/datawhalechina/DOPMC/blob/main/GUIDE.md)
- **Datawhale 行为准则**：[DOPMC CODE_OF_CONDUCT.md](https://github.com/datawhalechina/DOPMC/blob/main/CODE_OF_CONDUCT.md)
- **Datawhale 保姆团队**：[DOPMC OP.md](https://github.com/datawhalechina/DOPMC/blob/main/OP.md)
