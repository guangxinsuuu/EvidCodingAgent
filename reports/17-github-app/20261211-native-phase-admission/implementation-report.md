# ProofGateAgent 原生 R6 实验准入与结果回流

本轮将 PR 上获 QA 同意的 R6 计划接入客服产品的原生执行器。先核对当前 PR、原计划与 QA 决定，再绑定 B/C 两侧的实际 Git 树、部署、业务对象、固定规则和独立 Checker。技术准入单独签发许可，限制实际请求、来源动作、观察和 QA 检查的次数。每个新动作在进入派发前再次核对 PR 与 QA 决定。

| 入口 | 调用关系和保留的证据 |
| --- | --- |
| QA 授权 | `readCurrentPhasePlanForQA()` 返回绑定 Git 对象与已接受计划的私有草案。工作台使用 `github-phase-approval-cli.ts` 核对本人决定、草案摘要与当前来源，附上原 QA 命令和稳定绑定。 |
| 实物准入 | `github_approved_phase.py admit` 复用原有双侧部署预检，核实 Git commit 和 tree、首次提交空态、业务对象与身份隔离。先封存授权绑定，再登记预算许可。 |
| 派发 | `GitHubPhasePermits.begin_dispatch()` 核对最新 PR 与批准，原许可账本记录预留、派发和完成。PR 与本地账本之间存在网络窗口，已经派发的操作保留原回执。 |
| 复验 | `check` 读取已完成的原操作，按原许可运行受保护 Checker。历史读取需重新核对仓库访问权，保留原候选和批准状态。 |
| 回流 | `preview-native-phase-result` 通过独立 SELECT 身份重建实物回执，按原 Run、父输入摘要、PR、B/C 和接受计划匹配结果，返回前再次核对当前计划。只呈现已登记的限定观察、QA 状态和证据摘要。 |

## 验证范围

- App 本地集成测试 34 项通过。测试实际执行 PostgreSQL 账本、Git 装配、LangGraph 和本地 HTTP，GitHub 与验证模型在集成测试中使用固定替身。新的回流测试保留真实 `false`、用 `null` 表示缺失，拒绝父输入错配和读取期间的目标换版。
- 原生准入按专用 PostgreSQL 测试覆盖派发前换版、QA 决定失效和撤回后的原回执结算。准入提交 `24e39f6` 的远端检查成功。[Project 2 Protocol](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48728658009)
- 回流提交 `9a76dbd` 的远端检查成功。[Project 2 Protocol](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48730425910)
- 私有客服仓库仍待 ProofGateAgent 获得选定仓库访问与正确签名 Webhook。真实远端 PR/Check 接入和发布资格继续按各自门槛执行。

## 真实客服实验

隔离环境通过本地模拟的签名 GitHub 投递创建审查，LangGraph 按固定模型响应完成调查和方案编译。App、Runtime、工作台 QA 账本和原生许可均在真实 PostgreSQL 上运行。实际业务环境使用全新的合成客户、工单、账单及订阅，两侧运行准确的 B `76076dd` 和 C0 `8b84c03` 镜像，通过 Chatwoot、Lago、Keycloak 和产品原生 Job 链路完成实验。为控制本机 Docker 内存，先后启动两侧并保持各自的容器和数据身份。

| 工况或裁决 | B | C0 |
| --- | --- | --- |
| 主实验 `post_claim_usage` 创建新评估 Job | 是 | 否 |
| 对照 `late_usage` 创建新评估 Job | 是 | 是 |
| 独立 QA 检查 | `PASS_SCOPED_DETERMINISTIC_CHECKS` | `FAIL` |

独立 QA 发现 C0 主实验在来源已封存后仍返回旧 Job，未满足新评估与父 Job 关联的要求。两侧共完成 48 个原生动作，包括 12 次产品请求、16 次来源动作和 20 次观察，另消耗两次独立 QA 额度。模拟 PR 换版在准入前拒绝旧批准，双侧完成后再次换版也拒绝新执行，动作数保持 48。QA 撤回并关闭技术许可后，只读角色重建了两侧原件。

App 使用重建的原件返回 `GITHUB_CURRENT_PHASE_RESULT_MATCHED`，并在实际重建期间模拟换版重验拒绝分支。该结果保留限定 R6 断言的失败，候选覆盖、Final 与 Check 发布均未获得授权。本次使用的是已知回归样本。与真实远端 GitHub 的 PR 投递和 Check 回写属于后续接入验收。

- 实验 Run `830be9a9-e0bb-469e-8091-07ea5edeb339`
- 结果摘要 `0cc6636f32e5147bc7370020cba4dabe8dedf4d3e231da7254af0bdc02134ac6`
- 本机私有记录位于 `artifacts/phase-experiments/20261211-r6-native-pair-5a772d8788/`。两侧实验容器验收后暂停，数据库和 QA 原件已保留。

## 原许可动作恢复

`github_phase_completion_recovery.py` 接收固定许可和原动作 ID，使用 GitHub 历史审批核对与共用结算器。独立 SELECT 身份先验证原许可、动作与实验账本。原生业务动作已提交且结果原件完整时，按原动作补登记同一完成回执。缺少已完成原件时保留未确认状态。恢复入口只结算本地账本，派发和 QA 额度随原许可保留。

18 项 Python 准入、回流及结算测试全部通过。隔离 PostgreSQL 验证了许可撤回、原件变化、结算前中断和幂等回放。另对上述真实 C0 的重新评估动作重复调用恢复入口。模拟 PR 换版与许可撤回后仍能核对原回执，业务动作、QA 检查、许可事件数与额度均保持原值。

## Workbench 查看当前计划的独立 QA 结果

App 安装方可在单 PR 的 `qa_phase_reader` 授权中登记 `native_result`，指定原生配置、许可 ID 和独立只读连接文件。App 单独提供 `GET /v1/scoped-phase-plan/result`。该端点使用同一 PR 的读取令牌和安装方固定许可，拒绝调用方传入其他许可或 PR。Workbench 使用当前计划的会话权限，并复核结果 Run、PR、Git 比较对象、义务和回执摘要。

203 项 App 与 Workbench 回归均通过。独立 Chrome 会话登录实际工作台，点击读取并展开两侧 QA 回执摘要。B 和 C0 显示原实验的四个观察值，点击前原件调用数为零。模拟换版后再点击，页面撤下旧结果。另一租户访问相同结果返回 404。浏览器、隔离 PostgreSQL、工作台和独立 QA 原件均为真实组件，远端 GitHub 由测试替身提供。

- 无令牌、请求指定其他许可、旧 PR 分别得到 HTTP 403、400 和 409。
- 页面截图与浏览器回执保存在上述私有实验目录。
- 原许可恢复提交 `c274751` 的远端检查成功。[Project 2 Protocol](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48731271393)

## 同一 PR 的 Agent 结果续查

新增操作员命令 `review-native-phase-result intake` 与 `review-native-phase-result investigate`。命令按原 PR、计划、许可、Git 比较和证据摘要重验父 Run。子 Run 的身份稳定绑定同一许可，单独记录工具和模型预算。App 在权限行和 PR 当前指针的事务锁内登记子 Run，并在 READ 和模型派发前重查范围和租约。读取期间观察到 PR 换版会封停已领取的子 Run。既有本机续查沿用原入口。

真实原件首先进入通用结果续查。四份 MCP 材料和规则共读取 5 次，通用检查给出 `PRECONDITION_OR_OTHER_FAILURE`。原 Checker 同时报告多项后续事实与文案异常，通用检查没有把复合失败直接登记成 R6 反例。专项通道在只读角色下重新核对原动作、Checker 使用的输入和 R6 受理次序，独立确认首次 Job 完成、事件封存、普通重试复用及显式重评的实际返回。规则版本与原身份随见证进入结果材料，其他 QA 项保留。

在初始快照恢复出的隔离库，专项 Run `618786cd-6a3b-57fc-b1a9-82efe81c0675` 完成 7 次有界读取，证据门禁给出 `SCOPED_FAILURE_SUPPORTED`。只有原件读取时，已登记的 Finding 引用为空。重复读取复用同一 Run 和预算。模拟换版后继续进入当前续查被拒绝。该过程没有重跑客服业务，也没有打开 Final 或发布权限。

| 续查验收 | 模型调用 | 原件读取 | 确认结果 |
| --- | --- | --- | --- |
| 实际本机 `qwen2.5:14b` | 第一次完成并选择补读，第二次达到 180 秒超时 | 8 次 | `BLOCKED / MODEL_EXECUTION_UNCERTAIN`。保留第一次的 13,486 输入 token 与 452 输出 token，第二次费用未知。Finding 为空。 |
| 固定模型响应 | 1 次 | 7 次 | 独立门禁登记 `finding:545960dc-c37c-4d40-a391-a515b0815255`，Run 以 `SCOPED_FINDING_REGISTERED` 停止。 |

两次验收由同一原始快照分别建立隔离数据库。固定响应验收使用实际 R6 原件、MCP、Graph、Runtime 和 PostgreSQL。它验证了一条结构化提案从模型接口到证据门禁的协议，回放维持同一 Finding 和预算，模拟换版后拒绝使用旧结果。真实模型验收记录了未知结果并保留原调用，无自动重发。两个私有数据库归档和状态回执随实验保存在本机。两次验收均使用已知回归范围。

本地独立运行完整 Node 协议回归，773 项通过，1 项因临时工作区缺历史私有归档跳过。归档查验覆盖的业务只读入口使用原来各自的权限，当前续查没有扩大其范围。

## 原模型调用未知后的限定补评

操作员可用 `review-native-phase-result recover --recovery-call-id <原模型调用 ID>` 发起补评。App 要求 PR、计划、已关闭的原许可和实际 R6 见证仍匹配。登记事务检查前驱 Run、原调用、模型出箱、UNKNOWN 事件以及原回复是否已到。进程中断后的过期调用沿用既有恢复条件。客户端超时只接收已开始发送、超时前未收到响应头的传输回执。已取得响应正文、尚有未结算动作或证据换版时退出。

同一原许可最多登记一次补评。新 Run 重读相同业务证据和规则，使用独立预算，模型只可提交限定 Finding 或结束。原调用 `229fa37b-5bb3-4496-93ad-6814d63c0df9`、原出箱和未知费用保持原状。回归覆盖了错误调用 ID、不同证据、没有前驱、已收到部分正文和历史本机恢复。

固定响应验收在从实际超时归档恢复的隔离数据库运行。补评 Run `61cb0d9b-1cae-5b18-adde-609fa468c088` 读取 7 次原件、使用 1 次模型响应，登记 `finding:0d58a987-994b-4750-8589-9c3179a338b5`。重放复用原 Finding 和预算，模拟换版后入口拒绝续用。23 项相关 PostgreSQL、GitHub App、MCP 和 Graph 回归通过，无跳过。

同一归档另行恢复到独立数据库，实际本地 `qwen2.5:14b` 读取 7 次原件后，一次选择 `REPORT_FINDING`。Runtime 复核业务规则和新 Run 的证据回执，登记 `finding:f72011cf-9023-482f-a75b-a9f93531c297`。实际请求为 18,815 字节，初次调查第一轮为 49,946 字节。补评记录 4,282 输入和 584 输出 token，模型传输耗时约 77.3 秒。补评问题范围已收窄，两个请求的字节数和 token 用量只用于描述各次实际运行。

前驱调用及出箱的内容摘要在补评前后一致。业务执行、候选覆盖、Final 和发布权限保持原值。这条链路复用了原有实际 R6 实验，GitHub PR 状态由本机集成夹具提供。最新真实 GitHub 只读预检仍提示私有客服仓库不可用，以及 Webhook 地址和签名密钥配置缺项。

## 在当前 QA 计划查看已登记的 Finding

沿用 `GET /v1/scoped-phase-plan/result` 和现有成员权限。原生结果合法且许可关闭后，App 在只读 PostgreSQL 截面读取同一候选、同一计划、同一许可的实际 Finding。App 安装摘要与 Runtime 项目摘要分别核对，再用确定性规则重建原 Finding 的依据。返回前再次核对当前 PR。工作台校验候选、原生结果和材料摘要后，显示可展开的规则、差异及两侧 QA 引用。

以实际模型补评的 `finding:f72011cf-9023-482f-a75b-a9f93531c297` 完成 Chrome 验收。QA 登录后主动读取并展开六个原件引用。篡改 Finding 候选被后端拒绝，模拟 PR 换版后页面撤下已展示的材料，另一租户返回 404。前后模型调用数和工具操作数一致。浏览器截图与回执留在同一私有实验目录。

## 从实际 Finding 准备源码负责人审查

操作员命令 `preview-native-repair-draft` 指定 PR、已关闭的原许可和 Finding。App 复核原模型已消费提案、独立裁决、当前 PR 和两侧 Git 树。草案只给出该反例绑定的候选文件和 diff 摘要，以及新候选需要复验的 R6 主组和对照。根因保持待核实。

在实际模型原件的只读验收中，草案 `github-repair-brief:5532e09f67446e5418401bda0751e5b35260c75e86af8c0ef85b4f8afc48954a` 提议审查 `src/genai_support/integrations/persistence.py`。实际 B 与 C0 观察、规则和六项原件摘要随草案返回。重复装配得到同一摘要，错误 Finding、仍开放的测试许可和 PR 换版均被拒绝。模型、工具和结果 Run 计数未增加。该草案处于 `PENDING_SOURCE_OWNER_REVIEW`，修复和发布权限为 false。

## 当前 PR 的源码审批与本地编码派发

App 以单 PR 的专用读取凭据提供已重验的修复对象。工作台安装文件固定对象摘要与项目，原有审批账本指定同租户的源码负责人。批准、首次占用和首次派发分别重读 App。撤销与派发共用批准行锁。进程重启从原账本读取已登记决定，来源暂不可用时仍可撤销或对账。

在真实 Finding 的独立数据库副本中，用联调身份通过工作台接口批准。QA、其他租户和错误 CSRF 令牌不能执行该决定，模拟 PR 换版阻断了批准与派发。恢复联调的原 PR 后，正常 `codex-local-repair-cli run` 发出一次 `qwen2.5:14b` 请求，记录 6,560 输入和 159 输出 token。收集器封存候选 `34075bd1c3e2128d31c714d38088da77a8af71f5`，Git 树 `076fa796446e8fff474092b3def134a3bec2b827`。换版后重新运行只返回原结算回执。当前记录确认了审批、编码和封存，业务结论由该候选的独立 QA 决定。私有审批、派发与编码消耗归档于 `20261211-github-r6-repair-owner` 实验目录。
