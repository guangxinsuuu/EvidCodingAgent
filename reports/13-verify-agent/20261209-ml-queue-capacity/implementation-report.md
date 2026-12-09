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

## 从新 diff 选测并读回原生结果

另建候选 `33831a8c849340d2763d8b1f97ea453fd5d49f54`，仅把事务之外的容量预检改为“大于”，事务内仍是“达到即拒绝”。模型输入包含已登记规则和实际 Git 差异。预先封存的这一样本的判定依据未进入模型输入。

真实 `qwen2.5:14b` 通过六次调用和两次材料读取选定满队列主组及低于容量的对照，接受计划 `056302ad-61f8-4aff-92b5-c29b7c43a35f`。已知输入 39,424 tokens、输出 2,877 tokens。模型预测基线不满足容量规则、候选满足。实际许可 `1bb2a4ba-9497-4f6f-9d31-6de1d33cf085` 拒绝错误计划摘要，两边均观察到先返回 202、满队列时返回 503，并且 Redis 中始终只有原 Job。独立验收确认两边满足，模型只预测对候选一侧。

为验收结果回流，使用同一已接受计划及独立的新许可 `0d9c9899-02aa-4900-8534-69e05fd6b6e4` 在新环境复跑。执行账本有 12 项动作，清理后撤销许可。分离的只读 PostgreSQL 角色在移开写连接文件后重验两侧原件、同一已接受计划、已安装执行器和独立 QA，生成摘要 `2dfd99ed7b99a0b2052026c22bc1eec5798846e7540305f0c1f705399b9f8bfe`。Graph 结果 Run `9deafa9a-1046-5e2a-a305-0b84b2c0daf0` 读取四份 MCP 原件及一份业务规则，直接登记这个场景的 `SCOPED_QUEUE_CAPACITY_PRESERVED`。结果阶段模型调用 0 次。重放保持账本身份与事件序号，审计重新核对原结果，执行账本动作数仍为 12。临时数据库和专属业务容器已清理。

评估分别记录选测、预测和业务结果。该样本只覆盖隔离环境中容量为 1 的两次顺序提交，候选全量覆盖、并发场景和发布均未取得资格。

容量实验已经接入通用的只读选测评估器。配置 `--permit-dsn-file` 使用与容量结果适配器相同的读取身份。评估器核对原 Run、许可与已接受计划摘要，独立输出选测、模型预测命中与业务裁决。单元回归覆盖两侧业务满足而模型预测错一侧，以及错误读取身份在访问原许可前被拒绝。

随后按原计划在独立工作树及 PostgreSQL 重跑真实 Gateway 与 Redis，签发新许可 `fa145cd5-01be-43a4-ba07-be2fe524229f`。撤回许可并移开写连接文件，实际评估 CLI 给出 `SCOPED_TEST_VALUE_OBSERVED`，独立结果仍为 `SCOPED_QUEUE_CAPACITY_PRESERVED`，预测只命中候选一侧。换用与原件冲突的评分标准时返回 `REFERENCE_WITNESS_MISMATCH`，原件摘要保持 `a381451027f01396c2cb3515235ef69d06e4136abba6e266120482fa08a4491a`。换用别的读取连接文件被拒绝。整个评估保持原 12 项动作，没有新增模型调用。专属业务资源和测试数据库均已清理。

[只读原件适配器](../../../tools/ml-inference/queue_capacity_result_handoff.py) · [容量裁决绑定](../../../packages/verify-runtime/src/business-packs/ml-queue-capacity-finding.ts) · [结果 Worker](../../../apps/review-workbench/src/phase-result-worker.ts)
