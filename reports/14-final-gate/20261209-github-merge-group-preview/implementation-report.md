# GitHub Merge Queue 的 Final 只读预检

2026-12-09。`pnpm github:final-preview --config <app.private.json> --request <request.private.json>` 使用同一 App 的 GitHub 投递历史，取得 `merge_group.checks_requested` 的安装、仓库、投递号与临时 head。队列来源通过 `Contents: read` 和 `Merge queues: read` 的窄令牌回读临时 ref 和 Git 树。当前队列 head 移动时，旧投递的候选立即失配。[GitHub Merge Queue](https://docs.github.com/en/enterprise-cloud%40latest/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)

独立 QA 签名的候选摘要可绑定 App、安装、仓库和原队列投递。预检通过 `ProtectedFinalStore.receiptFreshness()` 只读比较相同候选范围、签名裁决和当前规则修订。在前后两次外部回读之间发生的规则撤销，会在第二次账本检查中显示为过期。GitHub 与 Registry 各自报告观察时点。真实发布还需原件复核、有效人员授权和实际 required check 的发布及撤销机制。

在隔离 PostgreSQL 16 中通过 12 项测试，覆盖角色隔离、真实 Ed25519 签名、原件字节、CLI 输入、错候选或树拒绝、同 SHA 规则撤销。GitHub 的队列投递、只读令牌和 API 回读采用协议替身。过程中未创建 GitHub Check。正式队列验收需要符合 GitHub 条件的组织测试仓库。[GitHub Webhook 事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group)

## 普通受保护的 PR

个人仓库的首轮验收可走普通受保护分支。`GITHUB_PULL_REQUEST_TEST_MERGE` 范围记录原 PR、head、base 与本次待验的测试合并提交。App 回读 `mergeable` 和 `merge_commit_sha`，同时确认测试合并 Git 对象的两个父提交分别等于当前 base 和 PR head。任一版本变化、可合并性待计算、错误父提交都会在读取 Final 收据前停下。该分支仍是本地预检，实际 required check 对应哪一提交要在 GitHub 的 PR 界面验收。[GitHub PR API](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10#get-a-pull-request) [Required checks 与 test merge](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#conflicts-between-head-commit-and-test-merge-commit)

两来源的全量回归通过 702 项。独立数据库角色测试仅在单独的隔离 PostgreSQL 运行。
