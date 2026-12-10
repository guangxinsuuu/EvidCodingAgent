# ProofGateAgent 安装范围核验

2026-12-09 的真实只读预检确认 App 的登记安装有效，处于指定仓库授权模式。另用 GitHub CLI 核对了私有客服仓库 `guangxinsuuu/EvidSupportSUT` 的名称及数字 ID。该 App 查询同一仓库的安装时得到 HTTP 404。Webhook 当前域名符合登记的入口，路径不匹配，GitHub 未返回已配置密钥的标记。真实业务投递与 Check 发布仍未通过验收。

`preflight` 在来源权限未通过时读取两个准确端点，分别显示登记的安装和目标仓库的安装。真实复验输出 `registered_installation=ACTIVE` 与 `repository_installation=GITHUB_SOURCE_UNAVAILABLE`。测试覆盖账户安装有效而仓库不可见、两边均可见，以及目标返回另一个安装身份。诊断使用 App JWT 发出 GET，请求和输出均不包含仓库内容。完整预检仍以原有窄令牌校验为准。

[安装预检入口](../../../apps/github-app/src/main.ts) · [GitHub App 适配器](../../../apps/github-app/src/github.ts) · [GitHub 安装查询](https://docs.github.com/en/rest/apps/apps?apiVersion=2026-03-10#get-a-repository-installation-for-the-authenticated-app)

2026-12-11 复查仍返回账户安装有效、客服仓库不可访问、Webhook 路径未匹配及签名密钥未登记。实际 Check 验收仍需目标仓库访问与匹配的签名投递。

咨询 Check 的远端回读和未知请求对账改用仓库限定的 `Checks: read` 令牌。首次派发仍使用独立的 `Checks: write` 令牌。29 项 GitHub App 协议回归通过，包含真实 PostgreSQL、Git 装配和 LangGraph，GitHub 远端响应使用夹具。[检查回读](../../../apps/github-app/src/github.ts)
