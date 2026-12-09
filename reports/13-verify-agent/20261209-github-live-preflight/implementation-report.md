# GitHub App 的安装和真实投递验收

2026-12-09。接入仍采用咨询式 Check Run。新增运维入口把 GitHub 配置可用、原投递已持久化以及外部 Check 已确认三个事实逐项核对。

- `pnpm github:preflight --config <private-file> --webhook-url <https-url>` 使用登记 App 身份读取对应仓库的安装、事件订阅、权限和 webhook 地址与 SSL 设置。再尝试签发只覆盖目标仓库的读取令牌和 Checks 令牌，核对仓库的稳定 ID。该命令只建立配置与访问证据。[GitHub App API](https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10#get-a-repository-installation-for-the-authenticated-app)
- 加上 `--delivery <repository-id>/<numeric-delivery-id>` 后，回读 GitHub 原投递。把实际签名头的指纹同本地已验签的收件关联，继而核对该投递产生的当前 Run、实际 PR head 及原 `neutral` Check。错签名、相邻租户、已有其他触发源或过期候选不能形成连通性结论。[GitHub webhook 投递 API](https://docs.github.com/en/rest/apps/webhooks?apiVersion=2026-03-10#get-a-delivery-for-an-app-webhook)

收件仍以原投递 ID 去重。验签指纹和收件写入同一事务，服务端不保留签名头本身。密钥轮换后，内容完全一致的重新投递可为同一收件留下新的验签指纹，审查身份和派发次数保持原样。

首轮使用协议替身提供 GitHub API 响应，本地执行验签 HTTP、精确 Git 装配、PostgreSQL、LangGraph 和 Check 账本。全量回归 674 项通过，零失败和跳过。错误签名指纹被拒绝，审计期间版本变化返回 `GITHUB_REVIEW_SUPERSEDED`。

## 专用 App 的实际复查

使用项目自有 App 的本机 PEM 签名，GitHub 返回 PR 已订阅，框架仓库已按选定仓库范围安装。针对该仓库签发的 Contents／Pull requests 读取令牌和 Checks 写入令牌均已核验。客服被测仓库的安装查询仍返回 404。App 的 Webhook 域名已关联现有 HTTPS 隧道，探查时接收路径和签名密钥仍待在 GitHub 登记。

在隧道指向的本机端口短暂运行实际 Webhook 路由，使用两个合成 ping 检查透传。无签名请求返回 401，使用本机配置签名的请求返回 202。临时监听器已停止。该结果覆盖 HTTPS 透传及接收端 HMAC，GitHub 原生签名投递和实际 Check 尚待验收。

- `pnpm github:discover-installation` 用 App 身份查指定仓库的安装，并验收按仓库缩小的短期权限。
- `pnpm github:preview-pr --config <private-file> --pull-request <repository-id>/<pr-number>` 通过同一个装配器预览准确 Git 树、业务包和变更意图。装配后重新读取 PR，移动的版本返回冲突。此入口只申请读取用途令牌，不启动模型或 PostgreSQL。
- 23 项 GitHub App 回归在本地 PostgreSQL 完成，零失败和跳过。预览路径使用真实 Git 和 Python 装配，远端 PR 快照由测试替身提供。

## 联合配置预检

普通 `preflight` 会检查 Webhook 和每个登记仓库，返回全部已观测缺项。带 `--delivery` 的审计仍须通过原有配置门禁。

用实际 ProofGateAgent 和登记的客服目标重跑，退出码为 `2`。GitHub 返回 Webhook URL 未匹配、签名密钥未登记，客服仓库安装查询返回 `404`。同一响应保留三个阻塞，未写入 Check。最新原生投递返回 `502`，本机合成签名透传结论仍有独立记录。 [GitHub App Webhook 配置与投递 API](https://docs.github.com/en/rest/apps/webhooks)
