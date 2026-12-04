# 配对实验结果接回同一 ReAct Runtime

## 已实现与入口

真实控制器的 `phase_review.py results` 导出现在绑定父规划包摘要。`RegisteredPhaseResults` 现场重验原件后，`assemblePhaseResultTask()` 创建同一审查请求的后继 revision。`phaseResultRunId()` 由父 Run 与许可产生稳定 UUID：启动时间、模型、预算和材料变化不能用于重置消费身份。

`continueLocalPlanning()` 只允许保留原包所有规则、代码、来源与工具合同的本地续查。恢复原 revision 与材料集合后必须与父包摘要完全相同；仅 ID 相同、正文变了也拒绝。它不把 LOCAL_CALIBRATION/PENDING 升级成公司批准，不授权业务执行、修复或发布。

`McpPhaseResultSource` → `Runtime.acceptRun()` / `authorizeSources()` / `drainReads()` → 同一 Python LangGraph。Runtime 先核对登记端口、准确 Run、父包摘要和后继 revision，再登记独立预算；实际结果 READ 通过 MCP，不回退为内存成功。原规则等静态材料继续按已有来源访问机制处理。

主图先读适用规则，再读比较观察、原计划和两侧 QA 的问题原件。没有完整、当前候选 epoch 的 MCP 回执，不能进入下一轮能力选择。父 Run 回执、UNKNOWN、内存读、错误摘要和半页读取都不能消除此缺项。后续实验仍是 Agent 的提案，原 QA 的 REVIEW_REQUIRED 不会由读取动作自动消除。

## 故障与恢复语义

- 许可撤销不抹掉既有完成事实；资料权限失效则拒绝使用旧材料和旧上下文。
- 模型调用前后都检查来源权限。返回后丢失来源权限时，原文和已知 token 消耗留在私有账本，调用保持 UNKNOWN、Run 为 BLOCKED，不消费迟到提案或重新派发。
- 修复了这一返回端拒绝路径原来只留原文、漏记可用 token 消耗的问题。缺失或不合法计数为 null，不补零。
- 重放同一 Run 保留消耗和终态；更换预算触发 RUN_IDENTITY_CONFLICT。
- 不继承父 Run 的覆盖、PASS、Final、修复授权或发布权限。

## 实际验证

| 检查组 | 结果 | 范围 |
|---|---|---|
| TypeScript | 类型检查、构建通过 | 新端口、任务装配、Runtime 接入 |
| Runtime | 433 通过，0 跳过 | PostgreSQL、预算、恢复与既有门禁回归 |
| 工作台 | 73 通过，0 跳过 | 包含新的 MCP / 任务绑定 / 同 Graph 集成 |
| 平台边界 | 57 通过，0 跳过 | 原回执、许可及真实 PostgreSQL |
| Python Agent | 41 通过 | 既有 Graph / 协议测试 |

新的端到端协议测试实际启动本机 MCP HTTP、Runtime HTTP、PostgreSQL 和 Python LangGraph，消费四份合成 QA 材料，通过 7 次确定性 ModelPort 响应结束。另一个测试在模型返回时撤销来源权限，验证真实持久化保留消耗、原文、UNKNOWN 与阻塞状态。测试替身没有真实模型推理能力，合成 QA 不是业务实验。这两项不能作为候选覆盖或未知问题发现率。

## 真实模型结果及边界

新冻结开发运行 a6b210f4-a6cb-41c1-8891-a6549a684ac4 使用已安装 qwen2.5:14b。观察到先读 R6，再读函数结构，随后两次选择 retry_reused，中间一次额外 READ；7 次调用后因 MODEL_EXECUTION_UNCERTAIN 停止。没有接受计划；独立关系评价 supported_plan=false。它是已暴露开发样本，未更改评测答案或以手写计划替代模型结果。

当前成果是可被同 Graph 使用的结果端口与任务装配 API，并有真实基础设施上的协议集成记录。尚无新的真实 B/C 配对实验被该 Graph 消费，也没有常驻结果审查 Worker/独立启动 CLI。完整业务语义裁决、正式 Finding、Codex 修复与发布仍未连通。选测质量门槛仍未满足，后续实现不能据此开放自主业务执行。

本轮未修改 docs/ 或 README，保留用户原有 output/。私有模型正文、业务原件、连接文件未纳入提交。
