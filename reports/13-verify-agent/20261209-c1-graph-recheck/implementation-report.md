# 修复候选 C1 的独立复验审查

2026-12-09。本轮把已完成的本地 ML 复验接到 Project 2 的现有 LangGraph 和 Runtime。C1 来自受控脚本替身，接着在独立本地实例对 B 和 C1 执行真实的同一 Job 恢复实验。比较基线 B 为 `61126f3e34832d1c4b13959f1416f1127b4abefc`，原失败候选 C0 为 `77f271b9ca0be775a58aa1ffae40d1a4d054349b`，C1 为 `c6688eb066c0ab16b04754a648b0e879aaee1c87`。B 与 C1 的源码树相同。C1 仍有不同提交、独立实验和独立审查身份。

## 入口与权威边界

`pnpm review:repair-recheck run --config <private-file>` 从受信的阶段配置和原 Finding 动作读取业务义务，用新许可从独立 QA 账本重新取得 C1 原件，再由 `assembleNoDiffRepairRecheckReview()` 建立新任务。Runtime 复核同项目的原查核义务、规则材料、已登记合同与三个 Git 版本。四份原件经过 `repair.recheck.read` 从 MCP 返回，分别是复验范围、QA 限定结论、B 的观察和 C1 的观察。MCP 按新 Run、许可、源摘要和行范围读取，权限与原件在请求前后重验。

首次启动和同版本恢复共用 PostgreSQL 会话锁与私有启动规格。`status` 对账已有 Run。它允许查看原授权内的读结果，保留有效预算和未知操作。新的构建、模型配置或许可会使已有启动身份无法重用。Agent 可以读取材料或停止，整体候选覆盖和 Final 仍保持未核实。这里交付的是 B 与 C1 源码树相等的本地复验路径。

## 本地实测

普通 LangGraph 使用脚本化的动作提供方，4 次选择读取后选择停止。Run `f47772bf-90fa-5f1e-9dff-4488a17b96d6` 绑定原 Finding Run `2fecc26c-ba84-5692-af83-c9ab9e558755`、C1 独立实验 `ae4aaeab-010f-5921-9384-56ce13b14002` 与原件摘要 `a1eb67c3584efbb073f81c6679180423e35fdab6aaecf6bbdcc0c6627101c579`。独立 QA 的受限结论为 `SCOPED_RECOVERY_PRESERVED`，B 的同一 Job 恢复为 2.477 秒，C1 为 2.519 秒。读取回执均来自 `MCP_REPAIR_RECHECK`。

随后用加强后的门禁对账原 Run，四个阅读回执仍有效，新的启动规格被拒绝，新增模型调用数为零。第一次预检因报告输出落在另一个 checkout 被 CLI 拒绝，当时未进行模型或材料派发。实际实验在新入口成形前通过本地校准启动器执行。该轮范围覆盖实际 C1 QA 和 Graph 的执行交接。真实 Codex 修复、真实人员批准及企业发布资格仍待后续验收。

本地 TypeScript 和 PostgreSQL 全量回归 672 项通过，LangGraph 45 项和 cohort 41 项通过。一次并发为 4 的回归出现测试连接超时在 1 项。并发为 3 重跑获得 672 项全通过、零跳过。
