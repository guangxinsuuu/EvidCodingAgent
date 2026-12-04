# 按要求限定人员澄清范围

本轮解决的是 Agent 在已绑定规则断言后，仍把“候选实际是否满足它”交给人员回答的问题。`reviewClarificationPolicy` 由模型上下文、原生输出 Schema 和 Runtime 提交门禁共同调用。当前选择及其规则断言有效时，该观察的经验性未知应通过实验解决；其他已读规则的歧义和已登记的全局/局部缺项仍可澄清。选择过期、规则来源不匹配或没有固定规范断言时，不套用这项限制。

模型须在 CLARIFY 的 requirement_refs 中明确可澄清范围；仅有全局缺项时允许空范围。生成端枚举与接收端独立校验一致。拒绝回执指出 clarification_policy.targets，并保留原始问题和成本。STOP 始终保留，不会强迫接受草案，不会自动执行或产生 PASS。这不是自然语言语义裁决器：指向合法要求的自由文本仍需人员判断，不能以字段绑定声称内容充分。

调用链：Runtime.decide → contextView/reviewContext → reviewClarificationPolicy → reviewModelSchema/projectDecisionPrompt → 实际模型请求；Runtime.submit → reviewProposalError → 同一范围策略 → PostgreSQL 原提案及拒绝/澄清/停止回执。

构建和类型检查通过。完整 43 文件回归为 630 通过、1 个新增测试失败；失败来自测试误把 allowed_actions 当作运行投影字段。改为核对真正发给 Provider 的 context_view 后，两个相关 PostgreSQL 用例通过，最终 631 项不同检查均通过。没有修改生产行为以迎合测试，没有对未改代码重复完整回归。34 项直接相关单元检查也通过。协议替身仅用于门禁、原件保存和恢复验证，不计入真实模型质量。

规划质量门槛继续 CLOSED。本轮没有真实模型重跑、被测业务运行、当前候选覆盖、Final、修复或发布授权。未修改 docs 或 README。
