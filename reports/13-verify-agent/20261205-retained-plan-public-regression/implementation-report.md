# 公开 W 回归：计划起草完成，模型主动停止

在 360f353 的冻结实现上，用同一 W 候选、qwen2.5:14b、seed 19 和 FLASH_F16_SERIAL 运行一次。W 已暴露于开发调试，本次不是隔离样本，也不进入资格分母。启动前固定原包、评分表、校准声明和 126 份实现/构建输入；独立评价在任何后续源码修改前完成。

Run `febfbcb5-01b8-499e-8e3f-5b5daf7476c3` 的实际路径是 UPDATE_DIRECTION → READ × 3 → SELECT_CAPABILITY → PLAN_DRAFT → STOP。选择为 R6 的 old_context_unchanged，草案为 BOUND_PLAN；没有 ACCEPT_PLAN、能力缺口声明或修正回路。模型停止理由仍是需要进一步设计和执行实验。因此，本次不能证明 retained-plan 修正分支的真实模型效果。已有 PG 回归只证明该分支的工程协议。

独立评价 supported_plan=false。没有已接受计划时，依赖接受计划的断言/预测检查均为 false，不能据此断言草案中的规则值本身错误。实际选择也揭示了进一步的问题：模型把旧快照不变性与重新评估准入混用，接口合法性没有证明主观察项针对本次修改。

7 次模型调用均 COMPLETED，已知输入 64,727 tokens、输出 3,628 tokens。客户端单调时钟观察分别为 58.550、60.667、69.155、79.757、167.407、157.465、159.982 秒。模型路径与上次不同，不能把总耗时差归因于导航裁剪。真实服务日志与预登记配置 MATCHED；完整账本已导出，Graph 已退出，Runtime 与本次自建 Ollama 已精确清理，没有停止用户已有模型服务。

原件保存在忽略的 `artifacts/verify-agent/20261205-retained-plan-w-public-seed19/`；提示词、原始回复和私有配置没有提交。后续不继续把 W 当新任务，准备通过源代码绑定的观察定义帮助 Agent 区分测量含义，再使用新的隔离组检验。质量门槛 CLOSED，没有 B/C 业务执行、当前候选覆盖或 Final。未修改 docs 或 README。
