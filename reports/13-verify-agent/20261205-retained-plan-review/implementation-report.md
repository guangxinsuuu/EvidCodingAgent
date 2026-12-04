# 在有限修正中审查原草案

W 的真实运行暴露了一个控制回路不一致：已有 BOUND_PLAN 后错误声明能力缺口，Runtime 进入修正池，却关闭 ACCEPT_PLAN、开放 PLAN_DRAFT，而主图仍处于 REVIEW_BOUND_PLAN。模型最终重复原计划并触发 NO_PROGRESS_LIMIT，未完成审查。本轮补齐这条边，保留全部原失败和成本。

`canReviewRetainedPlan` 只在能力优先模式、待修动作为 NOVEL_CHECK、原草案/选择/依据仍然有效时成立。此时原生菜单开放 ACCEPT_PLAN，关闭重复 PLAN_DRAFT；有足够原额度且需要明确改动时仍可 REOPEN_PLANNING。模型必须自己审查准确的原草案，或者调查、提出具体缺口、停止；没有自动接受。新 READ、假设/选择/规则变化继续使旧草案失效。

调用链：reviewContext/allowedReviewActions → 原生模型菜单与 repair_focus → Runtime.submit/reviewProposalError → 原草案精确引用 → 同事务保存接受与 REJECTED_GAP_WITHDRAWN_BY_PLAN_REVIEW 事件。原 NOVEL_CHECK 保持 REJECTED，原 PLAN_DRAFT 身份不变；修正调用在原有限池记账，不返还、不增加、不借此更改规则或产生业务覆盖。

同时修正 Cohort 分类：driver 的 exit_code=2 可能只是正常 STOPPED/BLOCKED。需结合 Graph 正常退出、终态、完整账本和三个自建进程的确认清理判断是否可评价；符合条件就进入原独立评价器，失败仍计入质量分母。真正缺原件、清理不明或工程错误仍保留工程失败。UNKNOWN 从原模型账本判断，不补发。汇总已知 token，并单独保留用量缺口，不能把未知消耗当作零。

验证：build/typecheck 通过；634 项 TypeScript/PG/HTTP 完整回归、41 项 Python Graph、34 项驱动/评价/控制器检查通过，共 709 项，0 失败、0 跳过。新增 PG 用例验证明确撤回错误缺口、原计划不重写、跨重启接受、消耗不重置、原拒绝保留，以及新证据后旧草案仍被拒绝。固定 Provider 回复不计模型质量。

本次没有重跑模型，没有改变 W 原结果。W 的独立评价仍失败，七个剩余槽位未启动；质量门槛继续 CLOSED，没有新 B/C 业务执行、覆盖或 Final。未修改 docs 或 README。
