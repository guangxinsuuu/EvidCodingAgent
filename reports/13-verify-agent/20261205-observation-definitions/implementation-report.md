# 让选测 Agent 看到工具怎样计算观察

公开 W 回归暴露了“旧快照保持不变”与“新事实应创建新 Job”之间的混淆。本轮在能力选择和计划复核上下文中提供工具的逐字测量定义，帮助 Agent 根据实际操作数判断观察是否对应假设。没有缩小可选字段、替模型挑实验或改变验收答案。

调用链：`tools/registry/observation_definitions.py` 静态读取安装侧 `project_case` → AST 确定唯一返回映射及所需局部赋值 → 生成 `phase-observation-definitions.v1.json` → `observationDefinitionView` 重验安装合同、源码与片段摘要 → `capabilitySelectionCatalog` / `planningContractView` → 原 ReAct 模型决策。模型仍自行选择；原准入、有限修正与独立评价保持职责。

当前视图包含五项测量、retry/eligibility 的局部定义及准确行号。例如 Job 身份比较与 before/old_after 的 context 比较来自原工具源码，没有人工把输出改写成候选结果。片段不代表完整验证流程或数据依赖证明；既有阶段前提继续有效。Python 不导入或执行工具/候选，遇到多返回分支、重复字段、局部重赋值、未知依赖或超限时明确拒绝登记。Runtime 拒绝合同、实物、片段漂移，也不允许调用者修改返回视图来改动安装登记件。

登记件摘要与新的投影模块加入 Runtime 配置身份；旧 Run 不能在更换说明后继续冒充同一实现。能力合同与 R6 断言原值未改，MCP 执行接口和业务权限未扩大。这是工具定义的来源绑定，不是企业远程证明，也不是业务正确性裁决。

新评测组 `measurement_gate` 预先固定 X/T/U/V。X 是同一已知准入家族的新语法变化，T/U/V 保留先前未进入模型的源级定义。它们不是新业务分布，不能据此宣称跨业务泛化。仍要求三项正例各两个 seed、真实接口负例两个 seed，负例语义另审；不降低门槛、不重试 UNKNOWN、不挑最佳结果。

最终源码验证：构建、类型检查通过；638 项 TypeScript/PG/HTTP、83 项注册装配、49 项目录、41 项 Python Graph、35 项驱动/评价/组控制器检查通过，共 846 项，0 失败、0 跳过。固定 Provider 与测试原件只验证协议。本提交尚无新说明版本的真实模型结果；W 的原失败和成本保留。

未修改 docs/README；未执行业务实验，没有新候选覆盖、Final、Codex 修复或发布。质量门槛仍 CLOSED。
