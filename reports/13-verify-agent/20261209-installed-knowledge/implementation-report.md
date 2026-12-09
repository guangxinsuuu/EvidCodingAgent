# GitHub App 从安装资产读取定版业务知识

2026-12-09。GitHub App 在装配受信 PR 快照时，把登记的知识版本和 SHA-256 交给 Python 装配器。装配器重验该清单和实际读取的文件，再通过现有目录与材料权限向任务提供规则。客服目录提交和规则正文的来源提交各自保留。ML 使用它独立的规则与规划合同。产品基线和候选仍来自为本次 PR 创建的独立 Git 对象库。

两个知识包在无 Git 工作树的临时安装目录中读取成功，规则正文匹配原 Git 读取。篡改文件、同时重发清单与正文、混用修订以及符号链接均被拒绝。历史正文权限仍先于正文读取。平台当前构建的 Git HEAD 仍用于装配器身份。

安装读取接口留在目录装配层。新版 App 可用受信配置的 `installed_platform_commit` 显式固定装配器版本。若安装目录有 Git，则同时核对 HEAD。这个配置属于部署身份，独立于从产品对象库重验的 B/C 和树。

验证包括 92 项 Python 目录和装配测试，以及两个业务从签名投递经 PostgreSQL、Git、Python 装配、LangGraph 到 Check 对账的 4 项 Node 测试。GitHub 与模型提供方使用测试替身。实际 GitHub 安装、Webhook 与 Check 发布仍待联调。

随后从 `26b09df36aad7c1e150db63e0b5c71edfe04af49` 导出无 Git 目录的安装文件，复用本机 Node/Python 依赖。构建后的 GitHub 装配器在 SaaS 和 ML 上都重验了准确 Git 候选树及各自规则原件。任务状态为 `NOT_RUN`，共 93 项 Python 目录与装配测试通过。旧 SaaS 许可 `10bc0c9a-965d-458b-90eb-db2c3e846ae8` 的原件也重新核得摘要 `2319e9999e872b212953633fffd8c1a035c8d8abba5b3200601e571df69922a0`。兼容范围仅用于原件重读。
