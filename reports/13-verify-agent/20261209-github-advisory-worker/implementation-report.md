# GitHub PR 审查调度与咨询 Check

`github:serve` 使用操作员私有配置运行回环 Webhook 入口和后台 Worker。交付路线为签名收件、按安装和仓库查当前 PR、冻结比较版本、调用现有 ReleaseBundle 装配器、登记 ReviewTask、运行 Python LangGraph，以及发布咨询 Check。源码由只读安装令牌按完整提交读取。候选 Git 对象从未 checkout 到控制平面。

投递和审查使用独立身份。投递结算、当前 PR 指针和新修订登记在同一个事务。重复当前快照沿用 Run，乱序观察不能覆盖更新的快照。Draft、关闭和超出首期范围的 PR 不会排入规划。旧修订保留材料、成本和历史回执。

已装配材料保存在审查记录内。Worker 恢复后复用原 Run 和冻结输入。Runtime 在同一 PostgreSQL 内核对当前审查资格，准入回执、派发登记和版本撤销可对账。已在途调用保留原结算。终态报告与 Check outbox 同事务登记。发布前读回准确 PR 对象，Check 请求不明时只查询原 App、提交和操作身份。

本地端到端验证使用签名 HTTP 投递、真实 Git 对象、Python 装配器、真实 PostgreSQL、回环 Runtime 和实际 LangGraph。GitHub 及模型返回采用受控替身。固定响应让无已确认规则的任务结束并保留缺项。模拟 Graph 驱动中断后复用原输入且只发生一次模型调用。撤销后的 Run 无法新增模型调用。模拟 Check 已写入但回执丢失后查回原检查，总 POST 次数为一。发布前目标版本移动会撤下待发 Check，下一次回到同一版本仍建立新修订。服务进程启动、未签名请求拒绝、未登记投递忽略和 SIGTERM 退出均实测通过。

Runtime、审查工作台、状态工具和 GitHub App 的真实数据库回归共 654 项通过，零失败、零跳过。另有 132 项 Python 装配与目录测试和 45 项 Graph 测试通过。具体 App 安装、HTTPS 投递、授权 Git 拉取和外部 Check 回写仍需在真实仓库验收。当前结论限于咨询规划，业务验证状态为 `NOT_RUN`。
