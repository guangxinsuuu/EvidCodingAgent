# C1 未结算实验的只读状态

2026-12-09。原 Codex 复验在候选 Worker 领取步骤中断。现有配对结果接口要求两侧的独立 QA 均完成，因此缺少结果时通过专用状态入口检查原账本。

`tools/ml-inference/lease_codex_recheck_status.py` 以封存复验 ticket 和精确 permit ID 为输入。重验 C1 来源、原批准 Finding、许可范围、状态与阶段回执后，按业务顺序输出每侧的已完成、在途、未知、未开始和独立 QA 状态。UNKNOWN 保留原 action ID 以支持后续只读对账。使用不同模块读取，原 Runner 字节身份因此继续适用于历史许可。

对真实复验 `e826fed2-43e5-5657-84cf-bcd475a4c0ef` 两次只读得到相同状态摘要。C1 的 `ml.abandon` 动作为 UNKNOWN，原件不可用，其后四步未开始。两侧均没有独立 QA 完成回执。原许可已撤销，状态入口未派发动作、未跑 Oracle 比较。该状态说明调查位置，正式业务判定仍未产生。

## 接入同一 LangGraph

`pnpm review:repair-recheck` 的 v2 配置连接 C1 状态来源。装配器核对原 Finding 与三份 MCP 材料，使用实际 B→C1、C0→C1 差异。此分支开放有界 READ 和 STOP，使用独立于 QA 结果审查的 Run 和请求身份。

真实 C1 提交 `3be94802b2dae0961985f203e11a92363c6a8c0c` 的两份 Git 差异分别为 781 和 519 字节。诊断 Run `b0a182d2-943a-5e2c-87da-497d48dae504` 通过本机 `qwen2.5:14b` 发出四次模型请求，累计 25,557 输入和 2,298 输出 token。只完成了范围材料的 MCP READ。随后三个 READ 提案重复引用证据，结构校验拒绝，Run 达到 `NO_PROGRESS_LIMIT`。B 和 C1 动作状态两份材料留在待读清单。原 C1 `ml.abandon` 动作 `86f67fde-af39-4c14-8bb5-112122af1da9` 保留 UNKNOWN，实验许可已撤销。

## 启动时核对必需原件

新的 `runLocalRepairRecheckReview()` 调用 `Runtime.intakeRepairRecheckOriginals()`。与已有配对结果通道共用 READ 预算、出箱及回执处理。复验只接受绑定的材料清单和 `MCP_REPAIR_RECHECK` 回执。读全后模型仅需解释已有观察及缺口，模型视图保留完整状态或独立 QA 正文和三版本身份。读取未知保留原操作，预算不足保留定向阅读入口。

本机 PostgreSQL 验收覆盖全部完成且重放无额外读取、首个读取回执未知且没有补发、预算不足且没有部分预留。上下文测试确认原件与结构校验反馈保留，同一回归覆盖已接入的配对结果和 C1 MCP。既有诊断保持原结果。新版代码的测试使用协议夹具，未由新的真实模型复验签出业务裁决。

## 已完成的真实 C1 复验入口

v3 的 `pnpm review:repair-recheck run` 配置读取 `CodexC1Scope.results()` 已独立验收的 B/C1 原件，再封存实际 B→C1 和 C0→C1 差异。装配器通过同一 MCP 提供范围、结论和双侧原 QA。真实复验和旧脚本校准使用各自的发布者标记。两份 QA 均核验完成之后，控制面才显示原实验的限定业务结论。

10 项协议和数据库测试通过，覆盖错来源、改原件、范围不齐和两种已完成 QA 形状。本轮也对实际未结算的旧 C1 原许可调用只读入库入口，得到 `ML_CODEX_RECHECK_COMPLETION_INVALID`，继续保留原对账状态。完整 v3 的真实正例需要新的已结算 Codex C1。
