# 调用条件与实验相关性：本轮实现记录

本轮将“这个观察能否经过修改逻辑”落实为一项有限的静态检查，并接到真实 ReAct 的能力选择步骤。它只在有来源的调用条件下排除无区分力的观察，不选择正确答案、不授予执行权限、不生成业务 PASS。

真实本地模型验证仍未形成有效计划：6 次调用、4 次读取后，第 6 次调用超时，原 Run 以 `MODEL_EXECUTION_UNCERTAIN` 阻塞。独立评价 `supported_plan=false`；规划质量门禁继续关闭。本轮没有运行新候选业务实验、取得当前候选覆盖或进入 Final。

## 调用链与阅读顺序

1. `tools/registry/release_assembler.py::assemble_review_request()` 从准确 B/C 读取变化文件和已登记调用方。调用方包括实际 `workflow.py` 与 `routes.py`；两侧都必须匹配已审查的源码摘要。
2. `tools/registry/invocation_relevance.py::analyze_expressions()` 只解析 Python AST。对每个实际表达式变化，在受保护配置提供的实参前提下作有限求值；只有所有变化均贡献同一个已知、同类型标量时才标记 `MASKED`。
3. `attach_invocation_relevance()` 将前提、两侧表达式、源码位置与调用方身份附加到既有源码结构材料。该材料经过真实 READ 后，`source-investigation.ts::sourceInvestigation()` 才把结果提供给决策上下文。
4. `invocation-relevance.ts::validateInvocationAnalysis()` 核对策略、调用方、候选、计算产物和安装契约；`invocationRelevance()` 按观察依赖的全部调用阶段求交，得出有限排除项。
5. `review-profile.ts::reviewModelSchema()` 从当前模型选择项中去掉已证明无区分力的观察；`capability-selection.ts::assessCapabilitySelection()` 独立执行同样的接收检查，绕过生成约束仍返回 `SELECTION_CHANGE_MASKED_BY_INVOCATION`。

LangGraph 仍使用同一个 `decide_next_action` 循环。模型负责业务假设、材料探索、选择、实验提案和有限修订；上述组件只提供可审查条件与机械约束。

## 通用能力与业务接入信息

通用部分是 AST 差异、有限部分求值、来源绑定、READ 后投影、生成与接收端一致的排除检查。当前只支持 Python、单文件、同一函数体中的有界表达式变化，不能当成全程序静态分析器。

业务部分外置于 `protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json`：

- `submit` 和 `retry` 若到达 `IntegrationStore.admit`，其 `parent_job` 为默认 `None`。同键重试可能更早返回；此配置不宣称该函数实际被调用。
- `reevaluate` 的实际父 Job 值保留未知，没有把评测输入或答案填入前提。
- 每个观察绑定相关调用阶段的并集。`retry_reused` 也包括初次提交，不能只检查重试瞬间而忽略第一次创建的影响。
- 调用方源码变更、跨文件变化、复杂作用域或未知表达式使分析缺失或降为 `NOT_ESTABLISHED`，不能沿用旧前提。

在公开开发变化中，`parent_job is not None and facts_changed` 被替换为 `False`。已登记普通提交与重试条件使两边都为 `False`，因此它们无法区分这一处变化。重新评估条件保持未知；`new_job_created` 与 `old_context_unchanged` 等未被排除的观察也不因此获得相关性或正确性证明。

本轮只更新能力契约中的分析器/配置摘要及 QA 契约对应的绑定摘要。业务断言、预期值、执行开关和权限保持原值；没有修改独立评价的评分逻辑。

## 复查发现并修复的边界

- Python 的 `0 == False` 不能被用来判断 AST 标量字段相同；现在要求类型和值都相同。
- 不解释未知调用，不执行候选源码；已知短路前缀可以证明被跳过的表达式不会执行。条件不确定时保留未知。
- 不跨重赋值、嵌套函数、异常、循环、导入等复杂绑定推导实参。
- 函数默认值、注解与函数体属于不同求值环境。复查用同名全局变量和单行函数复现了按行号划定范围的错误；最终实现改为 AST 函数体节点身份检查，定义时变化返回 `CHANGE_OUTSIDE_CALLABLE_BODY`。
- 能力摘要变更时 QA 权威检查曾正确拒绝旧绑定。同步准确摘要后恢复；业务断言没有放宽。
- 三个已有集成测试的清理钩子改为服务器启动后立即登记，避免后续 Runtime 构造失败时留下测试进程。

## 实际验证

最终 build / typecheck 和适用回归结果见同目录 `validation.json`。测试包括实际 PostgreSQL、HTTP、Graph 边界，以及短路、类型差异、定义时作用域、来源漂移、未读分析、双端选择排除。确定性测试不计作真实模型选测成绩。

本地真实模型使用已安装 `qwen2.5:14b`、seed 19、最多 10 次模型调用 / 6 次读取 / 2 次修订，单次超时 180 秒。原 Run 为 `b997a075-ed7f-4b82-8788-7904c2d5efa1`。

实际轨迹为 `UPDATE_DIRECTION → READ R6 → READ 变化函数结构 → READ 候选变化函数 → READ 候选文件前段 → UNKNOWN`。没有 `SELECT_CAPABILITY`、被接受计划或能力缺口提案。5 个已知响应共报告输入 42,488 token、输出 2,256 token；第 6 次调用用量未知，不能用已知合计冒充总成本。

模型上下文从 5,379 增至 13,050 输入 token；最后一次请求体进一步增长，未收到可确认响应。它表明当前模型链路还存在调查收敛与上下文成本问题，不能证明新增排除约束已改善真实选测质量。没有重发未知调用、增加原 Run 预算或挑选成功重试。

模型运行使用冻结的边界修正前版本；结束后先按原 manifest 完成独立评价，再实施函数体范围修正。三个受影响的旧源码/契约文件已在私有证据目录保存，并逐字校验为原 manifest 摘要。最终修正版有确定性回归，但本报告不宣称它已经完成真实模型复测。

这是公开开发样本，不是未见任务。原始提案、请求、回执、成本、状态与清理记录保留在忽略的 `artifacts/verify-agent/20261204-invocation-14b-development-run/`。本轮自有 Graph、Runtime、Ollama 均已结束；未终止用户原有模型进程。

## 接下来继续实现

优先缩减重复或无关上下文，同时保留规则原文、变化关系、未决假设和证据身份；用真实请求体测量缩减效果，再冻结新的隔离变化进行质量评价。有效计划形成后，才继续当前 B/C 真实实验及现有结果审查 Worker 的联调。

未修改 `docs/`、README，未纳入用户已有 `output/`、凭据、原始模型正文或业务原件。
