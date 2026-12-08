# GitHub 安装仓库与业务包绑定

2026-12-09。项目登记分别保存 GitHub 安装、仓库和实际来源 URL，以及选择的知识、执行、独立验收包。这样团队可对自己的 ML 仓库启用同一业务包。包中原来的上游地址仍用于本地实验的独立 Git checkout。

`GitHubReleaseAssembler.prepare()` 在安装范围内读取 PR 的提交，确认 Git 对象后，把实际仓库绑定和比较版本交给 Python 装配器。`ProductGitReader` 核对独立对象库的 origin，继续采用产品登记的物理路径和逻辑命名。`ProjectReviewAdmission.freezeTask()` 核对部署登记、PR 来源与 v2 装配材料指向同一安装和仓库。完成的任务仍只允许咨询审查，实验接入使用另行授予的许可。

用客服和 ML 两个独立 Git 夹具复用同一装配器和 LangGraph。ML 的安装来源与业务包的上游地址不同。两例都从验签收件进入真实本机 PostgreSQL；验证了进程接管、送错仓库或安装拒绝、目标版本变化撤回及原 Check 对账。GitHub 和模型响应采用替身，Checks API 尚待真实 App 安装和同一 PR 的原投递验收。

针对性运行通过 17 项 TypeScript 测试和 12 项 Python 测试。
