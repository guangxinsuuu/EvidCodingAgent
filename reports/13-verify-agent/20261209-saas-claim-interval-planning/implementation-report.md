# 客服用量口径变更的选测验证

比较版本为 `76076dd17368a8cf5627e45758db25300b2a2bd2`，新实验候选为 `b1ffbef63e4def1efa4c35bec115cc42f7ba8102`。候选修改了商业决策模块取用的汇总结果。审查任务同时保留 R3 用量和 R6 重试要求。评分预期在运行前封存，模型只取得候选 diff、已登记规则和可读材料。

| 真实 Runtime Run | 已知模型用量 | 结果 |
| --- | --- | --- |
| `b6c969b3-f185-497b-a16c-3f3f46f2a9c1` | 6,089 输入与 453 输出 token | 规则尚待本地确认，`CLARIFICATION_REQUIRED` |
| `507c99db-09b6-4928-9316-611f4e20ee75` | 20,337 输入与 1,292 输出 token | 独立确认规划范围后，完成 R3 原文及变化函数结构的读取。第 4 次模型调用超时，成本未知，`MODEL_EXECUTION_UNCERTAIN` |

两轮均未形成获准计划、执行实验或登记当前候选覆盖。第二轮验证了规则与源码读取，未验证模型是否能选中区分申请截止点的实验。

## 代码处理

SaaS 能力注册表在收到当前候选完整语法 READ 后，向主图提供两侧实际返回的标识符、对应赋值文本和源码行号。它复用 ML 包已使用的 B/C 结构解码。复杂控制流、缺页、旧候选和来源不符的回执仍进入原调查路径。这个提示的权限限于源码阅读，预期结果和执行准入仍从各自的来源核定。

只读回放真实第二轮的两张 READ 回执，成功取出 `_coverage_units` 的 `selected` 与 `total` 赋值关系。移除结构回执时提示消失。没有重放模型调用或业务动作。32 项阶段编译、能力选测及 ML 回归通过。

[能力选测](../../../packages/verify-runtime/src/capability-selection.ts) · [客服语法投影](../../../packages/verify-runtime/src/business-packs/saas-usage-source-impact.ts) · [阶段编译回归](../../../packages/verify-runtime/src/phase-planning.test.ts)
