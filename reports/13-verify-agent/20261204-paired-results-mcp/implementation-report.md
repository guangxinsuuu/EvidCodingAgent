# 配对实验结果只读 MCP 实施记录

本轮完成真实执行结果的只读工具适配，未改 docs/ 或 README，未新执行业务实验，未产生候选 Final 或发布授权。

## 入口与调用链

受信调用方登记 PhaseResultGrant → RegisteredPhaseResults → LocalPhaseResultPort → 固定 phase_review.py results → 当前来源权限 / 许可账本 / 原 QA 回执复核 → 有限行范围材料 → McpPhaseResultReader。

工具只开放 phase.results.list 和 phase.results.read，不提供注册、实验执行、人工接受或发布工具。每次 list/read 重新核验来源权限；此前执行许可被撤销不抹掉已完成事实，资料 ACL 不可用或拒绝则拒绝读取。当前授权仅服务这次读取，不能由旧成功缓存代替。

候选、基线、父规划 Run、结果审查 Run、许可、计划与证据摘要独立绑定。Python 输出文件字节摘要供 TypeScript 端校验，避免不同语言 JSON 规范化规则重定义原结果。私有文件同一描述符核对类型、权限、大小，并拒绝软链接。

四份工具材料分别是实际配对观察、原计划、基线 QA 问题、候选 QA 问题。模型预测命中不等于规则通过；结构断言通过不消除语义 REVIEW_REQUIRED。

## 验证

- TypeScript 类型检查及构建通过。
- 工作台 67 项测试通过，0 跳过；包括两种 MCP 的真实 loopback HTTP、当前来源权限拒绝、候选/许可/原件绑定、错误信息脱敏和私有文件边界，以及既有 PostgreSQL 工作流回归。
- 平台边界 57 项测试通过，0 跳过，含真实 PostgreSQL 许可与恢复测试。
- 新 MCP 的业务结果使用明确标记的合成协议夹具，没有将其计作真实业务验证或模型能力证据。

## 当前边界

该工具模块尚未被新的结果审查 Worker 启动；同一 Graph 消费真实配对业务结果的运行记录尚不存在。没有有效新 B/C 配对实验可供端到端消费，不能拿历史单侧 PASS 替代。LocalPhaseResultPort 的真实 CLI 原件路径仍需在合格配对实验完成后验收。

当前规划质量门槛仍未满足：最新开发样本 Run 330eafb3-cd2f-432a-ac8c-7b206eb725b4 用 6 次模型调用、4 次 READ 后因 MODEL_EXECUTION_UNCERTAIN 停止。Agent 已读结构和完整变化函数，却继续读取文件其他部分，未读取适用规则，也没有选择能力或形成计划。独立关系评价 supported_plan=false。这是已暴露开发样本，不是未见准确率评测。
