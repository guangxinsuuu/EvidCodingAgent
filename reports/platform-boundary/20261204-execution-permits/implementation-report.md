# 阶段实验执行许可与恢复屏障

本轮把许可检查接到 `PhaseExecution` 的真实 callback 前，完成 PostgreSQL 上的原子预算预留、派发前撤销检查与回执恢复。没有新建或执行业务实验，没有新增当前候选覆盖和 Final 资格。

## 调用关系

受信控制器 → `ExecutionPermits.admit` → `GuardedPhaseExecution.step` → 原 `ExperimentLedger.execute` → `reserve` → `begin_dispatch` → 原业务 callback → 原账本完成 → 许可回执。

- 准入绑定准确 Run、阶段计划摘要、B/C 实验对象、部署摘要、模型上限、QA 身份摘要与执行器摘要。相同准入不能续期、加预算或复活撤销许可。
- 产品请求、来源步骤、观察、对账分别计额；取消、超时与 UNKNOWN 不退回额度。停止后对账只能有界读取原在途动作，不能转为新的 POST。
- 派发前检查撤销；屏障通过后的请求作为在途事实处理。数据库与网络不是一个原子事务，不宣称远端 exactly-once。
- 原账本已经完成但许可尚未写回时，恢复读取原结果和证据摘要，不再次调用业务。原账本 UNKNOWN 仍然阻断重发。
- `review_handoff.py` 对带外部来源的计划实时调用来源 ACL，服务不可用不使用缓存授权。

## 实际验证

`services/genai-support-sut/.venv/bin/python -m unittest discover -s tools/platform-boundary -p 'test_*.py' -q`，启用专用本机 PostgreSQL：39 项通过，0 跳过，其中 11 项许可/守卫测试使用真实数据库。每项创建并清理随机测试 schema。

验证并发超额、跨池借用拒绝、过期提交取消、撤销窗口、在途对账、重复操作身份冲突、不可变完成回执、变更后的计划拒绝与 UNKNOWN 不重发。另有真实子进程测试：写入专用效果表并提交原账本后以退出码 75 退出；父进程恢复后效果表仍为一条、callback 未再执行、许可回执补齐。

## 当前边界

`admit` 仍是受信内部 API，不是任意 JSON 的执行授权。新的 B/C 部署、新鲜准备状态、QA 工具预检及操作员入口尚待组合；Graph 尚未凭此执行新的阶段业务。源码白名单与角色边界仍依赖本机受信控制器，不是企业 SSO 或独立管理员证明。原 `phase_runtime.py` 未改动。未修改冻结的 docs 或 README。
