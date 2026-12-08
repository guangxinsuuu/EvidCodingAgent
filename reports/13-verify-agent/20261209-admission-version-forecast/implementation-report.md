# SaaS 源码预测的版本侧绑定

2026-12-09。上一批 Run `3977800c-ef85-4672-9aca-109f1f74761f` 已用真实模型取得准确的 R6 选测及 `new_job_created` 观察，但原草案和两次修正均将基线与候选的预测填反。Runtime 三次拒绝，首槽 `QUALITY_FAILED`。八次调用全部结算，共 82,031 输入和 3,907 输出 token，其余七槽按冻结规则未启动。

`admissionForecastFields()` 从同一已读、可区分的源码工况派生两个版本侧的预测字段。上下文在起草动作可用时展示准确主组、对照、B/C 提交和独立断言。编译器使用同一字段映射，逐个定位预测冲突。原生 Schema 继续允许模型提出自己的字段值，错误预测仍会被拒绝。该信息属于有条件的源码预测，实际业务观察仍由 Runner 和独立 QA 取得。

使用上一次首槽的原始回执和已拒草案做离线重投影。已读主工况为 `post_claim_usage`，`expected_baseline=true`，`expected_candidate=false`，R6 的规范 `expected_value=true`。编译器同时返回两个具体冲突路径，未重发原模型调用。TypeScript 构建、665 项回归、45 项 Graph 测试和 39 项 cohort 测试通过。

新批次锁定一条从未派发的 Job 分配变化与三条此前未启动的同业务预登记变化，四组候选各两枚 seed。原独立见证和失败停止规则沿用。冻结策略摘要为 `564b240114edec2f301952568d91e0287a589f5c2ac83accaa52af7c5dad882c`，新首槽 Run 为 `3f4c894b-17c4-4c29-8d45-8f6802a582cd`。交付时真实模型仍在执行；尚无本批业务执行、覆盖或 Final 证据。
