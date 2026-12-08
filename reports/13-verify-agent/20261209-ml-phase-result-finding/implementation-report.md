# ML 实验原件续查与限定 Finding

2026-12-09。本轮验证同一套 LangGraph、Runtime 和有界 MCP 读工具能否消费第二个业务的真实实验回执。

## 从原许可到独立 QA

`lease_result_handoff.py` 从同一 PostgreSQL 只读快照重新获取实验许可和动作结算，匹配已接受计划、B/C、执行器与 QA 版本。它重新读取两侧各七条原始阶段回执，核对两条独立 QA 动作的输入、完成记录和观察摘要，再由原 ML Oracle 重建比较。此路径在许可撤销后仍可读已完成原件。动作数持续为 16，四次产品请求均来自原实验。

原实验基线在丢失租约后约 1.962 秒完成原受理 Job，并清理原队列记录。候选在约 15.057 秒时仍处于 `processing`，原记录仍待处理。两侧健康新请求均完成。独立结果为 `SCOPED_RECOVERY_REGRESSION`，限同一 Job 的期限与队列结算。

## 同一套 Graph 消费第二业务证据

`phase-result-config.ts` 从私有安装配置读取已登记的 ML 项目。`phase-result-worker.ts` 复核准确父规划，将原计划、配对观察与两份 QA 原件登记为新审查修订。Runtime 在 PostgreSQL 里核对父包完整内容、项目和来源。该结果审查入口使用已撤销许可的只读证据，后续无法用它签出新的执行许可。

使用固定模型提案驱动真实 LangGraph，完成一次方向更新、五次原件读取和一次 Finding 提报。Runtime 登记 `ML.JOB_RECOVERY` 范围内的反例，保留两侧原 QA 及其动作引用。Run `2fecc26c-ba84-5692-af83-c9ab9e558755` 的停止原因为 `SCOPED_FINDING_REGISTERED`。再次启动和状态查询均停在事件 39，模型调用仍为 7，读取仍为 5。根因待查，当前候选覆盖为空，Final 和发布资格均为 false。

这次验收使用真实产品、许可、QA 与 MCP 回执，模型动作由协议测试替身提供。真实模型在独立新变化上的跨业务选测与判断能力仍待评测。

## SaaS 选测进度

同期冻结的真实模型首槽结束于 `CHECK_REPAIR_LIMIT`。模型提出 `NOVEL_CHECK` 时引用了已登记的观测字段，Runtime 以 `CAPABILITY_GAP_OBSERVATION_ALREADY_SUPPORTED` 拒绝。随后两次修正均用于读取，未形成接受计划。八次调用全部结算，记录 83,019 输入与 4,048 输出 token。首槽 `QUALITY_FAILED`，后七槽 `NOT_STARTED`，本批业务实验和 Final 未开展。

## 回归

TypeScript 构建通过。本机 PostgreSQL 上的 Runtime、审查工作台、GitHub App 和状态工具共 660 项通过，零失败、零跳过。平台边界 64 项、ML 实验 5 项、Graph 45 项和 cohort 39 项通过。
