# 对照在版本内与跨版本的比较

2026-12-09。实际 SaaS 首槽的独立见证为 B 主组真、B 对照真、C 主组假、C 对照真。同一个 `control_relation` 无法同时表达候选内两组的差异和对照跨版本的不变性。原槽保留已接受实验和原有 `control_relation_matches=false`。

原生 Schema 为有充分来源支撑的计划使用 `source_forecast_axes_ref`。Runtime 从准确主组、对照和已读源码扩展预测，编译器分别绑定三个关系。B 内主组与对照为 `SAME`，C 内为 `DIFFERENT`，对照跨 B/C 为 `SAME`。从冻结规则得到的 `expected_value` 仍独立要求候选主组为真。未提供有效来源的请求无法开启新版关系。

MCP 在重读原始运行与 QA 回执后输出 `versioned_control_comparisons`。它使用四个实际观察分别计算命中情况，缺失时返回 `INCOMPLETE_PAIR`。已封存的原回执与 Python 执行器摘要沿用，旧提案仍可逐字段重编译。

用首槽保存的准确草案、规则、源码和独立见证做离线回放，证明旧计划原样重建，新计划的三个维度分别匹配独立见证。本次未重发首槽的模型调用，也未以此授予实验许可、业务覆盖或 Final。

隔离工作树中，TypeScript、真实 PostgreSQL 与 MCP 全量回归先通过 668 项。固定私有归档用例挂载准确原件后单独通过，总计 669 项通过。LangGraph 45 项及 cohort 41 项通过。

冻结评测继续在原主工作树运行，本改动使用独立工作树和开发分支交付。
