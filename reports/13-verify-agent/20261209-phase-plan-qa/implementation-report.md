# QA 审阅 Agent 停止前的绑定实验计划

2026-12-09。真实 SaaS Run `d269d3e2-bb83-4738-97d1-3bafffdb9cf4` 已形成可编译的计划，并因仍需验证重试行为而停止。现在可以把这份原草案交给指定 QA。模型停止、QA 判断、独立执行准入和业务结果各自保存。

## 工作台与账本

`loadLocalPhasePlanReviewSource()` 从同一 PostgreSQL 只读截面读取 Run、计划动作、停止动作和原模型回执。`buildRetainedPhasePlanReview()` 重新编译，核对当前候选、同一选择、原提案及草案摘要。对未完成操作、旧版本、篡改回执或停止理由有明确拒绝。已有 Agent 接受计划的交接名称和摘要保持兼容。来源配置存在时每次查看或批准重做访问检查。

工作台通过私有 `phase_plan_review_files` 登记要审的固定 Run、B/C、来源和 QA 身份。服务端限制为被指派租户内的 QA。决定的效果为同意送实验准入或要求修订。相同命令键重试返回原决定。撤回作为第二条账本记录，可以在源暂时不可用时进行。浏览器刷新保留原提交和幂等键。

## Chrome 实际验收

实验身份打开真实草案，查看 B/C、原停止原因和完整阶段。主组是 `post_claim_usage`，对照是 `late_usage`，观察是 `new_job_created`。同一规则下的 `R6:SAME_OPERATION_REUSES_JOB` 与 `R6:OLD_SNAPSHOT_IMMUTABLE` 仍无本次草案，R3 和 R6 都等待当前候选的业务验证。

浏览器先登记同意送审，后撤回。PostgreSQL 对账恢复两条原记录，审阅对象为 `38ed40c3d3727ca6a31bc2e7fd26cdc3bd04afe663d91c176f7f61a699effdb5`。原 Run 仍为 `STOPPED`，模型调用数仍为 7，覆盖为空。实验执行与发布授权均为 `false`。该案例使用本地 QA 实验身份，原计划来自实际模型，业务执行许可仍待通过 Executor 的独立准入。

TypeScript、真实 PostgreSQL、Workbench 与 GitHub App 全量回归 673 项通过，零失败和跳过。包含草案前后绑定、跨租户与角色拒绝、并发提交去重、断源恢复和撤回。
