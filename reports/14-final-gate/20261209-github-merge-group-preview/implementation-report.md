# GitHub Merge Queue 的 Final 只读预检

2026-12-09。`pnpm github:final-preview --config <app.private.json> --request <request.private.json>` 使用同一 App 的 GitHub 投递历史，取得 `merge_group.checks_requested` 的安装、仓库、投递号与临时 head。队列来源通过 `Contents: read` 和 `Merge queues: read` 的窄令牌回读临时 ref 和 Git 树。当前队列 head 移动时，旧投递的候选立即失配。[GitHub Merge Queue](https://docs.github.com/en/enterprise-cloud%40latest/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)

独立 QA 签名的候选摘要可绑定 App、安装、仓库和原队列投递。预检通过 `ProtectedFinalStore.receiptFreshness()` 只读比较相同候选范围、签名裁决和当前规则修订。在前后两次外部回读之间发生的规则撤销，会在第二次账本检查中显示为过期。GitHub 与 Registry 各自报告观察时点。真实发布还需原件复核、有效人员授权和实际 required check 的发布及撤销机制。

在隔离 PostgreSQL 16 中通过 12 项测试，覆盖角色隔离、真实 Ed25519 签名、原件字节、CLI 输入、错候选或树拒绝、同 SHA 规则撤销。GitHub 的队列投递、只读令牌和 API 回读采用协议替身。过程中未创建 GitHub Check。正式队列验收需要符合 GitHub 条件的组织测试仓库。[GitHub Webhook 事件](https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group)
