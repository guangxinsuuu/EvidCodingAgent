# GitHub App 的安装和真实投递验收

2026-12-09。接入仍采用咨询式 Check Run。新增运维入口把 GitHub 配置可用、原投递已持久化以及外部 Check 已确认三个事实逐项核对。

- `pnpm github:preflight --config <private-file> --webhook-url <https-url>` 使用登记 App 身份读取对应仓库的安装、事件订阅、权限和 webhook 地址与 SSL 设置。再尝试签发只覆盖目标仓库的读取令牌和 Checks 令牌，核对仓库的稳定 ID。该命令只建立配置与访问证据。[GitHub App API](https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10#get-a-repository-installation-for-the-authenticated-app)
- 加上 `--delivery <repository-id>/<numeric-delivery-id>` 后，回读 GitHub 原投递。把实际签名头的指纹同本地已验签的收件关联，继而核对该投递产生的当前 Run、实际 PR head 及原 `neutral` Check。错签名、相邻租户、已有其他触发源或过期候选不能形成连通性结论。[GitHub webhook 投递 API](https://docs.github.com/en/rest/apps/webhooks?apiVersion=2026-03-10#get-a-delivery-for-an-app-webhook)

收件仍以原投递 ID 去重。验签指纹和收件写入同一事务，服务端不保留签名头本身。密钥轮换后，内容完全一致的重新投递可为同一收件留下新的验签指纹，审查身份和派发次数保持原样。

GitHub API 响应使用协议替身，验签 HTTP、精确 Git 装配、PostgreSQL、LangGraph 和 Check 账本均经本地执行。全量回归 674 项通过，零失败和跳过，包含真实版本变化出现时审计报告 `GITHUB_REVIEW_SUPERSEDED`，以及错误指纹被拒绝。已连接的 GitHub 能读取目标代码仓库，连接器的可见安装里暂无本项目自有 App。外部 HTTPS 入口、真实 GitHub 投递及实际 Check 发布仍待具备该 App 安装配置信息后验收。
