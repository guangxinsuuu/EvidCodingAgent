# B/C 原始结果交接

新增 `phase_review.py results`，从当前已接受计划、实时许可账本及两侧原 QA 完成件生成私有配对结果。CLI 只输出摘要与私有材料位置。尚未把结果写回 Agent Runtime；这是一条已测试的受信交接入口。

## 调用链

`phase_review results → phase_result_handoff.result_handoff → current_plan / qa_identity → completed_side → load_live / completed_checker → result_document → compare_observations`。

每次重新确认来源访问；逐侧核对实际部署输入、QA 镜像、输入输出字节指纹、许可操作身份和原 result_digest。父账本已完成而派生结果文件尚未写出时，可以从原件重建，不重新运行 QA 或业务、不重复消费预算。许可撤销不抹去原结果，但资料访问撤销仍阻止读取。

比较分开保留实际观察、模型预测是否命中、规则断言、主实验/对照关系。候选实际失败而模型预测命中不会升级成业务通过；缺失观察保留 INCOMPLETE_PAIR。原 QA 的 REVIEW_REQUIRED findings、失败检查和未完成案例继续进入私有交接件。B/C 相同结果不自动证明实验有区分力，未推断根因、完整要求覆盖或发布资格。

## 验证

57 项平台边界测试通过，无跳过，其中 14 项使用真实 PostgreSQL 隔离 schema。新增测试覆盖换候选侧、错许可、UNKNOWN、输入/输出/结果摘要篡改、来源拒绝、已撤销许可的历史结果读取，以及数据库完成后只读恢复且无新增消费。业务数据来自明确合成协议夹具；本轮未新增真实候选实验或 Agent 覆盖。

未改动 docs/README。
