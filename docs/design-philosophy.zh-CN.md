# Bug RCA 的设计思路：如何用 Coding Agent 排查线上 Bug

[Bug RCA](https://github.com/yohann-li/bug-rca) 是一个开源的 Bug 根因分析项目，采用 Apache-2.0 协议。它可以接入已有的 Issue 平台、CI 流程，也可以直接在本地对一个 Git 仓库发起调查。

平时开发遇到问题，把报错和代码发给 Coding Agent，往往很快就能找到值得看的地方。把同样的做法用到线上 Bug 排查，有个容易忽略的差别。坐在电脑前的开发者知道刚才切过分支，知道测试账号缺了权限，也知道哪次重试改了参数。等到另一个人接手 Issue 时，通常只能看到最后那段分析。

比如一张工单说，用户登录后打开订单页返回 403。排查记录里也有一个 403，但它来自测试账号登录失败。只要翻一下请求记录就能发现，脚本根本没有访问订单页。如果报告只写了“已复现”，接手的人很可能直接去查订单服务的鉴权代码。

Bug RCA 的设计从这类交接问题出发。**Agent 可以自己决定怎么查，报告里的判断要能追溯到当时使用的代码和材料。** 为此，项目把调查过程和报告生成分开了。

## 一次调查要解决哪些问题

项目的[启动提示词](https://github.com/yohann-li/bug-rca/blob/main/packages/core/src/services/investigation/prompt.ts)列了五项职责。它们也大致对应一次 Bug 评审中开发、测试和业务人员各自关心的问题。

| 调查职责 | 需要弄清的事情 |
| --- | --- |
| 统筹调查 | 一张工单里有几个独立问题？不同人的调查结果有没有冲突？ |
| 收集信息 | 日志、调用链和截图是否对应同一环境、同一次请求和同一版本？缺了哪一段？ |
| 问题分类 | 实际行为和哪条业务规则不符？属于代码缺陷、符合预期的行为，还是需要进一步澄清的需求？ |
| 根因分析 | 在指定版本中，哪些条件触发了这条代码路径？已有材料能把原因定位到哪一步？ |
| 漏测分析 | 对已确认的代码缺陷，已有检查为什么没有发现？测试覆盖了哪个场景，实际断言了什么？ |

这里没有规定必须启动五个 Agent，或者按表格顺序跑完五个阶段。Bug RCA 通过 ACP 接入 Codex、Claude Code 等 Coding Agent。入口会话负责统筹，按问题需要使用 Agent 自带的协作能力。

以订单页为例，如果工单已经附带同一请求的网关日志和服务端调用链，可以先沿着请求定位拒绝发生在哪一层，再对照该版本的权限判断和业务规则。假如唯一缺少的是用户当时所属的角色，接下来最有用的材料可能是权限变更记录。在本地换个账号再跑一次，回答不了这个历史问题。

**复现和对照实验是补充证据的手段，是否需要做，取决于还有什么疑问。** 有些问题查完现有材料就能回答，有些只能先记录已知事实和待查条件。

## Agent 和宿主程序如何分工

下面是默认 Docker 运行方式下的调查流程。图中的宿主程序负责准备运行环境、管理权限和资源、校验证据以及生成报告。

```mermaid
flowchart TD
    Input["工单快照与指定提交"] --> Workspace["准备隔离工作区"]
    Workspace --> Agent["ACP 入口会话调查"]
    Agent --> Review["提交逐项判断和证据引用"]
    Review --> Gate{"宿主程序校验"}
    Gate -->|引用不符或存在反例| Agent
    Gate -->|通过| Report["生成待复核报告"]
    Report --> Archive["私有归档与调查回放"]
    Report --> Publish["按需发布到 Issue"]
```

### 固定调查所用的代码版本

调用方提供 `BugSnapshot` 和完整的 Git Commit SHA。前者保存问题描述、观察到的现象和附件，后者指定调查的代码基线。

宿主程序导出 Git Bundle，核对提交和摘要，再把 Bundle 作为只读输入交给临时容器。Agent 在容器内的工作副本中查代码，开发者本地未提交的改动不会混进来。即使调查期间主分支又合并了几个修复，报告引用的仍是最初指定的版本。

这里有一个前提。要分析某次生产故障，调用方还得根据发布记录确定当时部署的版本。Git 能帮我们固定一个提交，无法单凭工单时间推断线上跑的是哪一版。

### 保留原始材料和执行记录

入口会话通过 `rca_context` MCP 服务读取调查上下文和原始材料。它可以用 `inspect_reference` 查看指定提交中的源码或归档文件，取得文件摘要和原文片段。

需要运行检查时，`run_check` 用于执行策略允许的脚本。配置了测试计划的项目可以先用 `check_test_selection` 校验计划，再用 `run_tests` 执行。每次受控执行有独立回执，记录执行对象、时间、退出状态和限长输出。第一次因环境问题失败、第二次修改参数后成功，两次记录都留着。

排查时还要区分操作执行到了哪一步、用户描述的现象有没有出现，以及这个现象是否违反预期。前面的登录失败属于执行受阻，订单页的行为仍然未知。即使后来确实从订单接口拿到了 403，也要先确认这个角色是否有权查看订单，才能判断是否存在缺陷。

### 校验依据，再生成报告

入口会话通过 `submit_evidence_review` 逐项提交观察、分类、理由、证据引用和待查问题。宿主程序会重新读取引用的文件，核对 SHA-256 摘要和执行回执。启用测试范围限制时，还会审计实际工具调用。

如果 Agent 提交了两个候选原因的对比，程序会检查它们对同一组样本的预测是否有区别、与实测值是否冲突。发现问题后，程序把具体差异或反例返回给入口会话。证据仍不够时，可以保留待查项，说明还缺什么、在什么条件下可以取得。

报告由宿主程序根据通过校验的条目和记录生成，状态为 `pending_review`。这是项目里“证据门控”的含义。文件摘要相符，说明复核人能找到同一份源码。至于引用的分支在故障发生时是否真的执行过，还要看请求记录和上下文。

## 一个公开案例

[bytes.js #51](https://github.com/visionmedia/bytes.js/issues/51) 报告了一个格式化错误，千分位逗号出现在了小数部分。原 Issue 的示例参数写的是 `GB`，展示的输出却是 `KB`，所以[历史调查记录](https://github.com/yohann-li/bug-rca/blob/main/examples/github-issue-bytes-51.md)保留了两种单位的结果。

在 [bytes 3.1.0 的指定提交](https://github.com/visionmedia/bytes.js/blob/1d09eb71cc2f8488c03f730178f512d11846b14f/index.js#L112-L123)上，输入 `10241456` 字节，设置 `decimalPlaces: 4`、`fixedDecimals: false`、`unitSeparator: ' '`。

| 参数组合 | 预期输出 | 实际记录输出 |
| :--- | :--- | :--- |
| `unit: 'KB'`，`thousandsSeparator: ','` | `10,001.4219 KB` | `10,001.4,219 KB` |
| `unit: 'KB'`，不传分隔符（**对照组**） | `10001.4219 KB` | `10001.4219 KB` |
| `unit: 'GB'`，`thousandsSeparator: ','` | `0.0095 GB` | `0.0,095 GB` |

源码中，格式化函数先把数值舍入成字符串，再对整个字符串应用分组正则。去掉分隔符后，KB 的小数部分正常。换成 GB，即使整数部分只有一个 0，正则仍会匹配小数里的数字。

这份记录能解释两种输出，也保留了原工单里没法确认的内容，包括提报者实际安装的版本和完整参数。调查中还试过只对整数部分分组，得到了预期字符串。这个结果可以支持修复思路，正式补丁和完整回归仍待验证。

## 团队如何复核和使用结果

开发人员可以从报告回到源码和执行回执，测试人员可以查看当时的输入、断言和未覆盖场景。要了解调查经过，可以用 acpx Replay Viewer 查看会话、轮次、耗时和工具状态。原始材料、消息正文和执行输出留在私有归档中，默认回放只展示有限的元数据。

如果接到 GitHub Actions，项目提供了把调查和发布分到两个 Job 的示例。调查任务没有 Issue 写权限。Copilot 示例把调查任务的 GitHub 令牌通过 `COPILOT_GITHUB_TOKEN` 传给 Copilot，发布任务负责校验待发布内容和对应的事件，再把结果写回 Issue。

[项目仓库](https://github.com/yohann-li/bug-rca)里有本地 CLI、可独立调用的 TypeScript 库 `@bug-rca/core` 和集成示例。想先看看实际产物，可以直接读 [bytes.js 的 Issue 回复示例](https://github.com/yohann-li/bug-rca/blob/main/examples/github-issue-bytes-51.md#sample-issue-reply)。如果手头有适合公开的历史工单，也欢迎在 [Issues](https://github.com/yohann-li/bug-rca/issues) 里讨论哪些信息对复核最有用。

## 相关文档

- [ACP 会话分析与证据门控协议](https://github.com/yohann-li/bug-rca/blob/main/docs/acp-workflow.md)
- [调查工具、预算与执行策略](https://github.com/yohann-li/bug-rca/blob/main/docs/investigation-tools.md)
- [复现与修复验证规范](https://github.com/yohann-li/bug-rca/blob/main/docs/reproduction-verification.md)
- [运行归档与 acpx Replay 格式](https://github.com/yohann-li/bug-rca/blob/main/docs/archive.md)
- [GitHub Actions `/rca` 快速上手](https://github.com/yohann-li/bug-rca/blob/main/github-action/README.md#quickstart)
- [公开缺陷盲测评估说明](https://github.com/yohann-li/bug-rca/blob/main/cases/blind-evals/README.md)
