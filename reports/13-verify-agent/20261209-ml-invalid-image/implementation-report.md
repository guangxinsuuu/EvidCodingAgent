# ML 坏图片终态验证

2026-12-09。本机隔离候选 `79e461cb924a5cd6c9cbf400b27a2748c37ab9b9` 修改 Worker 的异常处理，将坏图片 Job 标记为 `done`。比较基线为 `61126f3e34832d1c4b13959f1416f1127b4abefc`。两侧使用同一 ONNX 制品与锁定依赖，各自拥有隔离的 Redis、Gateway、Worker 和可信观察器。

## 规则与选测

- `local-advisory.v2` 分别登记知识、执行和独立验收资产。要求 `ML.INVALID_IMAGE` 绑定坏图片 Job 失败且结清，并在同一 Worker 上执行随后正常图片对照。`ML.JOB_RECOVERY` 继续作为独立义务。用无 `.git` 的 Git 安装包重验两个版本，v1 装配一条义务，v2 装配两条，精确绑定实际 Git 候选树。 [业务包安装锁](../../../config/ml-inference-business-pack.v2.json)
- 双规则真实模型 Run `4ca75fdb-5b53-4b0c-b05f-dd72f2c4d728` 有 7 次已结算决策、2 次资料读取，消耗输入 56,688 token、输出 3,876 token。模型接受了 `ML.JOB_RECOVERY` 计划，漏选当前异常分支的直接观察，选测判定为失败。数据库中该 Run 的执行许可数为 0。
- 源码导航补充变化调用所在的异常处理分支，仍要求阅读原件判断动态触发条件。在独立语法用例中验证了该导航。新候选的选测改善幅度待后续评估。

## 定向原生校准

定向任务使用固定规划提案，经同一 Graph 核对前提、规则、选测和计划后登记许可。首次校准 `9f6aa0f4-f672-482d-94e1-bfcd1f389bfe` 的坏图片观察返回未知，3 个动作完成、1 个保留 `UNKNOWN`。许可撤销并按所有权清理。观察器随后在受理窗口内等待 Worker 创建原消费组，使用新 Run 和新许可完成校准。 [隔离 Runner](../../../tools/ml-inference/registered_invalid_image_trial.py)

| 观察 | 基线 | 候选 |
| --- | --- | --- |
| 坏图片原 Job | `failed`，有错误标记，无预测，原条目结清，1,693 ms | `done`，有错误标记，无预测，原条目结清，1,871 ms |
| 同一 Worker 随后的正常图片 | `done`，5 个预测，条目结清，883 ms | `done`，5 个预测，条目结清，874 ms |
| 主组与对照独立布尔值 | `true / true` | `false / true` |

有效校准 Run `4d2daaa3-6cf0-47b0-8945-d77b0fad7d92` 实际结算 14 个动作，含两份独立 QA 回执。许可 `a0cdb99f-be1c-401f-996d-b540371201c6` 已撤销，剩余本次容器和网络均为 0。只读审计重建同一观察摘要 `189afc7ffb99d4e60d9dc97be7c13fd7b765fc69c8d18f366c256438b3b63af1`。

## 原件回到同一 Graph

结果审查 Run `6f089218-72f2-557a-b55f-8f652764a6b2` 通过 MCP 消费 5 个原件窗口，用真实本机模型完成 1 次 `REPORT_FINDING` 决策，消耗 9,728 个输入 token 和 545 个输出 token。Runtime 按当前候选、准确规则与两侧独立 QA 回执确认限定反例，登记 `finding:bcc495e1-2f99-475b-b68f-54f199b4ed37`。跨构建审计重新核对了新 Finding、旧 ML 恢复 Finding 和旧 SaaS 文案原件。旧 SaaS 批准读取保留原交接组件字节身份；新目录版本限制在 Runtime 与实际选测绑定处核对。 [原件交接](../../../tools/ml-inference/invalid_image_result_handoff.py)

候选的全部覆盖、模型类别准确率、修复授权和发布资格仍须各自验收。真实模型对这份双规则候选的选测失败，与定向校准和结果审查的成功分别入账。

本机 PostgreSQL 回归共 727 项，首次 723 项通过、1 项跳过、3 项达到并行运行超时。这 3 项随后逐项重跑通过。目录组 95 项和 ML 坏图片 Oracle 9 项通过。

## 双规则源码提示验收

新候选 `aaf2c2c9c18a077ab3a47706c5ad5de05dc8baf0` 把失败记录的异常原文改成异常类别。预先封存的评分表保留在模型输入外。本轮增加了经整份结构原件读取后才出现的异常结果写入提示。实际选测请求包含该提示，模型仍选了租约恢复。7 次模型决策结算，输入 56,647 token，输出 3,864 token。一份草案的预测关系冲突被拒，模型修正后计划通过结构审查。评分器仍记录 `TARGET_MISSED`，Run `4aa94920-157b-4543-b2fa-ae2200825195` 的许可数为 0。

同一只读评分器重查了第一份双规则错选及新的定向反例。后者同时记录 `TARGET_MATCHED`、`SCOPED_TEST_VALUE_OBSERVED`，两侧主组预测均未命中。三个轴分别保留，评估结果不写入候选覆盖。 [只读评分器](../../../tools/ml-inference/evaluate_selection.py)
