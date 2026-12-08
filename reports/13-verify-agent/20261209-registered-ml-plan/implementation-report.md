# 项目业务包装配与成对计划交接

2026-12-09。范围包括登记 ML 规划与 SaaS 主实验 Schema 两条链路。

## 登记 ML 业务包

登记项目的产品身份选择本机安装的规划能力。组装器分别从产品 Git 取真实 diff、从知识资产提交取规则。Runtime 验证同一安装锁下的知识、执行和独立验收来源。外域合同、错配项目和来源路径超出能力范围时，相关计划无法登记。

主工作树上的本机联调以固定响应替代模型，消费以前实际运行过的准确 ML 实验版本。比较基线为 `61126f3e34832d1c4b13959f1416f1127b4abefc`，合成候选为 `77f271b9ca0be775a58aa1ffae40d1a4d054349b`。实际 Runtime HTTP、PostgreSQL 和 Python LangGraph 完成方向、规则 READ、结构 READ、选能力、编译与接受。实验主组为原 Job 的遗弃租约恢复，健康新请求作为对照。计划预测候选失败，独立规则的断言仍要求通过。

Run `838ad49a-1c88-4e6c-b549-ff0a9b3983bb` 进入 `PLANNED`。用只读事务重验原计划、原模型传输回执和项目安装版本，取得交接摘要 `f9fdb97a96baa9e776b6fa51eb1b388386dcd9ff7ee577f1b2febc862f99d391`。跨业务合同、无登记项目、其他租户和旧交接入口均通过拒绝验证。交接 `execution_authorized=false`。此 Run 未启动推理业务。旧本机脚本的 Redis、Gateway 和 Worker 回执保留原范围。

## SaaS 评测与修正

上一批首槽以真实模型运行并取得 `new_job_created` 选择。两次草案都将 `late_usage` 作为主组，经编译门禁以 `PHASE_ADMISSION_MAIN_NOT_DISCRIMINATING` 拒绝。第八次调用返回未知，Run `a649449a-c36a-40f8-a1e8-814afae7e676` 结算为 `MODEL_EXECUTION_UNCERTAIN`。已知输入 72,384 token，输出 3,239 token，一次调用用量缺失。后七槽未启动，业务状态为 `NOT_RUN`。

已读原件同时支持唯一的区分主组与等价对照时，将角色传入模型生成 Schema。模型仍提出变更解释和 B/C 预测。离线复核原 Run 的读回执确认，生成端只接受 `post_claim_usage` 主组和 `late_usage` 对照，候选预测仍允许真或假。共冻结四个候选、两种种子。已入模的案例退出这批，另外三份预登记候选此前从未派发。新政策摘要为 `f304ede46b0b92d0966c2e98f3af076267a19af3f54f29dc7d9df39877c71ee9`，首槽已启动，等候独立评估。

## 回归与边界

TypeScript 构建通过。主工作树的契约、Runtime、工作台、GitHub App 和真实 PostgreSQL 回归 659 项通过，零失败和跳过。装配及目录 137 项、实验许可 64 项、Graph 45 项、评测控制 39 项通过。

一次隔离环境中的路径测试在临时工作树的受保护目录生成了校准产物，已经移入私有实验归档。生成器现在区分工作树内部和临时目录中的外部路径，已复核该回归。实际 P3 业务验证、ML 当期执行和真实 GitHub App 交付仍待验证。
