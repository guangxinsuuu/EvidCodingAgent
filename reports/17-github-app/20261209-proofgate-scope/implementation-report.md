# ProofGateAgent 安装范围核验

2026-12-09 的真实只读预检确认 App 的登记安装有效，处于指定仓库授权模式。另用 GitHub CLI 核对了私有客服仓库 `guangxinsuuu/EvidSupportSUT` 的名称及数字 ID。该 App 查询同一仓库的安装时得到 HTTP 404。Webhook 当前域名符合登记的入口，路径不匹配，GitHub 未返回已配置密钥的标记。真实业务投递与 Check 发布仍未通过验收。

`preflight` 在来源权限未通过时读取两个准确端点，分别显示登记的安装和目标仓库的安装。真实复验输出 `registered_installation=ACTIVE` 与 `repository_installation=GITHUB_SOURCE_UNAVAILABLE`。测试覆盖账户安装有效而仓库不可见、两边均可见，以及目标返回另一个安装身份。诊断使用 App JWT 发出 GET，请求和输出均不包含仓库内容。完整预检仍以原有窄令牌校验为准。

[安装预检入口](../../../apps/github-app/src/main.ts) · [GitHub App 适配器](../../../apps/github-app/src/github.ts) · [GitHub 安装查询](https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10#get-a-repository-installation-for-the-authenticated-app)

2026-12-11 复查仍返回账户安装有效、客服仓库不可访问、Webhook 路径未匹配及签名密钥未登记。实际 Check 验收仍需目标仓库访问与匹配的签名投递。

咨询 Check 的远端回读和未知请求对账改用仓库限定的 `Checks: read` 令牌。首次派发仍使用独立的 `Checks: write` 令牌。29 项 GitHub App 协议回归通过，包含真实 PostgreSQL、Git 装配和 LangGraph，GitHub 远端响应使用夹具。[检查回读](../../../apps/github-app/src/github.ts)

`github:verify-ping` 读取 GitHub 保存的原始投递与响应。接收器先验证原请求的 HMAC，再返回绑定投递 ID、Hook ID 与原签名指纹的回执。CLI 使用本机私有 Webhook 密钥核验回执，凭此获得该次传输的证据。采用现有公网 HTTPS 隧道和临时监听器测试，无签名请求为 401，正确签名的合成请求为 202，回执 HMAC 核验成功。接收器已关闭。查询的 59 条 GitHub 历史投递里没有 `ping`，原生 PR 投递和 Check 仍待真实验收。[GitHub 原投递 API](https://docs.github.com/en/rest/apps/webhooks#get-a-delivery-for-an-app-webhook)

2026-12-11 的后续只读预检使用同一 App 的账户安装记录与客服仓库安装记录。已确认账户级登记涵盖 Contents 读取、Pull requests 读取、Checks 写入及 `pull_request` 事件。私有客服仓库的安装查询仍返回不可访问。同一次预检还有 Webhook 路径不匹配和未登记密钥两个缺项。现在预检会指出缺项来自哪个安装范围，API 未返回的权限保持未知。只读诊断没有改变应用设置或发布检查。[GitHub 安装 API](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app)
