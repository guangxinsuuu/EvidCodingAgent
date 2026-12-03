# 阶段实验规划、限定本地确认与独立关系评价

日期：2026-12-03。主项目：EvidCodingAgent；被测产品：独立 EvidSupportSUT。

**交付判断：代码接口与运行协议已实现并完成验证；真实模型选测能力尚未验收。** 最终固定代码的两个合格隔离样本 H/G 均未形成已接受阶段计划，不能进入自动业务执行。全部七次模型运行和失败记录均保留；没有以固定响应测试冒充 Agent 成功。

## 本轮范围

本轮把 Test Agent 的 PLAN_DRAFT 接到现有多阶段实验的真实接口，并增加操作员的限定本地规划确认。Agent 仍通过原 Python LangGraph 驱动 TypeScript Runtime；没有新增一条绕过 Runtime 的模型执行通道。

交付范围是“针对准确代码变化形成有接口依据的实验计划”。BOUND_PLAN 和 PLAN_ACCEPTED_FOR_REVIEW 均不表示业务通过。实际业务派发、当前候选覆盖、Final、Codex 修复和发布许可没有因计划被接受而增加。

冻结的 docs 与 README 没有修改。报告描述本次实现和验证事实，不替代原设计约定。

## 1. 本地规划确认

入口：`tools/confirm-local-planning.mjs` → `planning-confirmation.ts` → 私有 Runtime 启动配置 → `acceptRun()`。

- 确认记录绑定完整 ReleaseBundle 的规范化摘要，包括 B/C、材料、要求与来源身份。
- 明确记录操作员、用途和具体 requirement_refs；默认不确认其他要求。
- 只处理 LOCAL_CALIBRATION，不能解除 CONFLICT、UNVERIFIED、缺规则材料或全局缺项。
- 可限定承认模拟来源的 `source:pending-review` 提示；未确认要求仍保留该提示。
- 原始 Jira / ReviewRequest 中的 PENDING 原样保存；确认单独进入 RunState。
- 输入来自本机受信配置，不从模型、HTTP 提案或 Bundle 内的同名字段获取。
- 确认文件以 0600 独占创建；读取拒绝符号链接和组/其他用户可读文件。
- execution_authorized 和 release_authorized 固定为 false。此记录不是企业身份签名或业务 Owner 批准。

实际来源联调使用原七对象冻结包和三个已启动的模拟来源服务，每次使用继续复核权限。原任务只有 DEPLOY-1、DEPLOY-2、R5；尝试确认不属于该任务的 R3/R6 被拒绝。随后只确认 R5，R5 获得本地规划资格，两项部署要求仍因待确认、缺目录绑定及缺规则材料被阻止。没有把部署需求改成已有规则来取得资格。

该联调没有调用模型。它与下面的新候选规划评测是两个分别记录的实验，不声称七份上游原件参与了每个新候选任务。

## 2. 固定阶段能力与编译器

受保护接口：`protocols/verify-agent/capabilities/phase-review-plan.v1.json`。

实际实现入口为 `tools/platform-boundary/phase_runtime.py::PhaseExecution.run_case`；观察投影为新增的 `phase_plan.py::project_case`。Runtime 启动核验这两个文件及实验前提、Observer 文件的 SHA-256，任务包中的能力合同必须与安装侧合同一致。

真实输入目前只有两个固定 profile：

| 输入 | 受控事实安排 |
| --- | --- |
| late_usage | 事件发生在原申请前，J1 后才到达与聚合 |
| post_claim_usage | 事件发生在原申请后，J1 后才到达与聚合 |

完整阶段顺序：

`initial → submit → observe.j1 → dispatch → aggregate → receive → reconcile → seal → retry → reevaluate → observe.j2 → observe.old`

可选择的实际观察字段：`new_job_created`、`retry_reused`、`old_context_unchanged`、`initial_eligibility`、`final_eligibility`。

`compilePhasePlan()` 检查能力登记、要求资格、阶段完整顺序、真实输入、不同的主/对照 profile、观察字段与预期值类型、真实 diff 引用及 changed_fields 的字面关联。缺项一次返回具体字段，不替模型填写业务值。

特别保留两个不同概念：

- `expected_value` 是按规则应当满足的断言。
- `expected_baseline` / `expected_candidate` 是可以被实验推翻的行为预测。

因此怀疑候选复用旧 Job 时，可以预测候选返回 false，同时继续断言规则要求 true。不能为了“预测正确”放宽规则。

合法计划依然带有 `REQUIRES_FRESH_B_C_DEPLOYMENTS_AND_EXECUTION_PERMIT`。固定 Runner 会执行两个 profile；B/C 正常路径估算为八次 SUT 模型调用。这不是上界，故障可能产生额外工作；也不是预算预留或本轮实际调用数。

接口现已明确：retry 重用原操作键及原请求，验证原操作重放；reevaluate 使用新操作键、显式父 Job、相同消息/账单和新增事实。两个 profile 都有新事实，没有“事实不变”或“消息变化”的独立 profile。因此不能用普通 retry 冒充新 key 的内容去重实验。

`project_case()` 拒绝未完成观察、缺回执、不同候选或错配 Job。它只投影关系，不签发 PASS。对原 20261126 归档的投影检查验证了接口字段存在；没有把归档转换为新候选证据。

## 3. ReAct 与 Runtime 的交接

调用关系：

```text
ReviewRequest + 固定 B/C + 安装侧能力
  → assemble_review_request(..., phase_planning=True)
  → 独立本地确认文件
  → acceptRun / PostgreSQL
  → Python LangGraph → Runtime.decide
  → UPDATE_DIRECTION / READ
  → PLAN_DRAFT
      → compilePhasePlan 或原 compilePlanDraft
      → NEEDS_REVISION + 精确缺项 + 有限修正
      → BOUND_PLAN
  → 主图 ACCEPT_PLAN / 继续调查 / 限定停止
  → 计划、原提案、回执、费用记录留在原账本
```

主图继续使用未决问题、选中问题、条件推演和假设更新。多个能力的原生 JSON Schema 从安装侧合同共同生成，必须显式选择能力，输入与观察随后按该能力分别约束，不能把两个工具的字段拼成混合工具。Runtime 再独立校验能力与当前依据，未知能力不能回退成纯函数实验。

开发实验暴露过“把准入变化交给纯商业函数、选择无关账单字段”的错误。相应改进是明确工具的观察范围与无法观察的环节、先给能力导航再展开接口、压缩不可派发目录条目，以及关闭已经完整展示的 diff 的重复读取选项。这些是工具边界和上下文改进，不在提示词中加入某个候选的正确答案。

还修正了两项接口问题：原生生成 Schema 的每个能力分支现为完整对象，避免 Provider 忽略父层 required/properties；PLAN_DRAFT 由模型只选择 `draft.requirement_ref`，Runtime 机械复制为外层单项 `requirement_refs`。模型若仍显式提供错误范围，Runtime 不覆盖，继续交给门禁拒绝。原始响应与展开后的完整提案分别保存，不改写原模型记录。

阶段计划参与草案摘要，包含准确 B/C、requirement、diff、主/对照输入、阶段、观察、预测、前提与成本。它跨 Runtime 重启保存。后续新证据或假设变化仍使旧计划失效。原修正池和收口池保持独立计数。

ACCEPT_PLAN 只结束一项限定规划切片。`remaining_requirement_refs` 表示尚未纳入本份计划的其他要求，不表示所选要求已验证。特别是 R6 含重试、新事实重新评估、旧快照不可变等子义务，选择一个观察并不覆盖全部子义务；后续需要更细的义务账本。当前候选覆盖始终为空。UNKNOWN 模型调用不自动重新派发。

## 4. 新版本样本与评价边界

准备器：`tools/verify-agent-phase-eval.py prepare`。

比较基线固定为独立 SUT 的 `76076dd17368a8cf5627e45758db25300b2a2bd2`。每个候选在独立本地 clone 中提交，真实 diff 由 Git 获取，原 SUT 仓库未被改写。本地 remote URL 校验不等于远端签名或已上线版本证明。

新任务由本地操作员签发，只绑定已有 R3/R6 校准规则，不冒充原 Jira 任务的新版本。输入包不含 mutation 分类、见证结果或参考答案。

开发样本移除了显式重新评估对新事实的检查。第一组隔离变化 E 改变事实摘要比较关系，F 等价改写消息摘要比较。核对调用顺序后发现 F 不适合作为正向选测样本：新事实条件掩盖了被改动的消息比较，而同 key retry 提前返回。在检查 F 最终模型结果前，已单独登记资格缺口；原运行、费用与旧评价保留，不把它计入合格保留行为样本。

第二组 H/G 使用固定代码 `e2003bc`：H 改变显式父 Job 条件，G 等价改写事实摘要比较。准备器先做反事实资格检查：把该关系改成不等价版本时，固定 profile 必须能区分；不能仅凭 B/C 相同就宣称实验有效。F 在新资格检查中被拒绝。H/G 的候选、输入和评估器摘要在调用模型前固定。它们仍是同一准入家族的人工小变化，不构成普遍未知问题发现率，不能跨不同内核版本合并计算准确率。

评价器从 PostgreSQL 导出的原账本核对原提案、编译回执与唯一接受动作，再用受保护编译器重绑，防止挑选最好的一次提案或改写模型取值。

独立见证使用已归档的真实上下文作为回放输入，解释候选 `IntegrationStore.admit` 中两个限定赋值表达式。候选表达式经有界 AST 解释，不执行任意 import、属性访问或外部调用。评价分别检查：

1. 主图确实接受了阶段计划；
2. 所选观察能检验本次变化的准入关系；
3. 规则断言保持不变；
4. 样本的修改关系确实可被固定 profile 区分；
5. 单独记录 B/C 预测、对照关系及变化分类与见证是否一致。

新版评价器将“实验价值”与“事前预测准确”分开：已接受、能触及修改关系且保持规则断言的实验，可以用真实执行推翻模型的错误预测。`supported_plan` 不再要求所有预测都正确。该评价器只为 `new_job_created` 提供直接关系见证；其他字段未获得本见证的正向证明，不代表在所有业务中无效。旧版评价结果保留版本身份，不按新版标准事后重算。

新 Job 关系的业务依据为 R6，以及独立 QA 仓库固定版本 `be8b133d665ac1d7be93a8dec2b7eb203657aca6` 的 `oracles/phase_oracle.py` 中 `reevaluation_new_job_and_parent` 检查。候选自身返回什么不是验收标准。

该见证没有运行新 B/C 的数据库、队列、Worker 或客服模型，不能替代真实阶段实验。Runtime 的 semantic_correctness 仍为 NOT_ESTABLISHED；离线评价不会回写为候选覆盖或 Final。

## 5. 验证记录

- `pnpm typecheck` 通过。
- 最终代码 Verify 全套测试在真实专用 PostgreSQL 与回环 HTTP 上 **349/349 通过，无跳过**，含阶段缺项修正、Runtime 重启恢复、重复提交、权限和预算边界。
- Python LangGraph **38/38 通过**。
- 发布装配器与旧版阶段评价器共 **28/28 通过**；最终阶段评价器 **4/4 通过**（新增掩盖关系的资格反例及预测错误不抹除实验价值），装配器未再次修改。
- 阶段观察投影 **2/2 通过**。
- 原生多能力 Schema、缺阶段/错顺序、虚构观察、无区分对照、错误 diff、假确认、变更后的包及冲突要求均有负例。

旧目录工作树审查有一项既有失败：`test_real_catalog_matches_pinned_sources_and_history` 报 SOURCE_CONTENT_DRIFT。涉及 `tools/multi-system/business_source.py`、`release_seed.py`、`test_release_seed.py`；三者均与本轮起始 HEAD 相同，起始 HEAD 已不匹配旧清单。固定历史版本消费的装配测试通过。本轮没有刷新历史清单来掩盖该失败。

真实模型逐轮结果见 `validation-results.json`；原件路径及 SHA-256 见 `evidence-index.json`。公开文件只含脱敏的身份、统计和错误码，原模型文本、原始业务材料、访问码及数据库地址不提交 Git。

### 开发与首组冻结运行

| 运行 | 模型 | 调用数 | 实际结果 |
| --- | --- | ---: | --- |
| 开发 01 | qwen2.5:14b | 3 | 第三次模型调用超时，UNKNOWN 保留，BLOCKED；没有重放同一操作伪造成功 |
| 开发 02 | qwen2.5:7b | 9 | 选纯函数能力，需求范围错配，随后不完整修正，CHECK_REPAIR_LIMIT |
| 开发 03 | qwen2.5:7b | 7 | Provider 对父层字段与 oneOf 的生成不完整，接收端拒绝，探索预算结束 |
| 冻结 E（cf4687e） | qwen2.5:7b | 9 | 选纯函数检查；范围拒绝后读取资料，最终报 CAPABILITY_GAP，未形成已接受阶段计划 |
| 冻结 F（cf4687e） | qwen2.5:7b | 9 | 规则未读和草案范围均被拒绝，最终 CHECK_REPAIR_LIMIT；样本本身也因关系被掩盖而排除 |

上述五次运行均保留原记录。已知输入 token 合计 379,288、输出 token 合计 20,422；另有一次 UNKNOWN 调用的用量未知，不能记成零。本地 Provider 没有账单，费用字段为 null，不等同于资源消耗为零。

两组冻结代码不同，开发记录也经历接口修正，不混合报告准确率。确定性协议测试中的固定模型响应只证明编排协议，不证明实际模型具备业务选测能力。

### 最终代码的隔离复测

模型固定为 qwen2.5:7b、seed 19，每次最多 10 次调用、6 次读取、2 次草案修正，单次模型超时 180 秒；H/G 顺序运行，不并发争抢模型。

| 样本 | 调用 / 读取 | 结果 | 诊断 |
| --- | --- | --- | --- |
| H：父 Job 条件变化 | 9 / 3 | STOPPED / CHECK_REPAIR_LIMIT | 三份草案均选择纯函数能力及 R6；空输入、无区分对照、规则/源码绑定和变化关联被拒绝。外层需求引用错配已消失，未形成已接受阶段计划。 |
| G：事实摘要等价改写 | 7 / 3 | STOPPED / DISCOVERY_BUDGET_EXHAUSTED | 草案把 `rule:R3` 放进 hypothesis_refs，被 HYPOTHESIS_REFERENCE_INVALID 拒绝；同时仍选择纯函数能力及空输入，未进入阶段编译。 |

H 的两次修正没有改变无效实验的关键选择。Runtime 保留每次提案和消耗，按上限停止；没有把重复提交算作实验进展，也没有补上模型未选择的正确工具。H 用时 723.0 秒。这是本地模型规划质量未达标的证据，而不是阶段接口缺失或已发现当前候选业务缺陷的证据。

复核 H 的原始 `request_text` 与模型原文还发现：原生草案属性中 `capability_ref` 在输入、观察和断言之后，模型也按这个顺序生成。生成合法 JSON 与先选适用工具不是同一件事。字段次序可能是失败因素，但尚未进行受控对比，不能归因于它，也不能据此断言模型本身一定无法完成任务。下一轮值得比较“先选能力再按单能力 Schema 填计划”与当前接口，并保持样本、预算和模型条件可比。本轮 H/G 期间未改变字段次序或增加正确答案提示。

G 用时 508.9 秒。它在草案编译之前被提案引用门禁拒绝，因此没有进入草案修正池；这暴露了“引用分类错误反馈”和“编译缺项修正”目前是两个不同路径。后续需明确前置引用错误的有限修正规则，不能靠重新建立无限修正额度解决。

全部七次运行合计 **53 次模型调用**，已知输入 **551,536 tokens**、输出 **28,832 tokens**，另有 **1 次 UNKNOWN 用量不明**。没有接受的阶段计划，没有当前候选覆盖或 Final。最终 H/G 的 Graph 均已退出、各自拥有的 Runtime 进程已停止；原有 Ollama 服务继续由用户管理。没有启动新 B/C 业务环境。

代码记录：`cf4687e` 固定第一组 E/F 的实现；`e2003bc` 固定最终 H/G 的实现、能力语义和新版资格评价。报告提交另行记录，不修改这些冻结代码。人工变化所属家族和既有 profile 已被开发人员了解，本报告不将它们称为双盲评测或计算泛化准确率。

## 6. 阅读顺序与下一步

建议依次阅读：

1. `planning-confirmation.ts`：哪些要求可以进入本地规划。
2. `phase-review-plan.v1.json`：现有实验究竟能做什么。
3. `phase-planning.ts`：提案如何绑定真实阶段与观察。
4. `review-profile.ts`：模型看到的任务、合法动作和提示。
5. `runtime.ts` 中 PLAN_DRAFT / ACCEPT_PLAN：如何记账、修正与接受。
6. `phase_plan.py`：真实观察如何被投影。
7. `verify-agent-phase-eval.py`：如何独立评价计划是否针对变化。

下一步优先处理本次暴露的 Agent 问题：工具适用性选择、引用类型边界、有限修正和调查效率；对“先选能力，再填写单能力计划”做受控对比。已有 H/G 现在属于公开调试样本，下一轮新验收须重新准备合格的隔离变化。

后续执行交接是准确 PhasePlan → 新建隔离 B/C 实验 → 执行准入与预算预留 → 既有阶段 Runner → Observer/QA 回执 → 同一个 Graph 更新方向。前提是模型能稳定形成有价值、可判定的计划；测试通过不代替这个条件。届时才取得本次候选的实际业务结果，并继续验证未知结果对账和精确清理。当前固定两个 profile 也需要逐步扩展为有前提约束的实验组合；不能把选择固定 profile 描述为已经能生成任意企业业务测试。
