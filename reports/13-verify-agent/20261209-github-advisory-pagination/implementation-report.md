# 对账同一提交上的多页 GitHub 审查

2026-12-09。GitHub App 的咨询式 Check 在同一个提交上可能产生多轮记录。连接在 POST 后断开时，发布 Worker 要从 App、提交、检查名和原外部操作 ID 重建回执。

`findAdvisoryCheck()` 现以固定 GitHub URL 和有界页数读取同一列表。每页数量一致并完成遍历，才接受唯一匹配的原记录。页间重复 ID、返回数变化或超出页数上限均保留结果未知。默认最多四页，为原 90 秒发布租约留出结算时间。

协议替身验证匹配记录出现在第二页、完整无匹配、重复外部 ID、列表漂移和超出预算。原对账仍只请求 GET，真实 GitHub App 的专用安装与投递待连接。[GitHub Check Runs API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)
