# 模型动作名称与能力缺口边界

真实 Q 回归显示：模型已发现代码中的事实变化判断被改坏，却把“需要执行新实验”误解为“工具缺少观察字段”。本轮将 CAPABILITY_FIRST 模型接口中的 `NOVEL_CHECK` 命名为 `DECLARE_CAPABILITY_GAP`，与 `PLAN_DRAFT` 明确区分。这个修改只改善接口表达，尚不证明模型表现改善。

调用关系：`reviewContext` 提供当前动作和名称版本 → `reviewModelSchema` 约束生成 → `projectDecisionPrompt` 投影相同名称 → ModelPort 保存原始响应 → `expandReviewModelBody` 机械反解名称 → 共享 v3 解析器与原有 Runtime 能力门禁。历史账本仍保存 `NOVEL_CHECK`；原始模型响应保持 `DECLARE_CAPABILITY_GAP`。条件分支的名称也按同一规则反解。未知字段和非法权限保留给原解析器拒绝，转换层不会填写计划、替换模型理由或选择动作。

新模块 `model-action-names.ts` 的构建摘要和名称版本进入 Runtime 身份。局部提示和完整提示回退均使用同一名称，避免 Schema 与提示冲突。DIRECT_DRAFT 兼容路径未启用别名。解析错误仍只消耗原有、有限的修正额度。

验证：构建和类型检查通过；626 项 TypeScript 测试、41 项 Python Graph 测试、18 项驱动/评价测试通过。真实 PostgreSQL 集成检查覆盖原始响应保留、名称反解、非法缺口修正、最终缺口提案，以及模型上下文/Schema/提示的一致性。它们验证工程协议，不能替代真实模型选测评估。

新增预先定义的 `action_name_gate` 隔离合成组：S/T/U 为三个可区分变化，V 为固定能力无法区分的负例。测试核对源码与以前所有组不同，并验证对照关系和负例所缺的输入维度。仍属于同一业务准入家族，不能称为企业随机发布样本。运行前必须冻结代码、样本、模型、seed、预算和失败停止规则；门槛继续为三个正例各两次及负例两次。公开 Q 不重新计作未见样本。

当前规划质量门禁保持 CLOSED，本轮没有实际 B/C 业务执行、候选覆盖、Final 或修复授权。前一次真实模型失败及其全部已知成本另存于 `20261205-repair-context-live` 报告。
