# 客服 R6 Finding 的修复交接

本轮从本机真实 Graph 已登记的 Finding `finding:f318357e-c563-4c97-806d-d0b8a3305a1d` 出发。受信入口重验旧阶段批准中的租户、B/C、两侧 QA 原件、R6 规则及可写文件。历史实验许可保持撤销。修复由同租户的实验室源码负责人另外批准。错误租户被拒，未批准时的实际 CLI 返回 `REPAIR_APPROVAL_INACTIVE`。

| 实际尝试 | 模型用量 | 结果 |
| --- | --- | --- |
| `codex-local-stdio.v7` | 6,269 输入与 252 输出 token | 原变化行太长且未进入当时的定位目录。模型写出的原文片段无法唯一匹配，宿主拒绝 `REPAIR_CODEX_EDIT_NOT_UNIQUE` |
| 单次重新批准的 `codex-local-stdio.v8` | 6,490 输入与 95 输出 token | 已给定准确编辑引用，模型仍提出已提供的材料范围请求，拒绝 `REPAIR_CODEX_SCOPE_REQUEST_ALREADY_COVERED` |

旧决定、原提案、消耗和一次续单均已结算。两次尝试都未产生可交付候选。真实 SaaS Codex 修复和它的新候选业务复验仍待完成。已核实的 R6 Finding 保持有效。此前 ML 样本的实际 Codex C1 与独立实验继续作为另一条业务链的证据。

## 独立复验入口的隔离验收

通过受控的 Codex 协议响应，在独立 PostgreSQL 里验证了批准、派发与封存 Git 包的对应关系。改写候选提交并重新计算外层摘要的票据被拒绝。夹具候选成功构建。原生准备先遇到跨 UTC 日期的初始账单未生成，改用当日合成账期后，两侧原生对象均已建立。第二次在候选来源预检时，记录中的 Keycloak 因内存不足退出。恢复原容器可读取 OIDC，但 Docker 重新分配了宿主端口，旧部署登记正确拒绝该漂移。此次准备未发放业务执行许可，尚无夹具 B/C1 业务复验结论。已创建的实验服务按登记范围停止，保留本地数据与失败回执。

后续创建的独立平台同样在就绪预检附近记录了 Keycloak 内存不足退出。分别采用 768 MiB 和 1,536 MiB 容器限制仍出现该结果。专属容器清理后数量为 0，原部署登记与历史证据保持原身份。业务继续执行需要一个资源稳定且端点准确登记的平台。

执行前预检现在回读原容器身份、退出信息和登记端口。2026-12-09 08:25 UTC 对原平台的只读检查返回 `PLATFORM_REQUALIFICATION_REQUIRED`，原因是 Keycloak 再次因内存不足退出，退出码 137。提前阻断仅作用于新准入和派发。两项回归验证了正常完成的迁移、端口更换、容器身份不符和内存不足状态。历史回读与撤回继续使用原入口。

[修复交接](../../../apps/review-workbench/src/repair-brief.ts) · [SaaS 候选身份核验](../../../apps/review-workbench/src/repair-saas-custody.ts) · [独立复验入口](../../../tools/platform-boundary/saas_r6_repair_recheck.py) · [平台预检](../../../tools/platform-boundary/native_platform_diagnosis.py)
