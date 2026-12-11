# GitHub PR 计划交接到 QA 工作台

2026-12-11。App 的可选 `qa_phase_reader` 在独立回环端口提供只读计划。每项安装授权固定仓库数字 ID、PR 编号和凭据文件。Workbench 通过 `github_phase_plan_review_files` 安装来源，指定租户、项目、QA 人员、Run 和计划摘要。Workbench 的安装凭据支持读取这一个 PR 的计划。App 私钥与 Runtime token 保留在原服务。

计划读取沿用 `readCurrentPhasePlanForQA()`。App 在前后两次读取 GitHub PR，中间从 PostgreSQL 一致性截面核对原模型提案、成功编译和接受回执，再确认本机审查指针与权限。Workbench 复核安装文件和计划摘要，使用原 QA 账本管理人员决定。页面显示 PR 编号和目标提交。对计划详情和决定提交单独适配回读时限。

`review:github-phase-approval` 通过 `--review-config`、`--workbench-dsn-file`、`--review-id` 和 `--expected-draft-digest` 核对已登记的同意。输出绑定当前 PR、原计划和 QA 命令。业务派发仍需单独通过双侧实物和独立执行准入。现有历史许可继续使用原本机来源协议。

## 验收

54 项 App、Workbench 与前端回归通过。新的集成场景使用验签收件、真实 Git 装配、LangGraph、回环 HTTP 和 PostgreSQL。GitHub 与模型供应商由测试替身提供。主实验和对照由已接受的计划进入工作台。错误凭据和越权方法被拒，另一租户无法查看。目标提交改变后，旧草案停用并拒绝新同意。恢复同一版本可以登记决定，随后重新换版仍能撤回。同意凭据在当前版本可经 CLI 核对，换版或撤回后失效。此次验收只运行规划及人审。

真实 Chrome 用分配给本任务的 QA 身份登录，通过实际点击登记同意。模拟 PR 目标提交改变后，刷新页面只能查看决定和撤回。浏览器实际提交撤回，另一个租户查询同一审批返回 404。Chrome 使用上述真实 LangGraph 和隔离 PostgreSQL 流程，GitHub 远端为测试替身。验收回执在 `artifacts/phase-experiments/20261211-github-qa-browser-Kpv5mg/browser-acceptance.private.json`。

另外使用真实 ProofGateAgent 安装从 `guangxinsuuu/EvidCodingAgent` 取回 `7a282c3` 和 `5124dc1` 两个准确 Git 对象。两棵树与本地原提交一致，比较包含 14 个文件。原生取证配置没有 checkout 候选。私有回执位于 `artifacts/phase-experiments/20261211-real-proofgate-source-fbBpl3/source-read-back.private.json`。客服私有仓库的授权和真实签名投递仍待完成。

[App 计划读取口](../../../apps/github-app/src/phase-qa-reader.ts) · [工作台安装来源](../../../apps/review-workbench/src/github-phase-plan-source.ts) · [人员决定回读](../../../apps/review-workbench/src/github-phase-approval-cli.ts)
