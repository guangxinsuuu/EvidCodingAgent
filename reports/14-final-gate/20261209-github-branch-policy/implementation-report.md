# GitHub 托管回归与 Final 分支规则预检

GitHub Actions 已对 `be43fdc340bb644596c8b54e9fb91d20ca03ff0c` 完成第一次推送回归。托管 Linux Runner 使用 PostgreSQL 16，三个 Python 测试组分别通过 45、88 和 49 项。TypeScript 通过 707 项，独立 PostgreSQL 角色验收通过，私有归档用例因托管环境无归档跳过一项。该结果覆盖平台协议与数据库权限。 [GitHub Actions 原运行](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48192634898/job/147924139232)

运行 `pnpm github:final-branch-policy --config <私有安装配置> --repository-id <数字仓库 ID> --target-ref refs/heads/main --mode PULL_REQUEST_TEST_MERGE` 可检查已登记目标的生效 Rulesets。CLI 按仓库申请 Metadata-read 安装令牌，回读仓库数字 ID，再查询分支规则；最多检查四页。若有权限问题、重复页或响应结构不完整，报告失败。

预检保留规则集数字 ID、实际配置的 Final App ID 和是否严格追随目标分支。合并队列使用 `MERGE_GROUP`，要求目标存在队列规则。如果 `EvidCodingAgent / Review advisory` 被误选为 required check、Final 未绑定到准确 App、选择了错误目标模式或普通 PR 使用宽松规则，分别给出问题代码。该入口没有 Checks 写入接口，旁路主体和经典分支保护需在部署验收中独立核对。 [生效分支规则 API](https://docs.github.com/en/rest/repos/rules?apiVersion=2026-03-10#get-rules-for-a-branch) [GitHub Required Checks 行为](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-status-checks-before-merging)

2026-12-09 的公开只读回查中，`EvidCodingAgent/main` 的保护字段为 `false`，生效规则列表有 0 条。当前测试证明工具可识别不同规则配置。项目专用 App 的真实安装、业务 Final Check 发布和分支拦截仍待验收。

后续增加 `pnpm github:final-check-audit --config <私有安装配置> --request <Final 预检请求>`。它用仓库限定的 Checks-read 令牌读取指定合并提交上准确 App 与名称的运行记录，前后重验 Git 树和数据库收据。对可能满足 GitHub 门禁的 `success`、`neutral` 或 `skipped` 分别保留记录 ID。当前 Final 收据缺失和可见远端标记尚未绑定到发布决定会给出不同状态。 [GitHub 的必需检查判定](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-status-checks-before-merging)

GitHub App 回归共 23 项通过。GitHub 响应使用替身，Git、PostgreSQL 与 LangGraph 在本机执行，覆盖错 App、回读期间撤销、原 Check 分页以及现有咨询发布恢复。

## 独立 Final App 绑定

GitHub 的 Checks 写权限按仓库授予。必需检查可同时按 `context` 和 `integration_id` 限定来源。Final 范围现分别绑定投递 App 与独立的 `final_check_app_id`，避免咨询 Check 的 App 凭据成为受保护检查的发证身份。 [Check Runs API](https://docs.github.com/en/rest/checks/runs#create-a-check-run) [Rulesets API](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch)

`final-qualification` 要求分支规则中的发布者命中已在签名范围登记的独立 App。历史未绑定范围可以继续核对 Git 树和收据。`final-branch-policy` 接受 `--publisher-app-id`，可在安装阶段查询目标发布者。`final-check-audit` 使用原安装的只读令牌核对独立 App 的同一提交和检查名。隔离数据库和 GitHub 响应夹具验证了同 App、错 App、旧范围和替换发布者的阻断。真实 GitHub 分支规则、私钥和 Check 均未变更。

`pnpm github:final-publisher-preflight --config <咨询安装配置> --publisher <私有发布者配置>` 使用发布者私钥核对相同登记仓库的安装、完整 App 权限与两枚窄用途短期令牌。发布者配置包含 App ID、安装 ID、仓库 ID 与私钥文件路径。测试夹具验证了独立成功、同 App、写权限缺失、权限过宽和仓库 ID 不符；咨询私钥无需载入。该入口只报告安装资格，实际独立 App 和目标仓库授权仍待验收。
