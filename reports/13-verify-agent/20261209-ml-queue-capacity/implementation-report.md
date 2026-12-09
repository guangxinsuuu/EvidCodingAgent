# ML Gateway 满队列对照实验

比较版本为 `61126f3e34832d1c4b13959f1416f1127b4abefc`。本地候选 `54558c78304b75cdf651e2e597b375291660e56f` 将 Gateway 两处容量边界从“达到”改为“超过”。这是实验构造的产品变更。规则为 `ML.QUEUE_CAPACITY`，本轮由操作员选择实验。

实际许可 `fbaeba54-5ce4-4112-ad4c-5974a3d9f949` 使用隔离 PostgreSQL。两侧部署相同的已登记镜像，挂载各自 Git 树，显式设容量 1。两边先提交合成图片，独立探针核对队列中确实只有该 Job，再向满队列提交第二次。QA 从原操作和原回执重新计算结果。

| 观察 | 基线 | 候选 |
| --- | --- | --- |
| 第一条合法请求 | 202，原 Job 入队 | 202，原 Job 入队 |
| 队列已满时提交 | 503，明确返回满队列 | 202，产生第二个 Job |
| 最终 Redis 流条目和 Job 键 | 各 1 个 | 各 2 个 |
| 第一条 Job | 仍为原条目和原身份 | 仍为原条目和原身份 |

独立结果为 `SCOPED_QUEUE_CAPACITY_REGRESSION`，原件摘要为 `d295bea7d700b482633f6c8ef2400c046636994712ffbf91ebeb9b8b5b67c60b`。重复调用读取已有操作回执。撤销后重建同一证据摘要。本次共 4 次真实 POST、2 次 QA，清理 6 个专属容器及 2 个网络。没有推理模型调用或 Worker。

该结果验证固定场景里的 Gateway 和 Redis 行为。生产并发背压和合并门禁均尚待验证。

## 版本化业务包

`local-queue-capacity.v1` 将知识原件、执行能力与独立验收规则分别定版。原来的恢复与坏图审查继续使用各自的安装版本。Git-less 装配和运行时回归验证了准确目录版本、固定主对照、拒绝跨版本套用，以及规划接收后的 `dispatch_qualified=false`。原生派发入口在每个新操作前重新校验当前已接收的计划和原项目。

[业务规则](../../../registry/packs/ml-inference/queue-capacity.txt) · [安装清单](../../../config/ml-inference-capacity-business-pack.v1.json) · [注册计划入口](../../../tools/ml-inference/registered_queue_capacity_trial.py) · [独立验收](../../../tools/ml-inference/queue_capacity_oracle.py)
