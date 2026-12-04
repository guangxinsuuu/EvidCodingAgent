# 将纯函数实验的两组覆盖值改为成对因素输入

两项开发回归在 Provider 兼容性修正后各完成 6 次模型调用；两项均在 3 份相同输入/对照草案后触达 CHECK_REPAIR_LIMIT，没有已接受计划。模型复制 20 项默认字段到两组，未形成区分因素。服务错误消失不能被解释为规划质量通过；两份失败已由冻结评价器记录，仍是公开样本回归。

本次仅改进 CAPABILITY_FIRST 的纯函数原生生成接口。模型以显式 `PAIRED_OVERRIDES_V1` 提交 1–4 个 `input_contrasts`，每项包含同一个真实字段的 main_value/control_value；最多 4 个 shared_inputs 保存必要公共覆盖。省略的字段沿用既有冻结夹具，通常 shared_inputs 可为空。

调用链：`reviewModelSchema → 模型原 wire → expandReviewModelBody → expandPairedInputs → 共享提案解析 → compilePlanDraft/绑定器`。所有具体字段、主组/对照值、断言与预测仍由模型选择。展开器只复制显式值，不更改相同取值、不覆盖重复项，也不为模型补充标准实验。原 wire 永久留在调用账本，展开后提案仍走原输入类型、控制组差异和变化关系检查。

编码未知、混用原数组、缺字段、字段类型不符或多余嵌套属性不会被静默清洗。原历史提案/DIRECT_DRAFT 保留兼容性；阶段能力继续使用真实登记的 case profiles，不强行套入纯函数覆盖语义。新模块摘要加入 Runtime 身份，旧 Run 不可被新实现接管。

Typecheck 通过，422 项 Runtime 测试通过、0 跳过；13 项独立评价器测试通过。真实 PG 测试确认同值对照仍拒绝，修正调用保留预算，改变控制值后才形成绑定/接受，原 wire 与展开值逐项一致。生成 Schema 测试覆盖实际输入类型与混合编码拒绝。

本报告交付点尚未取得新接口的真实模型质量结果，不能宣称改善成功；下一批仍按开发回归标记，合格后才引入新的隔离变化。当前没有新增候选业务覆盖、Final 或发布权限。docs 和 README 未修改。
