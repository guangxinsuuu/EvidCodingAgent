# 核对 Final 收据的当前规则代次

2026-12-09。在同一候选提交上，验收规则撤销或重发都可能使早先的 Final 收据失去当前资格。

Registry 的 PostgreSQL trigger 要求改变快照时递增修订，禁止回退。读端 `review:final inspect` 通过决定引用和期待的完整候选、合同及 Profile 身份，在同一次读取核对当前 Registry。它给出当时的收据状态与新旧修订，保留旧决定的审计身份。

独立的 PostgreSQL 16 容器验证了三类角色的权限。当前收据可读取，错误候选代次使其不能匹配。以原修订更新快照或把新修订回设为旧修订均被真实数据库拒绝。撤销新修订后，先前同候选的 ELIGIBLE 收据为 `REGISTRY_RECEIPT_SUPERSEDED`。

该查询核对 Registry 收据时效。正式发布仍需要新鲜原件、平台资格、人审与 GitHub 实际目标，检查点未承诺合并。

## GitHub 资格预检重验原件

`final-qualification` 核对 GitHub 合并树、当前 Registry 和生效分支规则后，调用 `verifyPublicationOriginals()`。它在 PostgreSQL 只读一致性快照中重跑首次裁决使用的 Ed25519 签名和原件摘要校验。重算的决定须与原决定引用一致，通过后再用独立事务查询 Registry，检查规则撤销、过期和原件下线。输出只包含复核状态和问题码。

在独立 PostgreSQL 16 上跑过 15 项门禁、角色和 GitHub 适配测试。用测试夹具保留原件定位键与签名，只替换原件正文。收据时效查询仍返回 `REGISTRY_RECEIPT_CURRENT`。资格预检返回 `GITHUB_FINAL_QUALIFICATION_ORIGINALS_UNAVAILABLE`，并记录 `FINAL_ORIGINAL_DIGEST_MISMATCH`。角色测试也确认缺原件、规则撤销和错误代次会阻断预检。GitHub 响应使用夹具，本次只生成资格诊断。
