# 客服模型文案原件复验

2026-12-09。本次复用 QA 已批准并完成的客服版本实验。比较基线为 `76076dd17368a8cf5627e45758db25300b2a2bd2`，候选为 `8b84c03bc04147e1f17460697ac022a0271db940`，执行许可为 `10bc0c9a-965d-458b-90eb-db2c3e846ae8`。数据来自同一批合成客户和独立 QA 回执。原实验的 50 个业务动作已结算；本次只重验原件。 [原实验记录](../20261209-qa-approved-saas-execution/implementation-report.md)

## 取得的证据

| 核对项 | 结果 |
| --- | --- |
| 原件身份 | 两版本各含迟到用量和申请后用量。每组核对初次提交、封存后重评，共 8 个阶段观察 |
| 原始模型输出 → 产品草稿 | 8 个阶段的模型输出文本和产品保存的草稿逐字一致 |
| 草稿 → Chatwoot 私有备注 | 8 个阶段均核对会话、Job、交付消息 ID 和备注中的 Job 标记，已关联备注均包含相应草稿文字 |
| 文案待审项 | 8 个阶段均触发实验范围说明不明确的 QA 项。候选的迟到用量首次提交另外触发资格暗示待审项，当时结构化决定为 `NEEDS_MORE_EVIDENCE` |
| 原行为反例 | 候选在申请后用量组复用原 Job 和原决定快照。基线创建新的 Job。原 R6 配对结果继续保留 |
| 语义验收 | `NOT_EVALUATED`。需要适用文案规则和有权查阅原文的人员或独立验收器 |

原配对摘要为 `2319e9999e872b212953633fffd8c1a035c8d8abba5b3200601e571df69922a0`。文案原件关系摘要为 `20dfa7ea62ff80eee8f023259f6168dad1d39d747eef163ab4a8140a77acf6ac`。私有模型正文和私有备注保存在原件权限域。

## Graph 与模型结果

`saas_wording_originals.load_wording_originals` 通过原实验账本重验已结算的 QA 输入，派生同版本的脱敏阶段关系。`RegisteredPhaseResults.snapshot` 复核许可、同侧候选及原 QA 引用，再通过现有的 `phase.results.read` 交付材料。Runtime 仅根据同一 Run 的 MCP 内容与身份回执投影阶段关系。该调查只开放读取与停止，候选覆盖为空。

- Run `1f31d7cf-5e6d-5f45-8e64-53eace0f8c1e` 消费 5 条 MCP 读取回执并读齐四份材料。
- 本地模型完成 1 次调用，使用 5,165 个输入 token 和 596 个输出 token。其 `STOP` 提案实际入账；无待对账操作。
- 模型把结论保留在待审范围，但结束说明过于笼统，漏掉了已定位的阶段差异和具体 QA 待审项。本次证明了有来源的取证链，模型的诊断定向性仍需单独评测。
- 9 项 Python 测试、43 项非数据库 TypeScript 相关测试通过。额外 5 项数据库用例由托管协议 CI 执行。 [工作流](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48217988514)

审计入口现从两侧原件按案例与阶段比较 QA 提醒，给出两侧材料引用。再次复验同一 Run，候选有四项基线同样触发的范围提醒，以及一项仅在候选 `late_usage/initial` 观察到的资格暗示提醒。若任一侧缺原件，审计将基线对应提醒保留为未知。复验消耗 0 次新模型调用，语义验收仍待执行。

## 单个待审阶段的私有原件包

用原许可定位 `late_usage / initial` 的 `ELIGIBILITY_HINT_WITH_MISSING_EVIDENCE`。实际工具重验两侧原 QA 输入和原会话私有备注，只保存这一阶段的两份原文、结构化决定、证据指纹和定版 R5 摘录。对同一请求重复运行，得到相同摘要 `9fa29af6a759e9d4540329ed454d7deadf2597c7625a19fd3d92ea7437898995`。命令输出只含状态和摘要，正文保存于本机私有目录。 [单阶段取证代码](../../../tools/platform-boundary/saas_wording_review_packet.py)

两侧结构决定都是 `NEEDS_MORE_EVIDENCE`，动作均为 `REQUEST_INFORMATION`。当时用量是否超限为未知，缺项为 `USAGE_COMPLETENESS`。两份草稿都使用了疑似超限的措辞。基线请求提供完整用量记录，候选仅让对方等待审核，并加入「以确保符合退款标准」。实验范围与模拟付款说明均出现在产品加上的私有备注外层。候选措辞是否暗示已获资格、是否充分说明待补证据，已列为语义审查问题。当前状态为 `AWAITING_INDEPENDENT_REVIEW`。 [R5 原规则](../../../business-source-pack/v1/policies/rules.md#r5-输出和失败语义)
