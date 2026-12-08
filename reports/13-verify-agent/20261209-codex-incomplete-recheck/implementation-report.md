# C1 未结算实验的只读状态

2026-12-09。原 Codex 复验在候选 Worker 领取步骤中断。现有配对结果接口要求两侧的独立 QA 均完成，因此缺少结果时通过专用状态入口检查原账本。

`tools/ml-inference/lease_codex_recheck_status.py` 以封存复验 ticket 和精确 permit ID 为输入。重验 C1 来源、原批准 Finding、许可范围、状态与阶段回执后，按业务顺序输出每侧的已完成、在途、未知、未开始和独立 QA 状态。UNKNOWN 保留原 action ID 以支持后续只读对账。使用不同模块读取，原 Runner 字节身份因此继续适用于历史许可。

对真实复验 `e826fed2-43e5-5657-84cf-bcd475a4c0ef` 两次只读得到相同状态摘要。C1 的 `ml.abandon` 动作为 UNKNOWN，原件不可用，其后四步未开始。两侧均没有独立 QA 完成回执。原许可已撤销，状态入口未派发动作、未跑 Oracle 比较。该状态说明调查位置，正式业务判定仍未产生。

## 接入同一 LangGraph

`pnpm review:repair-recheck` 的 v2 配置连接 C1 状态来源。装配器核对原 Finding 与三份 MCP 材料，使用实际 B→C1、C0→C1 差异。此分支开放有界 READ 和 STOP，使用独立于 QA 结果审查的 Run 和请求身份。

真实 C1 提交 `3be94802b2dae0961985f203e11a92363c6a8c0c` 的两份 Git 差异分别为 781 和 519 字节。只读装配成功得到 Run `b0a182d2-943a-5e2c-87da-497d48dae504` 的候选与原件清单。两项 MCP 测试覆盖独立 QA 原件的原有读取路径、状态快照读取及尝试混入 QA 结论的拒绝。实际诊断模型的结果另行记录。
