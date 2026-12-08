# GitHub 安装撤销与当前审查

2026-12-09。GitHub App 收件入口处理已登记安装的删除、暂停及移除仓库事件。HTTP 先核对原字节签名，再按本机登记的安装 ID 和仓库 ID 缩小影响范围。恢复类事件只保留其传输语义，入库审查仍要求 GitHub 的当前权限确认。[GitHub Webhook 事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads#installation)

`recordInstallationRemoval()` 将投递去重、递增仓库权限代次、清空当前 PR 指针和取代原审查写入同一事务。新模型调用与 Check 派发依旧受审查行锁控制。已开始的调用保留原成本和回执，发布 Worker 对账原 Check。收到撤销之前开始的 GET 无法以旧代次登记新 Run。

`refreshNextPullRequest()` 对被阻断仓库现场调用安装核验，再读准确 PR。当且仅当两次读取成功、原租约仍有效、安装代次相同，才恢复该仓库的新审查。此前的 Run 继续留在历史中，原 advisory Check 不会被当作本次的结论。已验证的同一撤销投递重放不会反复改变权限代次。

HTTP 验签与真实 PostgreSQL 测试覆盖签名篡改、单仓撤销对旁仓的隔离、安装暂停、旧模型派发阻断、在途 GET 过期、重复投递和同仓现时核验。完整回归 686 项通过，零失败和跳过。GitHub API 对接仍使用协议替身。真实专用 App 的安装投递和 PR Check 需在授权 HTTPS 部署后验收。
