# 坏图片 Finding、隔离编码与范围续单

2026-12-09。两份本地合成候选均使用固定 ML 基线 `61126f3e34832d1c4b13959f1416f1127b4abefc`，各自保存模型调用、实验许可和独立 QA 原件。工作台通过注册的实验室身份录入批准。 [现有坏图片配对验证](../20261209-ml-invalid-image/implementation-report.md)

## 第二份候选与真实 Finding

候选 `f683c513b24b57dca06aced362840253d1e0a8f2` 保留坏图片的 `failed` 终态，同时移除了失败标记。定向规划只提供 `ML.INVALID_IMAGE` 义务。真实模型 Run `42307ab5-0ead-4aca-a92c-4b4b2c811d3d` 读两份材料，6 次决策全部结算，输入 43,950 token，输出 3,033 token。模型选中可执行的坏图片／正常图片对照。它对基线主组预测失败，对候选主组预测通过，两个预测均与实际相反。

独立原生许可 `362cf35e-52cf-44be-8112-f2b17ebbd4d2` 下，基线坏图片为 `failed` 且有失败标记，候选为 `failed` 且无失败标记。两侧原条目都结清，随后合法图片各完成 5 个预测。14 个动作结算，两张网络和八个容器已清理，许可已撤销。真实模型在结果 Run `f97781e9-cd99-56ce-bddb-d3326d867ff7` 取得 5 个 MCP 原件窗口，消耗 9,804 个输入 token 和 546 个输出 token。独立门禁登记 `finding:c7a77009-edb4-4be5-8d36-cfa1da479159`，审计重建证据摘要 `e338803939ed304780b754482c7916b19f605109fe56790e6d3ac675386b588b`。这是一项限定反例，模型预测和原断言的实际观测都保存在账本中。

## 实际编码调用与人员交接

| 输入和协议 | 模型给出的结果 | 输入／输出 token |
| --- | --- | --- |
| 第一份候选，v2 有界源码和差异 | `SCOPE_CHANGE_REQUEST`。定位到异常分支的状态改动，未给出编辑 | 1,646／110 |
| 第二份候选，v5 加定版规则和脱敏终态 | `SCOPE_CHANGE_REQUEST`。定位到失败标记未写入，仍未给出编辑 | 2,335／77 |
| 第二份候选的唯一 v6 续单 | 请求读取已交付的 Worker 源码行段，回执为 `PROPOSAL_REJECTED / REPAIR_CODEX_SCOPE_REQUEST_UNSUBSTANTIATED` | 2,376／120 |

新版修复上下文将 Finding 已核对的规则、两侧 Job 终态、失败标记、预测数和结清标记固定在审批对象内。v6 要求范围申请带确切缺项类型和引用。续单从原已结算范围请求登记，保持同一候选、Finding、审批责任人、可写文件和运行上限。续单单独决定，只能登记一次。实际实验中未批准派发被拒，批准后才调用 Codex。原提案、成本和原批准均保留。 [修复上下文](../../../apps/review-workbench/src/repair-behavior-context.ts) [续单账本](../../../apps/review-workbench/src/repair-approvals.ts)

## 独立复验的实现与证据缺口

C1 票据入口对三次原尝试均返回 `REPAIR_RECHECK_CANDIDATE_REQUIRED`。回查读取了原账本，未重新调用模型。

C1 原生复验适配器会核验实际授权、发送回执和封存 Bundle，再分配新实验身份与许可。读取端按当前候选重建 B/C1 原件和修复前后两段 Git 差异，由现有 LangGraph 消费。目前三次真实编码均未产生 C1，因此坏图片复验适配器仍待真实候选的正向验收。旧租约 C1 的历史读取仍能重建原回执和原模型 `UNKNOWN`。本轮修复接入的 25 项定向用例及后续续单的 16 项用例全部通过，其中包含 PostgreSQL 并发、旧批准与范围协议。 [新 C1 原生复验入口](../../../tools/ml-inference/invalid_image_codex_recheck.py) [复验 Graph 入口](../../../apps/review-workbench/src/repair-recheck-worker.ts)

## 从同一候选原件定位编辑

`codex-local-stdio.v7` 认证新的模型输入形状。它从已批准文件的 B/C0 Git 差异计算候选行号，再逐字核对候选 Blob，选出可唯一定位的 `before` 文本。缺原件、重复文本、摘要冲突时不给锚点。所有编辑仍由宿主核验可写文件和准确替换。旧批准继续绑定原通道，新的通道需要自己的审批身份。

在真实隔离候选 `4fccee1bd20b4f02cef9c9f09e2ec8863cffd53d` 的 Git 版本上取得一个唯一锚点，位于 Worker 第 61 行。17 项编码协议与 PostgreSQL 批准回归通过。 [源码锚定](../../../apps/review-workbench/src/repair-edit-context.ts)

## v7 实际生成 C1 并通过限定原生复验

结果审查 Run `5b803284-f83f-5ec9-a7b0-2123654c6b12` 使用 6 个原件读取回执，3 次真实模型决策登记 `finding:7214978b-00c2-4669-b1f8-59ad2c159236`。模型输入 29,684 token、输出 1,438 token，所有调用结算。独立只读审计重验 Finding 依据。原缺陷为坏图 Job 到时限仍为 `processing`，同时 Redis 条目已结清。

本机实验身份批准了一个确切可写文件。批准前 `run` 返回 `REPAIR_APPROVAL_INACTIVE`，批准后实际 Codex v7 用 2,414 输入和 137 输出 token 封存 C1 `c75267661dac264966bc467630fadd147b5ced42`。再次准备票据得到同一身份，再次调用运行入口只回读原收据。C0 到 C1 改回异常终态写入，最终树与稳定 B 相同。此样本验证一个独立引入的回归及修复闭环。

新许可 `a97fdb94-5495-4d22-9b3b-9514b9070a8c` 下重跑 B/C1。修改验收证据摘要并重算票据整体摘要仍无法准入。C1 坏图片在 1,291 ms 后为 `failed`，有错误标记，原条目结清。随后正常图片获 5 个预测，状态 `done`。四组观察均满足限定断言，独立结果是 `SCOPED_INVALID_IMAGE_BEHAVIOR_PRESERVED`。14 个动作完成，两个隔离环境的容器和网络全部清理，许可已撤销。复验原件摘要 `6b237d5e8a7105bd56e6f5d48dc57c508d9ed04113c8392790287b8ef7649ca1` 可用原票据重建。

复验结果 Run `17a34678-457f-5f64-ae56-5beb7837daff` 读齐 4 份当前 MCP 原件。收尾模型等待响应头约 180 秒超时，账本留存一个 `UNKNOWN` 调用及未知用量。只读审计保留独立 QA 的限定通过和 Graph 的 `BLOCKED` 分别可查。

新运行在坏图复验原件齐备、当前候选和许可完全匹配、独立 QA 已形成确定结论时，由 Runtime 同事务登记 `SCOPED_NATIVE_QA_RECHECK_RECORDED`，主图回读终态。原件缺失、当前 Run 未完成和未知调用继续按原流程处理。实际 PostgreSQL 夹具验证并发重放只写一条结算事件、模型调用为 0。9 项 TypeScript 复验用例和 24 项 Python Graph 用例通过。
