# 客服修复候选的原键重放复验

2026 年 12 月 16 日，悉尼。受试对象为此前由本地 Codex 修复、经授权派发并封存的客服候选。本轮以两组新测试工单比较原申请键在显式重评前后返回的 Job。原申请产生 J1，显式重评产生 J2，普通重试应取回同一工单的 J1。

| 身份 | 本轮绑定 |
|---|---|
| 比较基线 B | `ff1a7db1403e25a52b163c7129f5cdd9c00d81a1` |
| 原修复输入 C0 | `bf6ed4b3b9402dd2db97721f67e110d72795b65b` |
| 封存候选 C1 / Git 树 | `aa4fc1b9141c4ee9e85d1b0b2174f587d516b2b9` / `0b6bf8f6aeefeaef66eb7bafff39f5877fe7b37c` |
| 新业务 Run / 已撤销的许可 | `92c656dd-61f7-5e7c-9877-218647572042` / `3c85233a-1f89-4bd5-b536-88711e8fd24f` |
| 逐案原件摘要 | `7677f10fa9f097b30f95606413c88f7e0153fb6d598cbc996e2fc1ee2ed1154d` |

## 实际客服行为

| 工况 | B 重评前 → 后 | C1 重评前 → 后 | 可以支持的判断 |
|---|---|---|---|
| 原申请前发生、接收迟到的用量 | 缺观察 → 缺观察 | 本工单 J1 → 本工单 J2 | C1 的后置重试偏离条款。B 的模型调用结果未知，版本间归因未定。 |
| 原申请后发生的用量 | 本工单 J1 → 本工单 J1 | 另一测试工单的 J2 → 同一外部工单的 J2 | 限定反例成立。偏差在此工单重评前已经出现。 |

系统按受理回执和已完成 Job 的候选、工单范围及独立观察核对归属。`reused=true` 和 HTTP 202 都不足以证明原工单取回了自己的 Job。结论只涉及本轮合成客服数据和重放操作。

原 B/C0 来自保留的本机签名 GitHub 联调。只读角色重新核对历史受理、源码负责人决定、Codex 派发、封存包、提交与 Git 树。随后从该封存包构建 C1 镜像，为 B/C1 分别装配产品、身份、计费对象和新工单。本轮运行使用本地真实服务及模型。

## 账本与恢复

许可记有 13 次产品请求、12 个来源操作、24 次观察，共 49 个已结算动作。共享 Chatwoot 曾因本机内存不足退出。恢复原实例后保留了在途身份，基线第一组的模型调用维持 UNKNOWN。一次长轮询产生 91 条原件引用，初次结算超出许可回执上限。独立读者逐一复核原文件，在同一动作上登记有序索引摘要。重复结算保留相同回执。观察操作完成与被观察 Job 完成分别记录。

## 证据进入 Verify Agent 和 QA

两轮 LangGraph 使用本地 `qwen2.5:7b`。每轮用独立 MCP 回执读取相同的封存原件，读取和提案均登记在 PostgreSQL。

| 审查 Run | MCP 读取 / 模型调用 | 实测输入 / 输出 token | 最后的门禁结果 |
|---|---:|---:|---|
| `06a2b74d-fdaa-5b4b-869c-1bbea5d716d2` | 1 / 3 | 12,950 / 1,794 | 连续两次提案把迟到用量对照误判为反例，且漏读另一工单的早期 J2，停止。 |
| `1a94158a-9899-572b-8c0c-891e818ec522` | 1 / 3 | 10,926 / 1,609 | 绑定前一已停止 Run，按工况并排复核。修订纠正迟到用量的结论，同时将已成立的申请后用量反例误判为未定，停止。 |

两个 Run 均保留原提案、字段差异、模型成本和独立读回执。重启后事件序号保持 14，模型调用仍各为 3。两轮都没有有效的 Agent 证据响应。在后续修订协议中，已由同一原件证实的提案字段可被冻结，回归测试覆盖纠正一处同时误改另一处的情况。上述两组模型结果保留原始状态。

QA 通过本地 HTTP 查看相应证据及最后的模型分歧。已分配身份返回 200，未登录返回 401，其他租户返回 404。两个 PostgreSQL 观察身份分别只能查询自己 Run 的视图，互查和基础账本读取均被数据库拒绝。浏览器点击流程、外部 GitHub PR Check、QA 签发、Final 和发布均未作为本轮验收结果。

## 阅读入口

- `apps/review-workbench/src/github-replay-repair-custody.ts` 核对修复来源。随后 `tools/platform-boundary/github_r6_replay_recheck.py` 将封存票与本轮部署、许可和原批准关联。
- `tools/platform-boundary/github_r6_replay_case_readback.py` 逐侧重建工单原件，`github_r6_replay_observation_settlement.py` 用原动作 ID 处理超长观察回执。
- `apps/review-workbench/src/native-replay-result-review.ts` 组装只读任务并驱动 Graph。业务包 `packages/verify-runtime/src/business-packs/saas-replay-case-evidence.ts` 核对字段、来源及局部结论。
- `tools/platform-boundary/native_replay_review_reader.py` 安装单 Run 观察身份。工作台的 `native-replay-workbench.ts` 将只读账本与独立重建的业务原件再次比对。
