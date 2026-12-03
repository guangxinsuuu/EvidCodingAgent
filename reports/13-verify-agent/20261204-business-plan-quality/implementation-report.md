# Verify Agent 业务计划质量与规则断言门禁实施报告

日期：2026-12-04，Australia/Sydney。

本轮落实了原生结构化输出、有限修正、能力与规则的关联校验，以及三个带版本的 R6 断言。相关自动化验证通过，但真实模型的规划质量门槛仍未达到。不能据此声称 Agent 已稳定完成变更选测，也没有新增当前候选业务覆盖、Final 资格、Codex 修复或发布结果。

## 1. 本轮实际交付

| 交付 | 实现事实 | 作用与边界 |
| --- | --- | --- |
| 可执行的原生 Schema | 只呈现当前允许的动作、真实观察字段与 `EQUALS`；不再让模型填写固定空的 `hypothesis_updates` | 降低机械输出错误；不替模型选择实验和预测结果 |
| 有限修正 | Schema、能力选择和计划错误共享有限修正池；返回缺字段、类型、路径等具体反馈 | 原提案、错误和成本保留；重启、重选或中间成功不会退还修正额度 |
| 能力契约 v2 | 将观察字段逐项绑定 R6/R3、义务范围及运算符；装配器显式读取 v2 | 保留 v1，旧包不能静默取得新版本资格；R3 单项观察不代表完整 R3 验证 |
| 受保护的 R6 断言 | 原文摘要、能力契约摘要、适用实验与断言值共同绑定 | 模型不能把验收标准改成自己预测的失败结果；本地校准规则不等于企业正式批准 |
| 独立计划评价 | 新增四个变更样本；分别判断观察是否相关、实验能否区分变化、断言是否保留、预测是否正确、是否有真实能力缺口 | 评价计划价值，不将结构完整或归档数据当成当前候选通过 |
| 冻结后的真实模型验证 | 3 次开发运行、4 次隔离样本运行，共 47 次调用 | 首轮未通过，按预先冻结的规则停止第二轮；未运行项不计通过 |

没有修改 `docs/**`、README 或用户已有的 `output/`。本报告登记实施事实与失败结果，不替换冻结设计文档。

## 2. 为什么增加受保护断言

开发运行 `4973221e-b39f-4282-8ca5-89cfb46cb38b` 曾获得 `PLANNED`。它选择了相关的 R6 / `new_job_created`，却把验收断言写成 `expected_value=false`。

该阶段的规则要求是：新增业务事实通过显式重新评估产生新 Job，并保留旧快照。模型怀疑代码有 Bug 时，可以预测 `expected_candidate=false`；但验收断言仍必须是 `expected_value=true`。否则“候选没有创建新 Job”反而会满足被降低的测试标准。

独立评价没有把这份形式上接受的计划算作成功。新实现将这两个概念分开：

- **规则断言**：来自已登记、版本和来源均匹配的规则，由可信组件绑定。
- **B/C 预测**：仍由模型提出，允许不确定或预测错误，之后应交给真实实验检验。

新增策略只覆盖完整阶段中的三个 R6 不变量：

| 义务 | 观察字段 | 规则断言 |
| --- | --- | --- |
| 新事实产生新评估 | `new_job_created` | `true` |
| 同操作重试复用 Job | `retry_reused` | `true` |
| 旧快照不可覆盖 | `old_context_unchanged` | `true` |

策略仅适用于登记的 `late_usage`、`post_claim_usage` 完整阶段。它没有给复合的 R3 退款资格推导一个通用固定答案，也没有提供候选实际执行结果。

将原错误提案送入新编译器回放，得到 `NEEDS_REVISION / PHASE_RULE_ASSERTION_MISMATCH`。这是原提案的确定性检查回放，未修改原运行账本，未重调模型，未执行业务。

## 3. 代码入口与调用关系

主要调用链为：

```text
LangGraph.decide_next_action
  → Runtime.decide
  → reviewContext / reviewModelSchema
  → 模型返回结构化动作
  → expandReviewModelBody / parseReviewDecisionProposal
  → Runtime.submit
      → assessCapabilitySelection
      → compilePhasePlan → bindPhaseAssertion
  → PostgreSQL 保存提案、回执、预算与状态
  → 主图决定下一步
```

| 文件 / 函数 | 本轮变化 | 阅读要点 |
| --- | --- | --- |
| [review-profile.ts](../../../packages/verify-runtime/src/review-profile.ts) / `reviewContext`、`reviewModelSchema`、`expandReviewModelBody` | 输出当前合法字段、绑定的规则断言和精确观察范围；只补缺省的固定空字段 | 显式错误值仍被拒绝，不借补全悄悄修正业务提案 |
| [review-decision.ts](../../../packages/contracts/src/review-decision.ts) / `parseReviewDecisionProposal` | Ajv 错误转成安全、可修正的字段路径、`missing_field`、`expected_type` | 不回灌任意原始值或无限错误列表 |
| [runtime.ts](../../../packages/verify-runtime/src/runtime.ts) / `decide`、`submit` | 合法 SELECT/PLAN 的结构错误进入共享有限修正池；登记原调用和成本；启动时验证策略身份 | 身份越权、非法 JSON、非当前动作和 UNKNOWN 不借此获得新的执行机会 |
| [capability-selection.ts](../../../packages/verify-runtime/src/capability-selection.ts) / `assessCapabilitySelection` | 检查观察字段与所选要求的真实映射 | “字段存在”还不够，必须能回答所绑定的要求 |
| [phase-planning.ts](../../../packages/verify-runtime/src/phase-planning.ts) / `compilePhasePlan` | 再次检查要求映射、规则来源与断言值 | DIRECT/HTTP 提交也不能绕过原生 Schema 的业务限制 |
| [phase-assertions.ts](../../../packages/verify-runtime/src/phase-assertions.ts) / `validatePhaseAssertionPolicy`、`bindPhaseAssertion` | 验证策略和能力版本，核对 R6 来源摘要与实际内容，返回绑定状态 | 仅凭相同的 `R6` 名称不够；换原文必须重新登记可信绑定 |
| [phase-r6.v1.json](../../../protocols/verify-agent/assertions/phase-r6.v1.json) | 三个受保护义务及适用范围 | 权威级别为 `LOCAL_CALIBRATION`，不声称企业认证 |
| [phase-review-plan.v2.json](../../../protocols/verify-agent/capabilities/phase-review-plan.v2.json) | 输入、观察、要求、运算符与阶段的明确关联 | 历史 v1 保留，版本升级显式进行 |
| [release_assembler.py](../../../tools/registry/release_assembler.py) | 读取并核对 v2 契约身份 | 不把文件名升级与内部 ID 校验拆开 |
| [verify-agent-phase-eval.py](../../../tools/verify-agent-phase-eval.py) | `quality_gate` 样本与独立评价 | 被接受、实验有价值、预测正确分别统计 |

策略和实现摘要进入 Runtime 身份。规则来源不匹配返回 `PHASE_ASSERTION_SOURCE_MISMATCH`；试图降低断言返回 `PHASE_RULE_ASSERTION_MISMATCH`。编译产物仍只有 `SCOPED_OBSERVATION_ONLY` 范围，不授予执行或 PASS。

## 4. 自动化验证

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| TypeScript 类型检查与构建 | 通过 | 最终反馈措辞修改后再次通过 |
| Verify 合同与 Runtime | 396 通过，0 失败，0 跳过 | 包含真实本地 PostgreSQL 集成测试 |
| Python Graph 与协议 | 40 通过 | 本轮前段验证；此后未修改 Python Graph |
| 独立阶段评价器 | 9 通过 | 包含错误断言、不相关观察、未接受草案及能力缺口检查 |
| Release Assembler 定向测试 | 25 通过 | 验证 v2 装配及来源绑定 |
| 最后反馈措辞回归 | 18 通过，0 失败，0 跳过 | Review 循环与阶段计划；与前述 396 项有重叠 |

这些是本轮涉及范围的检查，不能累加成互不重复的测试总数，也不代表整个仓库所有测试或当前候选业务实验通过。日志指纹、命令与检查阶段见 [validation-results.json](validation-results.json)。

另有一次准备失败：装配器文件名切换到 v2 后仍核对 v1 ID，触发 `PHASE_CONTRACT_INVALID`。已修正并通过定向测试。该准备没有创建运行或调用模型，未计入模型结果。

## 5. 真实模型结果

所有运行通过已有真实模型—Runtime—Graph 循环进行；原始提案和逐调用成本保存于忽略提交的本地 evidence 中。以下不将停止、超时或未接受的草案算成成功。

### 开发运行

| 运行 | 模型 / 调用 | 实际结果 | 判断 |
| --- | --- | --- | --- |
| `dev-schema-7b` | Qwen2.5 7B / 7 | 反复使用不支持的 `UNCHANGED`，耗尽修正额度 | 未完成计划；随后补齐真实 `EQUALS` 约束 |
| `dev-operator-7b` | Qwen2.5 7B / 8 | 获得 `PLANNED`，但把 `new_job_created` 断言改成 false | 独立评价不支持，不能算业务规划成功；随后增加受保护 R6 断言 |
| `dev-operator-14b` | Qwen2.5 14B / 5 | 4 次完成，第 5 次超时为 UNKNOWN；运行 BLOCKED | 无接受计划；无法据此判断 14B 的语义能力，没有自动重发原调用 |

这些都是已公开开发样本，不是未见评测。14B 运行沿用与第二次 7B 开发运行相同的候选和预算，但未完成，不构成优劣结论。

### 冻结的四个隔离样本

在提交 `372f24a228a54d9b516bf370d548381c5e3e830f` 上冻结 34 个实现/配置文件、样本、评价器和验收规则。首尾核对一致；模型任务不包含私有评分标准、资格见证或归档执行结果。

四份样本都来自当前真实 `IntegrationStore` 准入表达式的人工新变更；比较基线为 `76076dd17368a8cf5627e45758db25300b2a2bd2`。它们属于已知业务家族的新变体，不是生产自然分布，也不足以测普遍准确率。

| 样本 | 变化与应测关系 | 调用 | 结果 |
| --- | --- | --- | --- |
| L | 顶层 OR 改成 AND，新事实应触发新评估的关系被破坏 | 7 | 三次“保留关系”与 B/C 预测冲突；修正额度耗尽 |
| M | 德摩根等价改写，业务关系应保留 | 7 | 四次提交可绑定草案，没有进入接受；无进展限制停止 |
| N | 将旧事实摘要与自身比较，丢失事实变化判断 | 6 | 已产生一份可绑定草案，随后重复选择能力，没有接受；无进展限制停止 |
| O | 父 Job 与事实变化条件由 AND 改 OR；现有两个固定阶段无法区分该变化 | 7 | 一次引用非 diff 字段、两次关系冲突；未提出 `NOVEL_CHECK` 能力缺口 |

O 缺少的实验是：**新操作键、相同消息、业务事实未变化、有显式父 Job**。现有“相同操作键重试”不能替代它。这个说明来自独立资格核对，未作为答案注入模型；本轮没有出现可供语义接受的缺口提案。

首轮共 27 次调用：没有被接受且经独立评价支持的计划，没有合格的能力缺口报告。三份正向样本与一份缺口样本均未满足各自门槛。

预先冻结的策略要求：三个正向样本各完成两次独立运行，缺口样本完成两次并核对语义；首轮任一失败则不运行第二个 seed。本轮据此停止，四个第二轮位置均为 `NOT_RUN_BY_FROZEN_FAIL_FAST_POLICY`。L/M/N/O 现在已经暴露，后续不能再称为未见样本。

### 评价能力的边界

独立检查使用真实代码准入表达式的受限 AST 解释，加上历史合成业务实验保存的上下文与稳定事实摘要，核对相关实验能否区分变化。这不是重新启动 B/C 的数据库、队列、Worker 与模型业务，也不是完整独立业务 Oracle。

受保护断言值由规则绑定提供，不能把 `expected_value=true` 的正确性归功于模型自主推理。实验相关性、对照价值、预测、能力缺口识别与最终接受分别评价；预测错误本身也不自动抹去一个实验的证伪价值。

总计 7 次运行、47 次模型调用；已计量输入 445,946 tokens，输出 24,643 tokens，另有 1 次 UNKNOWN 用量不可确认。不可将它的成本记为零。本地模型没有供应商账单，本机计算资源尚未折算费用。

## 6. 冻结版本与最后交付的区别

代码实施提交：

- `ff3ba1d`：原生 Schema、共享有限修正、能力/规则映射和新样本评价。
- `372f24a`：受保护 R6 断言、来源校验与相关测试；最终四样本模型证据绑定此提交。

全部模型运行结束后，只修正了一条冲突的修正提示及一处解释性注释：明确断言必须遵循已登记规则，模型仍负责输入、对照和 B/C 预测。该措辞修改完成类型检查、构建及 18 项定向回归，**没有再运行模型**。不能把冻结版本的模型结果声称为最后措辞版本的复验结果。

开发第一轮按其原 manifest/build 指纹识别；开发后两轮对应断言门禁之前的实现。报告没有用后来代码重写这些运行的历史结论。

## 7. 现在真正的下一项工作

当前阻塞点已经落到主图决策收敛：合法选择之后怎样进入草案，已有有效草案后怎样接受、明确修订或提出具体补证，以及如何纠正“保留关系”与 B/C 预测之间的冲突。

下一轮优先围绕这些已观察到的失败实现更明确的阶段动作约束和针对性反馈，同时保留有依据的重新调查分支。不能自动替模型接受草案来隐藏未完成，也不能为了通过评价放宽规则断言、扩大覆盖范围或删除失败记录。完成后要冻结新的样本与策略再验证；达到规划门槛后，再接通当前候选的真实业务执行。

本轮已经验证无进展限制和有限修正会终止循环；问题是模型仍进入了这些循环，并非“系统没有无进展控制”。Graph 中的职责节点也没有因此升级为彼此独立运行的多个模型 Agent。

## 8. 可复核材料

- [model-results.json](model-results.json)：7 次运行的 ID、模型/构建摘要、动作、限制、调用状态、用量、评价和清理结果。
- [gate-decision.json](gate-decision.json)：冻结门槛、首轮结果、第二轮未执行原因和当前执行资格。
- [freeze-audit.json](freeze-audit.json)：冻结提交、34 文件一致性与四份候选身份。
- [evidence-index.json](evidence-index.json)：本地原始账本、投影、摘要和独立评价文件的 SHA-256；不包含原件内容。
- [validation-results.json](validation-results.json)：适用测试、命令、阶段和日志指纹。

本轮拥有的 Graph/Runtime 进程均已退出或精确停止；借用的本地 PostgreSQL 与 Ollama 保留。14B 的 UNKNOWN 模型请求仍记为 UNKNOWN，没有伪造对账完成。所有当前候选覆盖保持为空，Final 资格为 false。
