# 修复修正预留引起的决策上下文自失效

真实 7B 运行 `4b41bc7f-5ea8-4898-8d1c-9043ae5bd577` 在第六次调用完成后被 Graph 拒绝，原因是 `STALE_DECISION_BINDING`。原响应仍在数据库，未登记为操作；失败原件和独立评价保留在 action-scoped-prompt 回归报告中。

## 根因与修改

`discoveryRemaining()` 原来用已结算的 `review_cycle.decisions_completed` 减去派发前预留的 `review_repair.attempts_used`。实际执行顺序是 `projection → decide/预留修正 → 返回提案`，此时总完成数不变、预留数增加，错误地多出一轮探索额度。

在本次边界上，剩余探索从 2 被错误投影成 3，`reopen_targets` 因此新增重新选择目标。同一 decision revision 的上下文摘要随之变化，Python Graph 正确拒绝了不同身份的响应。单独排除 attempts_used 字段还不够，所有派生菜单也必须使用一致的计数时点。

现在初始化并持久化 `review_cycle.repair_calls_used`，仅在 `Runtime.feedback()` 结算时更新。`discoveryRemaining()` 的总计数、修正计数与收口计数都使用完成快照；预留额度继续由原计数负责，不退费、不增加总额度。INVALID、语义拒绝、缓存读取同样结算；UNKNOWN 保留预留且不冒充完成。

旧快照缺少新字段时按 0 保守投影，构建身份仍禁止换实现后直接续用旧 Run。没有静默迁移或改写历史运行。

调用链：`Runtime.projection → contextRef/reviewContext/planningReopenTargets → Runtime.decide → 模型响应 → Graph._bound_proposal → Runtime.submit/feedback`。

## 验证

- 用原失败账本重建预留前后状态：旧实现唯一变化是 `reopen_targets`；新实现两侧均为空，context_ref 相等。这是离线代码回放，不是新的模型推理。
- 两个新 PostgreSQL 用例分别覆盖语义拒绝、Schema INVALID，以及中间重启、真实剩余额度、第二次修正和接受出口。
- 所有能力循环集成测试的 `step()` 增加与 Python Graph 一致的调用前后身份核对，避免只验证 Runtime 自己接受自己生成的身份。
- 新真实 Python LangGraph + HTTP Runtime + PostgreSQL 用例从原故障边界继续三次决策，完成修正和计划审查；再次启动图直接返回终态、没有新增模型调用。模型使用确定性协议替身，不证明真实模型可修正。
- 构建、类型检查通过；相关全量 TS 574 项通过，随后新增 Graph 联调用例独立通过，合计 575 项，0 跳过；Python Graph 41 项通过。

全局选测门禁仍 CLOSED。没有新 B/C 实验、候选覆盖、Final 或修复授权；没有把真实模型错误的能力缺口主张改成可接受计划。未修改 docs/、README、被测业务或用户原有 output/。
