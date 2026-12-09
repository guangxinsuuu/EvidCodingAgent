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

## 预约与 GitHub 资格的联合审计

`github:final-reservation-audit` 在读取两套 App 安装、合并树、当前保护规则和 Final 原件前后，重新读取同一批准、预约和当前公钥。后一次读取发现撤回、过期或公钥停用时退出。审批账本连接使用只读事务。GitHub 生效规则、人员批准和 Registry 分属不同系统，审计只确认所观察的时点，成功回执仍不授权发布。

实际 CLI 使用隔离 PostgreSQL 原件和授权账本、GitHub 协议响应夹具。确认合格时得到 `GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT`。在读取远端规则时撤回同一批准，结果为 `FINAL_RELEASE_APPROVAL_INACTIVE`。22 项相关回归通过。GitHub 旧版保护和规则绕过名单仍需实际环境的只读审计权限。

原件重验结束后，资格预检重新获取适用的 Final 规则、测试合并树及 Registry 收据。夹具覆盖读原件期间撤销收据、合并树变化、发布 App 变化，以及同名同 App 的 required check 换到不同规则集。响应顺序变化保持原判定。隔离 PostgreSQL 与实际 CLI 的 14 项相关测试通过。资格回执记录观察时点，发布授权仍为 `false`。

## 待派发对象登记

`github:final-publication-prepare` 经过同一联合审计及 Final 原件重验，再围绕同一批准行锁登记准确合并提交、树、决定和发布 App 安装。并发重试得到同一操作身份。换装同名 App 的不同安装会发生冲突。预约后撤回保留原记录，之后的准备被拒绝。

隔离 PostgreSQL 和实际 CLI 验收展示了只读审计、首次登记、幂等回读及撤回。登记回执为 `FINAL_CHECK_PREPARED_FOR_REVALIDATION`，`check_published=false`，`release_authorized=false`。远端派发、写回执对账与实际保护配置尚待接通。

## 已登记对象的历史回读

`github:final-publication-inspect` 根据安装、项目、候选与原决定查同一批准下的准备记录。一次只读查询取得准备记录和批准，重新校验两份签名、操作摘要、预约与撤回时间。有效、已到期和已撤回分别返回不同状态，使用相同的操作 ID。命令只需要发布账本和公钥，适用于 GitHub 无法访问时的本地查账。

隔离 PostgreSQL 与实际 CLI 的 14 项测试通过。覆盖错误候选及决定、撤回后读取、批准过期和等待行锁过期。在移除两套 App 的私钥、发布 App 配置和 Final 原件连接文件后，CLI 仍读到撤回记录，GitHub 请求次数为 0。回执仅代表本地账本状态，远端 Check 状态需另外核对。

## 派发标记和在途对账

运行时账本在取得同一批准行锁、使用数据库时间核验批准后，登记唯一的派发身份。并发调用只有第一次获得派发资格，撤回或到期抢先发生时阻止这一步。相同 Final 范围的另一份批准不能绕过已经存在的派发记录。派发和结果观察分别追加，保留进入未知及后来确认的时间。

`github:final-publication-reconcile` 用咨询 App 的 `Checks: read` 按原合并提交、独立发布 App、检查名称和外部操作 ID 查询。只有与已登记派发相符且通过内容核验的成功回执可登记确认。没有本地派发身份、有多个匹配或回执内容不符时保留缺项。撤回后仍可以结算已在途操作。查询无匹配时既有确认保留，并报告当前回执不可见。[GitHub Check Runs API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)

隔离 PostgreSQL、实际 CLI 和 GitHub 协议夹具下 20 项回归通过。覆盖并发争用、撤回前后、到期、跨批准重复派发、错误 App、同名其他操作、多个回执匹配，以及 UNKNOWN 后恢复确认。远端写入入口与实际仓库门禁仍待联调。

## 保护规则的可见性审计

`github:final-branch-policy` 在提供独立发布 App ID 后可用 `--audit-protection`。它读取目标分支生效的强制 Final、这些规则所属的原 ruleset，以及经典分支保护。再读一次生效规则以检测审计期间的规则集变更。查询规则集使用 `Metadata: read`，经典保护查询单独请求 `Administration: read`。只有显式审计调用这条路径。[GitHub 规则集 API](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset) · [经典分支保护 API](https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection)

10 项 GitHub 适配器和规则回归通过。夹具切换了隐藏名单、明确空名单、可绕过团队、经典保护不可见及规则集漂移。GitHub 在权限不足时隐藏绕过名单，回执明确保留缺项。ProofGateAgent 的私有客服仓库授权仍待实测通过，本节结论来自协议夹具。

## 显式 Check 发布入口

`github:final-publication-dispatch` 读取同一准备对象及目标分支规则，检查原操作 ID 在 GitHub 的可见状态，再核对真实测试合并树、独立 Final 原件、发布 App 安装和人员批准。只有本地账本首次登记该准确操作时，独立 App 才提交固定名称、候选 SHA 和操作 ID 的成功 Check。超时、无效响应或本地进程退出均保留原派发身份，随后使用只读对账接口。[GitHub 创建 Check Run](https://docs.github.com/en/rest/checks/runs#create-a-check-run)

25 项隔离 PostgreSQL 和 GitHub 协议测试通过。夹具验证了缺规则可见性以及远端已有无账本 Check 时的拒绝，模拟接收成功但响应丢失时仅一条 POST，重复派发未增加请求，撤回后经 GET 找到同一 Check 并结算。部署仓库的签名投递、保护规则完整可见性和发布 App 实际写入仍待验收。

GitHub 隐藏绕过角色时，可通过已具备相应可见性的独立观察身份读取。审计入口支持私有 `--observer-token-file`，派发索引 v2 可引用 `protection_token_file`。观察客户端先核对登记仓库数字 ID，只从固定 GitHub API GET 仓库、规则集及经典保护。Scope 变更、缺权限或缺数据保留派发阻断。夹具验证了观察凭据与两个 App 分开使用，只有独立发布 App 发出 Check POST，且只发一次。[GitHub 规则集字段可见性](https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset)
