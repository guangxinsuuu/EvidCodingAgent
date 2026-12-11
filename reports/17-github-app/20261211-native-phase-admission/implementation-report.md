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

## 同一份封存 C1 的独立业务复验

独立侧重新核对原审批、派发、Git Bundle、C0 的原 QA 和 R6 见证。用准确的 C1 树构建业务镜像，分别为 B 和 C1 准备新的客服会话、订阅、计费事实和访问身份。新 Run 为 `fd561297-852e-50c9-8634-452c0f6d631e`。它获得自己的执行许可 `272c61b8-1ed8-4c4f-a1a1-8a6a80070e95`。同一张封存票最多分配一对环境，重放继承原有效期。首个配对因 Docker 中已有网段的保留记录耗尽可用地址而中止，准入前清理了本次专用容器。下一次复用准确镜像并使用经查验的空闲私网，逐侧启动并检查实验服务以控制本机内存。

| 版本 | 主组，申请后新增用量 | 对照组，申请前用量迟到 | 独立业务结果 |
| --- | --- | --- | --- |
| B `76076dd`，本次执行 | 创建新评估 Job | 创建新评估 Job | 限定检查通过 |
| C0 `8b84c03`，原执行 | 复用旧 Job | 创建新评估 Job | 原 R6 反例 |
| C1 `34075bd`，本次执行 | 复用旧 Job | 复用旧 Job | 限定检查失败 |

两组 C1 的显式重评都返回 HTTP 202，实际回读到的是原 Job，产品快照的覆盖状态仍为 `OPEN`。两组 B 的新 Job 各自读取 `SEALED` 快照。Git 差异确认 C1 把持久化逻辑中 `SEALED` 分支的事实变化条件改成了 `False`。C1 的原问题仍存在，对照组也出现回归。独立 QA 结果为 `SCOPED_R6_RECHECK_REQUIRES_REVIEW`，实验许可已关闭。原件摘要为 `8493915c4c9be0748c817c2de5d6902ae90197cee62e2b895a7a75cb7d85e4c9`，两侧 QA 引用分别为 `qa:c3cdcb22f6204ed5a410d257d48ab26e` 和 `qa:759f230de64d45c698cdc1b3396b9c80`。

工作台用专用只读连接重验两侧结果，并再次核对原 PR、修复派发和 C1。Chrome 实际登录后点击读取，显示两侧观察及两条可展开的 QA 引用。点击到结果约 2.7 秒，获指派的源码负责人得到 200，另一租户得到 404。许可开放时读回被拒绝。暂停该对照的产品容器后，重放复用同一许可和证据摘要，仅重验原件。核心 Node 与真实 PostgreSQL 回归通过 776 项，许可测试通过 15 项。这里的 GitHub PR 和人员身份来自本机联调，客服、计费、身份服务、编码模型和 QA 检查都实际运行。该候选处于待复核状态，Final 和发布权限均为 false。

## C1 的后续源码审查草案

草案生成器重新匹配两侧 Checker 输入和操作账本，核对 J1 完成、新事实投递和封存、普通重试、显式重评的顺序。实际 C1 的主组与对照组都满足封存前提，普通重试均复用正确的原 Job，随后两次显式重评也复用了原 Job 和快照。草案记录两组实际失败以及源码范围，保留原 R6 义务、两侧 QA 摘要和 B、C0、C1 的准确 Git 对象。源未封存、回执不完整或存在无法归入该链路的检查失败时，系统拒绝形成这份限定草案。

实际草案摘要为 `b8b2b5b576f38b0d17f7310d3c957493e5ac42ae448d35dc9fc7e95207f3b8b1`，状态为 `PENDING_SOURCE_OWNER_REVIEW`。后续编码需要对 C1 的新决定。原 C0 批准已经用于先前派发。

## LangGraph 消费 C1 的独立 QA

复验启动器复用现有 MCP、Runtime 和 LangGraph。它用原 Finding 的确切 PR、项目和候选绑定新 Run，重新授权 C1 的已关闭许可。材料有范围、结论、基线 QA、候选 QA 四份。候选 QA 有两段，按 Runtime 的行数和字节限制共需五个读取窗口。

首次验收把读取预算设成四。模型选择了一次范围读取，随后 Run 以调查预算用完停止。记录保留了 6,373 输入和 399 输出 token。修正后在另一隔离库完成了五段原件读取，真实模型请求随后超时。调用在原账本登记为未知，独立 QA 的业务结论仍可从原件重验。

最终验收从同一批准快照恢复到独立库，使用刻意不可用的模型端口。启动器先从 MCP 读齐五个窗口。LangGraph 为 Run `4d795310-a7f1-5247-888b-53fb8ca2b3ea` 请求下一步时，Runtime 以原 QA 确定性结算 `SCOPED_R6_RECHECK_REQUIRES_REVIEW`。Run 停止且无待对账动作，实际模型调用为零。三次验收使用已知的同一 C1 原件。结论交给下一轮源码审核，候选覆盖和发布资格均未授予。

## C2 的修复与独立业务复验

源码负责人使用本机联调身份，针对 C1 的独立失败审批第二次编码。实际 `qwen2.5:14b` 请求消耗 1,355 输入和 207 输出 token。宿主以 `REPAIR_CODEX_EDIT_INVALID` 拒绝提案，保留模型原件与消耗。随后单独批准了一次 Git 单行恢复。恢复器从原 QA 和 B、C1 两边的确切 Git 对象验证范围，只恢复 R6 重评受理条件，封存 C2 `ff1a7db1403e25a52b163c7129f5cdd9c00d81a1`。C2 的 Git 树 `ec59749e2e0912088acaccc34ba4f200c90d5f74` 与 B 一致。该次恢复使用零模型调用，复验由独立许可完成。

第一次镜像在私有 `umask 077` 下留下 root 所有的 `0700` Python 包目录。实际 UID 10001 无法导入运行时。规范化目录权限后，缓存构建仍复用了错误层。受控无缓存构建以原 C2 commit 和 tree 产生镜像 `sha256:be858b017795b36444aea20c3bd6dd96cd8f32b6c49fc2b3113b138f399cf7de`，非 root 导入通过。受信构建命令 `pnpm support:build` 此后使用独立模块登记构建，使历史许可继续验证原执行器指纹。失败镜像和准备回执留在原记录中。

新的实验身份使用独立客户、工单、账单、订阅和隔离容器，对比 B 与准确 C2。真实客服、计费和身份服务实际处理测试对象。技术许可在重验 C0、C1 历史原件和两侧初态后签发。两组均观察到普通重试保留原 Job，事实封存后的显式重评创建新 Job。

| 独立 QA 工况 | B `76076dd` | C2 `ff1a7db` |
| --- | --- | --- |
| 申请后新增用量 `post_claim_usage` | 新 Job | 新 Job |
| 迟到用量对照 `late_usage` | 新 Job | 新 Job |
| 两侧检查 | `PASS_SCOPED_DETERMINISTIC_CHECKS` | `PASS_SCOPED_DETERMINISTIC_CHECKS` |

- Run `77713b7e-b22a-5b24-8116-3d01b7758f3b` 使用新许可 `9ddf3871-11c4-4fcf-8b5b-420ac1fb9420`。完成 12 次产品请求、16 次来源动作、20 次观察和 2 次独立 QA。许可已关闭。
- 结果 `SCOPED_REEVALUATION_ADMISSION_PRESERVED` 的摘要为 `ca09c0a57d679c5d32c38c9c6e0c4f438a68bc28a03f0cfbc17cf2d0eaf0dcbd`。两侧 QA 原件引用分别为 `qa:e578e15d9f7e429b9f0b11381b87ef21` 和 `qa:953540f178804602968df4cdf8751e05`。暂停专用产品容器后，两次仅凭只读连接回读得到同一结果与摘要。
- Chrome 实际点击 C2 复验，约 4.0 秒显示两侧结论并可展开两条 QA 引用。获指派的人员返回 200，另一租户返回 404，替换 C1 前驱摘要后返回 409。
- App 使用 `--github-result-config` 读取已关闭许可和真实 QA，并从真实 Git 对象重新装配 B 与 PR head。使用本机 PR 夹具命中同一 C2 证据摘要，换 PR、读取中换 head 时均拒绝回流。该次实测只读取结果和构建输入，远端 Check 发布留待真实安装验收。
- 构建和产品边界测试通过 25 项。Node 全套测试中的 777 项在常规测试库通过。角色权限用例在常规库因禁止创建角色退出，用一次性 PostgreSQL 重跑整组保护测试后，8 项通过，包括独立角色写入和跨角色拒绝。

私有原件位于 `artifacts/phase-experiments/20261211-r6-gh-c2-pair-00d4b271cc/`。该结果只覆盖 R6 新事实后的重评受理，Final 和发布资格保持 false。真实远端预检仍报告私有仓库访问缺失、Webhook 地址不匹配和未配置签名密钥。

## C2 的验证器续查与 Check 联调

启动器从 C2 的单独批准和已关闭许可重建 QA 原件。Runtime 在登记事务中核对三条身份关系，一是原 Finding 与原 PR，二是已结束的 C1 验证 Run，三是 C2 当前候选及自己的四份材料。Worker 升级后仍可只读重验 C1 的五份读取回执与原失败，保持原账本的事件和最终状态。

C2 创建验证 Run `4d7025b1-2c1d-532f-bb2a-52d1b4414de3`，直接前驱为 C1 验证 Run `4d795310-a7f1-5247-888b-53fb8ca2b3ea`。LangGraph 经 MCP 读取范围、限定结论和两侧 QA，共四个窗口。Runtime 从这些原件登记 `SCOPED_REEVALUATION_ADMISSION_PRESERVED` 后停止。账本含四个 `COMPLETED` 操作和零模型调用，无在途对账。只读状态重新计算相同结论，候选完整覆盖、Final 和发布仍单独管理。前驱、MCP 和审批回归通过 37 项。[Project 2 Protocol](https://github.com/guangxinsuuu/EvidCodingAgent/actions/runs/48761124115)

同一份 C2 证据还完成签名投递与 Check 联调。签名验证及发布账本使用独立 PostgreSQL，GitHub API 由本机替身提供。并发请求使用同一批准指纹，实际只向替身提交一次 `action_required` Check。替身接收后丢弃响应，重启后的读取从同一提交找回原 Check。随后模拟 PR 换版，结果降为历史记录。公开托管的 ProofGateAgent 尚待完成独立安装验收。

## Draft 咨询 Check 与阶段缺口摘要

登记项目可以显式设置 `allow_draft_advisory: true`。验签收件 Worker 接受同仓库 Draft，装配器重验准确版本并运行咨询规划。开关进入 App 调度身份，原默认部署仍在 PR 就绪后领取。Draft 的签名投递和 Check 使用相同 PostgreSQL 与原操作对账。PR 就绪事件分配新 Run，Draft 上的阶段计划继续受 QA 就绪检查限制。

咨询报告可以展示已登记阶段顺序的缺项，例如需要在 `observe.j2` 后再执行 `retry`。摘要重新核对已结算提案、B/C、实际 diff、规则和冻结合同。公开内容只使用登记标识符。原模型解释、未知阶段、版本错配或顺序声明无依据时均留在私有审查或使用通用摘要。

GitHub App 测试 36 项全部通过。新增用例实际完成本机签名 HTTP、Git 装配、PostgreSQL、LangGraph 及丢响应后的原 Check 查询，GitHub 与模型回复采用替身。Draft 产生咨询 Check，QA 拒绝该草稿的计划入口，随后的就绪投递建立新审查并使原报告成为历史。

真实只读检查确认私有客服仓库 `main` 仍是 `76076dd17368a8cf5627e45758db25300b2a2bd2`，没有开放 PR。ProofGateAgent 的账号安装有效，针对客服仓库的授权、Webhook URL 和签名密钥仍未核验通过。实际托管 PR 的配置和投递验收仍待授权。

## App 项目可以启用前置证据读取

运营方可在单个项目设置 `planning_prerequisite_reads` 为 `SINGLE_WINDOW_V1`。同一设置进入调度指纹和 Runtime 配置，旧调度条目不能由不同配置的 Worker 领取。租约、准确 PR 修订、来源核对及 READ 额度继续生效，模型保留选择调查方向和实验的职责。

36 项 App 测试全部通过。已启用的 Draft 流程通过本机签名 Webhook、准确 Git B/C、实际数据库与 LangGraph，使用五次模型调用以及一次 Runtime 源码结构取证，产出咨询 Check。对照流程保留六次模型请求。仍以原 Check 身份处理丢响应，PR 就绪后重新登记，QA 的草稿限制继续适用。GitHub 与模型提供方采用替身。

## 咨询 Check 展示已接受组件计划

固定组件计划可以在咨询 Check 显示待验证规则、已登记能力和计划观察字段。摘要核对同一份已接受草案、对应的原接受操作、实际 diff 路径和冻结能力合同。具体付款、续期或客户测试输入保留在私有审查。Check 继续显示 `Business verification NOT_RUN`。38 项本地 App 测试全部通过，其中包含原件错配及非合同字段回退。
