# C1 未结算实验的只读状态

2026-12-09。原 Codex 复验在候选 Worker 领取步骤中断。现有配对结果接口要求两侧的独立 QA 均完成，因此缺少结果时通过专用状态入口检查原账本。

`tools/ml-inference/lease_codex_recheck_status.py` 以封存复验 ticket 和精确 permit ID 为输入。重验 C1 来源、原批准 Finding、许可范围、状态与阶段回执后，按业务顺序输出每侧的已完成、在途、未知、未开始和独立 QA 状态。UNKNOWN 保留原 action ID 以支持后续只读对账。使用不同模块读取，原 Runner 字节身份因此继续适用于历史许可。

对真实复验 `e826fed2-43e5-5657-84cf-bcd475a4c0ef` 两次只读得到相同状态摘要。C1 的 `ml.abandon` 动作为 UNKNOWN，原件不可用，其后四步未开始。两侧均没有独立 QA 完成回执。原许可已撤销，状态入口未派发动作、未跑 Oracle 比较。该状态说明调查位置，正式业务判定仍未产生。
