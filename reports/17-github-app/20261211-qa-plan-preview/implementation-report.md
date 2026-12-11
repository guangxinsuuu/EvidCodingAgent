# GitHub PR 阶段计划的 QA 预览

2026-12-11。App 运维入口从当前安装和 PR 读取已接受的阶段计划，输出所测义务和候选身份，供 QA 判断实验是否值得准入。

- `pnpm github:preview-qa --config <private-file> --pull-request <repository-id>/<pr-number>` 以部署配置选择同一仓库、业务包和审查修订。App 在读库前后重新读取 PR，校对候选、目标分支、目标提交和本地安装撤销状态。目标提交前移或同一候选换了审查修订，均须重新选择当前计划。[App 入口](../../../apps/github-app/src/phase-preview.ts)
- PostgreSQL 只读截面提供实际装配包、提案和原调用回执。预览重编译原草案、核对原模型回复及接受决定，再返回义务、主组、对照和仍待业务验证的规则。原回复正文及源码不出账本。预览无执行、覆盖、Final 或发布权限。[计划复核](../../../packages/verify-runtime/src/phase-plan-preview.ts)
- 临时 PostgreSQL 的 46 项联合回归通过，无跳过。测试用本地签名投递及 GitHub／模型替身驱动实际 Git 装配和 LangGraph，完成 R6 计划后读取 QA 摘要。错安装修订、读期间目标移动、被替换的原回复和签名仓库撤销均遭拒；查看没有产生额外模型请求。
- 既有本地 QA 适配器的编译文件保持原字节，App 预览通过独立读口调用同一规划编译逻辑。升级后实际 C3 工作台在 12.1 秒重读同一限定通过、同一证据摘要，其他租户返回 404。原许可已关闭，未重新运行客服实验。[C3 复验原报告](../../13-verify-agent/20261211-saas-r6-qualification/implementation-report.md)

实际 ProofGateAgent 只读复查仍返回三项缺口。账户安装有效，客服私有仓库在该安装下不可访问，已登记的 Webhook 路径与预期不符，GitHub 未标记签名密钥已配置。真实 PR 投递、正式 QA 准入及向该 PR 回流业务证据仍待实测。此次预览未发布真实 GitHub Check。

## 当前 PR 的原生 R6 证据预览

`pnpm github:preview-r6-evidence --config <private-file> --pull-request <repository-id>/<pr-number> --result-config <native-audit-file>` 从实时 PR 装配精确 Git 比较，再通过既有 Workbench 审计进程重验独立结果。版本核对包含基线和候选各自的 commit 与树，以及租户、项目、源仓库、完整业务包、规则摘录摘要和 R6 义务。预览返回限定观察、来源摘要和实际审查 Run，原始模型内容留在审计账本。[回流预览入口](../../../apps/github-app/src/native-evidence-preview.ts)

实际 Git 核验确认 C3 与 B 提交不同、Git 树相同，C3 恢复了基线全部源码。只读预览可关联这次独立复验，正常发布规划仍拒绝空差异。在模拟 GitHub PR 来源下，使用真实 Git 对象及原生审计重读 C2 的待复核和 C3 的限定通过。把 C3 的通过结论换到 C2 时被拒，C3 的 `local-advisory.v4` 原件也不能用于 `local-advisory.v5` 的任务。53 项 App、Runtime 项目绑定和审批相关回归通过。真实 GitHub PR 投递、业务 Check 发布和 Final 仍需分别验收。
