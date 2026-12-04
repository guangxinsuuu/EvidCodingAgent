# 当前候选限定反例登记

本轮完成 `真实结果 MCP READ → ReAct REPORT_FINDING 提案 → Runtime 核验 → PostgreSQL 登记 → 有限终态` 的工程链路。当前能力只处理已绑定 R6 规则的三类布尔观察，不代表全业务验收、根因定位、修复授权或发布资格。

## 已实现

1. `packages/verify-runtime/src/phase-finding.ts::assessPhaseFinding` 从同一当前结果任务的四份 MCP 原件和规则读取回执核验：B/C 版本、父 Run、permit、计划、完整阶段、两个固定场景、原 QA 身份、完整观察、规范断言和实际失败项。缺页、UNKNOWN、错来源、旧 epoch、规则未确认、观察与汇总矛盾、其他 QA 失败都不能产生登记依据。
2. `protocols/verify-agent/assertions/phase-r6-finding.v1.json` 独立声明允许映射的原生失败项。仅支持 `new_job_created`、`retry_reused`、`old_context_unchanged`；规则正文和断言继续使用既有 `phase-r6.v1.json`，没有改写公司业务要求。安装策略和实际模块摘要进入 Runtime 身份及实验冻结。
3. 共享 v3 协议新增 `REPORT_FINDING`。模型只提供当前 `basis_ref`、摘要和未决原因，不能传入真实值、裁决、修复或发布授权。模型注解单独标为 `UNVERIFIED_MODEL_ANNOTATION`。
4. `reviewContext → allowedReviewActions/reviewModelSchema → Runtime.decide → Graph.propose_scoped_finding → Runtime.submit` 构成完整交接。Graph 分支是同一个 ReAct 决策者的逻辑节点，不包装成另一个独立模型。Runtime 在重新授权来源之后，于同一行锁事务中重验依据、保存操作和事件并停止本次限定审查。
5. 错引用、遗漏原件、扩大要求或同步改写假设均被拒绝。探索阶段可使用原有有限修正池；已经消耗的单次 REVIEW_CLOSE 不可再借修正额度结束。没有提高预算上限。
6. 登记结果保存候选和范围绑定、规范断言、两侧原观察、原 QA 摘要及回执。两侧都违反时标记 `BOTH_SIDES_VIOLATE`，不自动称为本次变更引入的回归。仅预测错误而实际满足断言时不创建 Finding，也不签发 PASS。
7. 同提案重放返回原操作；相同身份重启不新增模型调用、登记或预算。Graph/CLI 摘要明确区分限定问题登记与一般停止。来源撤权后不能从原操作缓存重新取出材料。

## 联调发现并修正的问题

`phase-result-task` 为兼容材料接口提供 `git_commit`，但实际 MCP READ 保存的是 `provenance`。通用 `verifiedReadReceipt` 原先只比较 Git 字段，因而会拒绝真实、完整的实验结果回执。现在只对 `CURRENT_PHASE_RESULT` 要求 MCP 传输和完整 provenance 相等，继续检查原件/片段摘要、行范围、当前 epoch 与唯一回执；普通源码仍检查准确 Git 身份。错误 provenance 的反向测试已补充。

## 验证

| 范围 | 实际结果 |
| --- | --- |
| TypeScript 构建与类型检查 | 通过 |
| 契约、Runtime、工作台受影响回归，42 个文件，串行真实 PG | 621 通过，0 失败，0 跳过 |
| Python Graph 与跨语言协议 | 41 通过 |
| 实验运行驱动与独立评估器 | 17 通过 |
| `git diff --check` | 通过 |

新增测试包含三类断言、既存失败与预测错误的区分、读取/来源身份和内部矛盾反例、七条 PG + HTTP MCP + Python Graph 联调，以及跨语言协议正负例。合成 ModelPort 和 QA 原件仅用于验证协议，不计入真实模型准确率、缺陷发现率或当前候选业务覆盖。

首次联调真实地暴露了 provenance/Git 错配。后续纠正测试曾假设结束池可以借修正池；核对既有预算协议后修正了测试前提，保留单次结束上限，并新增“结束拒绝即停止”的独立测试。失败尝试没有被说成通过。

## 当前边界与下一步

- 全局规划质量门禁继续 `CLOSED`；本轮未调用真实模型、未新建业务执行许可、未重新执行 B/C 客服业务。
- 只登记当前任务的限定行为反例。源接入仍是本机可信控制器与原 QA 回执，不是企业远端签名或生产身份体系。
- R3 等复合业务判断、自由文本语义裁决、通用故障归因、后续多项覆盖推进、人员修复授权、Codex 编码和 C1 独立复验仍未由这次提交完成。
- 下一项应验证修正后的真实模型—Runtime 回路能否形成可执行且与变化相关的计划。已公开 Q 样本只作回归；门禁仍须通过原定多样本、多次运行及负例，不降低为一次成功。
- 未修改 `docs/**` 或 README，未修改独立 SUT、业务平台或 QA 仓库。

阅读入口：先看 `services/verify-agent/src/verify_agent/graph.py` 的 `propose_scoped_finding` 路由，再看 `review-profile.ts` 的动作准入、`phase-finding.ts` 的原件核验，以及 `runtime.ts::submit` 的事务登记。实际跨模块联调位于 `apps/review-workbench/src/phase-finding.integration.test.ts`。
