# 已接受阶段计划的受控执行入口

`tools/platform-boundary/phase_review.py` 提供 admit、run、status、revoke。它组合原有真实端口，不隐式创建部署、补建资源或改写 Agent 计划。新的 B/C 业务实验尚未执行。

调用链：操作员私有配置 → 实时 Run/ACL 复核 → 准确 B/C 实物与新初态 → QA 发布/构建身份 → PostgreSQL 许可；run 指定一侧 → 原实验账本 → 许可派发屏障 → 原业务端口。模型没有连接串、准备者凭据或签发许可的接口。

准入比较两侧平台、模型权重/出口/上限以及 scenario_specs，要求部署、访问入口、商业来源、customer/invoice/subscription/conversation 对象分别独立。首次准入重新读取实际 Job/交付/模型调用空态及两个 profile 的 OPEN 初态。旧 candidate-binding 文件不能代替当前空态。准入之前再次读取计划，漂移即拒绝。配置摘要也进入许可，防止修改参数后复用原授权。

准确幂等准入返回原许可，不延长期限或重置业务对象。run 每次重新读取 QA 原件和权限，逐操作继续重验计划与许可；原 ledger 已完成的步骤仅重放回执。status/revoke 不要求 Docker、来源、Runtime 连接或已删除部署路径可用，保留故障时的停止入口。数据库/本机操作员仍为实验信任根，不是企业审批或远端证明。

验证：46 项平台边界测试全部通过，0 跳过，其中 11 项使用真实 PostgreSQL。新增组合测试涵盖准确绑定、错误候选、不同模型/输入、串用对象、准入期间计划变化、撤销 QA、配置更改、旧部署已使用及停止入口依赖消失。实际只读 QA 预检重新读取 5 份发布原件及 ACL，并核验固定镜像；不是运行旧 QA verdict，也没有调用产品模型。

当前仅准入入口及执行组合代码就绪；没有实际业务许可、没有新 B/C 实验覆盖，Graph 也尚未消费新业务结果。`run` 输出明确 independent_qa=NOT_RUN，独立 QA 仍需从原实验 PostgreSQL 账本重新组装原件执行检查。后续还需把独立结果按准确 Run/plan/permit 送回主图。未修改 docs 或 README。
