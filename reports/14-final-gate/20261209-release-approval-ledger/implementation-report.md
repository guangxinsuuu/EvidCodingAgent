# 独立 Final 发布批准账本

2026-12-09，本地隔离环境。

## 授权如何流转

`review:final-release register` 加载发布负责人的公钥及已签名决定。签名覆盖批准 ID、原 Final 决定、候选范围摘要、发布 App、人员、签发时间和到期时间。重复提交同一签名恢复原身份。不同的签名或范围不能覆盖原记录。

`reserve` 调用 `ProtectedFinalStore.verifyPublicationOriginals` 重新核对业务原件及原裁决，再锁定批准行。拿到锁后使用数据库时间检查过期，同时检查现有公钥、决定引用和撤回状态。预约回执为 `FINAL_CHECK_RESERVED_FOR_REVALIDATION`。

`revoke` 追加同一负责人签名的撤回决定。即使原批准已预约，也能在发送前停止继续使用。数据库触发器保护原批准、既有预约时间和撤回记录。发布账本写入角色只能登记批准及更新预约、撤回列，与 QA 原件、Registry 和 Final 裁决的写入角色分离。

## 已验收和当前边界

隔离 PostgreSQL 16 上 22 项测试通过。覆盖原件变更、签名与范围不匹配、持锁等待期间到期、预约前后重试、预约后撤回、公钥停用和跨角色写入拒绝。用实际 CLI 和四类独立数据库连接完成批准登记、预约重放及撤回，发布账本写入角色无法更改 Registry，也无法清除撤回记录。测试数据库已清理。

此次回执的 `release_authorized` 一律为 `false`。完成预约后仍需在实际派发前重新核对批准、当前证据、GitHub 保护规则和独立 App 身份。当前实现停在账本预约，真实 GitHub Check、规则变更及发布需要另行验收。

[批准账本](../../../packages/verify-runtime/src/protected-final-release.ts) · [操作入口](../../../apps/review-workbench/src/protected-final-release-cli.ts) · [隔离测试](../../../packages/verify-runtime/src/protected-final.test.ts)
