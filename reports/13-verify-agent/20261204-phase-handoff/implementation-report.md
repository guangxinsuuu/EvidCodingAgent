# 已接受阶段计划的实时账本交接

本次把主图的 ACCEPT_PLAN 连接到一份可供执行准入复核的准确交接件。它仍不执行产品，不自动授予实验或发布权限；没有修改 docs/README。

调用链：`review_handoff.py main → load_handoff → read_review_snapshot → buildAcceptedPhaseHandoff → compilePhasePlan → 私有交接件`。

- 只读 PostgreSQL REPEATABLE READ，在同一截面取得准确 Run、操作和调用记录。固定 SQL 与表名，不读取 token_hash、模型请求或 DSN 到输出。操作/调用数量及总快照大小有界。
- TypeScript 复用既有协议、能力、确认与编译器，重新校验准确 B/C、冻结包摘要、当前计划依据、接受操作与原草案。
- 对原模型 wire 响应重新展开和解析；核对身份、消费状态与提案一致。编译内容、预测/要求语义、计划摘要也必须与原操作及当前状态一致。UNKNOWN、未派发、取消后的 Run、过期依据及替换后的编译计划不能交接。
- 输出绑定 Run、候选 epoch、依据 revision、event 序号、准确版本、草案摘要和接受操作。文件仅能一次创建在私有 artifacts 目录，不能覆盖旧件。
- 交接件明确 `execution_authorized=false`，要求下游重新核验来源访问与部署。它不是签名执行许可，也不抵御拥有数据库写权限的本机操作员。

验证：418 项 Runtime 测试通过、0 跳过；27 项平台边界测试通过；typecheck/build 通过。已有真实 PG 阶段协议测试新增了计划内容替换、原响应替换、未消费调用、UNKNOWN、取消、重复接受和依据漂移的拒绝检查。完整 Python → PG → Node CLI 成功导出一份协议测试 Run 的交接件；该 Run 使用合成 Provider，不能当作真实模型规划能力证据。

仍待完成：执行授权与预算预留、准确 B/C 的新部署/对象、将执行/独立 QA 结果送回同一个 Agent 循环。当前交接功能没有增加当前候选覆盖或 Final 资格，也没有把已知归档转成新实验。
