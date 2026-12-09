# GitHub 原 Run 接管与 Graph 执行租约

原 GitHub Worker 使用按 Run 导出的稳定凭据。旧进程若错过续租或在接管后迟到，仅检查 PR 版本无法识别原 Graph 已失去租约。这个窗口可能让同一 Run 的旧 Graph 继续尝试提交下一步动作。

`planNextReview()` 在准入时传入本次 PostgreSQL 调度租约及原 Run 主身份。Graph 用单文件凭据取得本次租约访问。Runtime 的 HTTP 鉴权识别租约，`decide()`、`submit()` 与 READ 派发在数据库中按相同调度行重新检查当前领取者，再处理 Run 行和预算。租约过期或更换只拒绝旧请求，原 Run、已预留动作与在途收据继续供新领取者对账。PR 被替换或安装撤销继续走原候选撤销路径。

使用实际 Git、装配器、LangGraph 和 PostgreSQL 通过 8 项 GitHub 协议测试，覆盖 SaaS 客服与 ML 各一轮。两轮均先中断 Graph 再接管原 Run。旧凭据读取被拒，模拟请求已过第一道鉴权的迟到派发也被事务拒绝，新 Worker 沿用原输入和额度完成。GitHub API 与模型响应使用协议替身。
