# R6 独立复验回流到 PR Check

2026-12-11。`github:r6-evidence-check` 提供 `prepare`、`publish` 和 `reconcile` 三个操作。`prepare` 重读原生 QA 原件、实际 Git 比较和当前 PR，输出拟展示的证据摘要与确认指纹。`publish` 使用相同的证据配置再次核对，要求操作员提供与当次内容完全一致的指纹。准入同时核对验签入口登记的 PR 快照、仓库权限代次、安装和项目。打开的同仓库 Draft 可用于显式证据回流，普通规划仍遵守 PR 就绪条件。

`publish()` 在 PostgreSQL 内依照仓库权限行、PR 指针的顺序取锁。事务提交唯一派发记录后调用 GitHub。丢失创建响应、进程中断或回执不符时保留原操作。`reconcile()` 以只读令牌核对原 App、提交、检查名称、外部操作标识和输出，PR 后来换版时仍能辨认原 Check。已派发操作重试只返回账本状态。

Check 名称为 `EvidCodingAgent / R6 evidence advisory`。GitHub 允许 `neutral` 满足必需检查，因此这条证据 Check 使用 `action_required`，要求按限定业务范围审阅。正文携带 R6 义务、观察结论、B/C/目标提交、规则与证据 SHA-256。原件由审查工作台按原权限读取，分支策略审计识别两类被误设为必需检查的 advisory。R6 结果不授予完整覆盖、Final 或发布资格。[GitHub 必需检查语义](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

## 验收记录

33 项 GitHub App 测试全部通过，覆盖实际 PostgreSQL、验签入口、Git 装配和 LangGraph。新增事务测试验证并发提交只调用一次 Checks API、同一结果的批准无法跨 App 读取、换版或撤权阻止首次派发、结果未知后的只读结算。

两条模拟 Draft 分别重读 C2 和 C3 的原生 QA 原件。每条做了两次审计，并从本地 Git 对象重建实际比较。PostgreSQL 与本机验签入口为实际组件，GitHub API 响应来自测试替身。

| 候选 | 独立 R6 结论 | 第一次写入回执 | 原操作回读 |
| --- | --- | --- | --- |
| C2 `08dce8f` | `SCOPED_R6_RECHECK_REQUIRES_REVIEW` | 确认 | `READBACK_VERIFIED` |
| C3 `69b1d85` | `SCOPED_REEVALUATION_ADMISSION_PRESERVED` | 模拟丢失，账本 `UNKNOWN` | `READBACK_VERIFIED`，用原 Check 结算 |

两条各发出一次模拟创建请求。C3 与基线树相同，提交身份各自固定。私有验收回执位于 `artifacts/phase-experiments/20261211-native-r6-check-JfhS6C/validation.private.json`。历史业务原件由保存它们的原安装目录重验，隔离检出直接读原件时曾出现校验失败。

ProofGateAgent 的真实预检仍报告 `GITHUB_SOURCE_UNAVAILABLE`、`WEBHOOK_URL_MISMATCH` 和 `WEBHOOK_SECRET_NOT_CONFIGURED`。真实 GitHub 投递和 Check 创建尚待授权与验证。模拟验收使用 `local-advisory.v4` 的原项目身份。真实 App 项目按自己的项目登记、规则包及候选重新取证。

## 原投递与 Check 的独立验收

`github:r6-evidence-check audit` 使用 `--config`、`--pull-request`、`--approval-sha256`、`--webhook-url` 和 `--delivery`，从 GitHub 的原投递历史开始验收。PR 指针保存当时消费的投递 ID。批准摘要同时绑定该投递、仓库权限代次和受信 GET 的快照。运维升级后，旧指针随下一次真实投递更新。

审计核对本机验签指纹及已经结算的 Check，再比较当前 GitHub PR 与本机指针。没有 Check 回执时返回待对账。候选已更换时返回历史快照。该入口仅执行读取。改签名和借用另一条合法同 PR 投递都被拒绝。33 项 App 回归通过，两条原生结果均用模拟 GitHub 投递历史及真实 PostgreSQL 完成验收，私有回执位于 `artifacts/phase-experiments/20261211-native-r6-check-mlOQlw/validation.private.json`。

## 从 Check 打开该次 QA 原件

项目可在私有 App 配置登记 `evidence_workbench_origin`。Check 的 Details 链接由安装方登记的 HTTPS 地址和已核验的修复审批、候选及证据摘要生成，链接进入派发确认指纹和 GitHub 回执核对。Workbench 先检查登录身份和审批范围，再从原独立复验入口读取材料。候选不符时禁止发起原件读取，证据摘要不符时提示失配。

53 项 App 和前端回归通过。两条模拟 Check 使用实际 C2/C3 QA 的审批引用生成链接。真实 Chrome 使用从 C3 Check 回执取得的路由进入本机工作台，点击后 6.6 秒显示两侧 QA 及两条原件引用。错误候选在原件读取前被拒绝，错误摘要时页面隐藏结果，另一租户请求原件返回 404。私有验收位于 `artifacts/phase-experiments/20261211-native-r6-check-KDrepz/`，GitHub Check 使用替身，Chrome、工作台和 QA 原件为实际组件。

真实安装的仓库范围复查确认 `guangxinsuuu/EvidCodingAgent` 已获选中安装的源码和 Checks 权限，`guangxinsuuu/EvidSupportSUT` 仍待授权。启用 Framework 仓库的权限不足以访问客服业务候选。

[操作员入口](../../../apps/github-app/src/main.ts) · [派发与对账](../../../apps/github-app/src/native-evidence-check.ts) · [验签与事务测试](../../../apps/github-app/src/native-evidence-check.test.ts)
