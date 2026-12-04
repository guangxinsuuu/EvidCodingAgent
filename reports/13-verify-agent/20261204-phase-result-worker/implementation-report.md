# 配对结果审查：受控启动、恢复与关闭

## 本次交付

新增 `pnpm review:phase-results run --config <private-config>` 和 `status --config <private-config>`。`run` 首次启动或恢复同一个结果审查 Run；`status` 只核对已存在身份、来源权限和账本，不启动 Graph、模型或新的 READ。当前是本地单次 Worker，不是企业常驻调度服务。

调用链为 `phase-result-cli.ts` → `loadPhaseResultWorker()` → `runPhaseResultWorker()` → 原父 Run / `LocalPhaseResultPort.bindCurrent()` → `assemblePhaseResultTask()` → MCP / Runtime → 同一 Python LangGraph。既有 `phase_review.py results` 仍负责重验原许可、原 QA 完成回执与来源 ACL；没有用手工结果文件代替原账本。

私有启动 JSON 严格包含 `schema_version=1`、`phase_config_file`、`permit_id`、`model`、`limits`。模型配置沿用 Runtime 的本地 Ollama 地址、准确模型摘要、超时、输出上限与可选 seed；预算明确给出 model_calls、reads、no_progress、plan_repairs，受现有上限限制。数据库和来源凭据从既有 phase 私有配置读取，不允许内联 token、任意 prompt、shell 命令或业务执行开关。

## 恢复与并发的不变量

- 父 Run 与 permit 决定稳定的结果审查 Run。时间、进程、端口、模型、预算变化不能生成新的消费身份。
- 专用 PostgreSQL session advisory lock 保证同一 Run 只有一个启动器。第二个启动器立即拒绝；原连接失效后不自动重连夺锁。Runtime 的事务、command_id 和原操作账本继续负责操作去重。
- 私有规格与 token 在 acceptRun 之前持久化。先写完整临时文件并 fsync，再原子 link 到目标且禁止覆盖；并发者不会读到半份 JSON。token 文件缺失时从原凭据恢复，不生成第二个 token。
- 任务、预算、模型、运行时代码、启动器与 Graph 代码、配置依赖字节都进入冻结身份。相同身份重启保留预算和终态；漂移拒绝。当前不支持自动迁移旧 Run 到新实现。
- 每次来源使用前后检查会话锁、停止信号和安装配置，并重新授权原件。模型输出仍是提案；读取 QA 结果不会生成当前候选覆盖或 Final。
- 未知或已派发但尚未确认的操作只允许原身份对账，不自动补发模型。已完成但未提交的模型提案可从原账本恢复。
- Graph 停止只终止本次拥有的子进程。外部请求已经发出后不能撤回；接收迟到响应仍保留原文、可用用量与 UNKNOWN，不返还预算。

## 故障注入发现并修复的问题

新增测试在模型返回时终止该测试 Run 对应的 PostgreSQL 锁连接。第一轮发现：客户端 Graph 退出导致 HTTP 连接关闭后，Node 的 server.close() 已返回，但 Runtime 的模型处理 handler 仍未结算；启动器可能提前关闭 Store。

修复位于 `packages/verify-runtime/src/server.ts`：跟踪已接收的异步 handler，关闭时阻止新操作并等待在途 handler 完成，再允许调用者关闭数据库。该行为也保护既有 Evidence Worker。修复后的真实 PG / HTTP / Python Graph 测试确认：迟到原文和已知 prompt token 保留、model_calls_used=1、调用 UNKNOWN、Run BLOCKED、再次启动不产生第二次模型请求。

这仍是调用边界上的检查，不是跨数据库/模型服务的原子撤销协议，也不宣称 exactly-once。已丢失的来源权限不能被状态查询绕过。本机管理员仍是信任根。

## 实际验证结果

| 检查 | 结果 |
|---|---|
| TypeScript build / typecheck | 通过 |
| 工作台完整回归 | 80 通过，0 跳过 |
| Runtime / 契约完整回归 | 433 通过，0 跳过 |
| 平台边界 | 57 通过，0 跳过，包含真实 PostgreSQL |
| Python Graph / 协议 | 41 通过 |

合计 611 项检查通过。新增 Worker 测试覆盖并发原子写、残留临时文件、token 恢复、共享目录/链接拒绝、配置漂移、同 Run 会话锁争抢、准确后端连接终止、Graph 中断后的 pending_decision 恢复、终态重启、预算和模型更换拒绝、来源撤权与脱敏摘要。

恢复测试先完成一次模型响应，故意在提交动作前中断 Graph，再用实际 Python Graph 恢复；总计仍为 7 次确定性模型响应与 5 次读取，其中 4 次为当前配对 QA 的 MCP READ。父预算不被借用，启动凭据逐字不变。测试注入了合成 QA 和确定性 ModelPort，只证明调用链与恢复协议，不计入真实模型选测质量、业务覆盖或缺陷发现率。

## 当前边界与下一步

本次没有调用真实模型，也没有新建真实 B/C 实验或把既有历史 QA 冒充新候选结果。完整真实启动仍依赖一份通过选测质量门禁、已获得许可且两侧 QA 均完成的实际实验。当前开发模型的计划质量门禁仍未达标，不能据此开放自主业务执行。

下一项实现应回到 Agent 的实验选择：检查候选实验的输入与阶段能否真正经过 diff 改动的业务分支，给出有来源的可达性反馈，再用隔离变化评估。完整语义裁决、正式 Finding、Codex 授权修复与 C1 独立复验仍待接通。

未修改 docs/ 或 README；未纳入用户原有 output/、凭据、原始模型正文、业务原件或运行产物。
