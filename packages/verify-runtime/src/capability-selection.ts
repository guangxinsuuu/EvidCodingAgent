import type { ReviewDecisionProposal } from "@egap/contracts";
import { capabilityContract, phaseContract } from "./capability-authority.js";
import { assessReviewBasis } from "./review-planning.js";
import { sourceInvestigation } from "./source-investigation.js";
import {invocationPolicy} from "./invocation-relevance.js";
import {observationDefinitionView} from "./observation-definitions.js";
import { digest, type Json, type ReleaseBundle, type RunState } from "./types.js";

type SelectionProposal = Extract<ReviewDecisionProposal, { action_kind: "SELECT_CAPABILITY" }>;
export interface CapabilitySelectionIssue { code: string; path: string; message: string }
export interface CapabilitySelectionAssessment {
  status: "BOUND_CAPABILITY" | "NEEDS_REVISION";
  issues: CapabilitySelectionIssue[];
  binding?: {
    capability_ref: string; contract_ref: string; contract_digest: string;
    requirement_ref: string; hypothesis_ref: string; diff_ref: string; observation_field: string;
    baseline_sha: string; candidate_sha: string;
    source_scope: "FROZEN_ENTRYPOINT_MODULE" | "DECLARED_PHASE_RELATION";
  };
  semantic_correctness: "NOT_ESTABLISHED";
  execution_ready: false;
  execution_authorized: false;
  dispatch_qualified: false;
}

const installed = [capabilityContract, phaseContract];
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const objects = (value: unknown): Json[] => Array.isArray(value)
  ? value.filter((item): item is Json => item !== null && typeof item === "object" && !Array.isArray(item)) : [];

/** 只返回本机构建认识、且与任务冻结合同逐字义相同的能力。Bundle 文字不能安装新工具。 */
export function registeredContracts(bundle: ReleaseBundle): Json[] {
  return installed.filter(authority => {
    const declared = bundle.planning_contracts?.filter(c => c.capability_ref === authority.capability_ref);
    return declared?.length === 1 && digest(declared[0]) === digest(authority);
  });
}

/** 原生生成 Schema 与接收门禁共用的确定性范围过滤，不替模型选择有价值的实验。
 * 纯函数仅可选择入口模块的实际 diff；阶段能力尚无通用调用图，所以只核对真实 diff
 * 身份，不以“可选”冒充因果可达。未安装或漂移合同得到空集，不能靠调用此 helper 安装工具。
 */
export function selectableCapabilityDiffs(bundle: ReleaseBundle, contract: Json): string[] {
  if (!registeredContracts(bundle).some(c => digest(c) === digest(contract))) return [];
  const entrypoint = contract.entrypoint as { path: string };
  return [...new Set(bundle.changes.flatMap(change => {
    const materials = bundle.materials.filter(m => m.material_ref === change.diff_material_ref);
    const material = materials.length === 1 ? materials[0] : undefined;
    if (!material || material.kind !== "UNTRUSTED_DIFF" || material.path !== change.path ||
        contract.execution_mode === "PURE_FIXTURE" && change.path !== entrypoint.path) return [];
    return [material.material_ref];
  }))];
}

/**
 * 给生成器提供可直接引用的标识符锚点，避免把 payment["paid_at"] 猜写成不存在的路径。
 * 只使用主图已展示的 diff 前缀及实际 READ 回执，不扫描未读源码、不推荐业务答案。
 * 词法锚点仅证明引用位置；是否到达业务关系仍须独立评价。
 */
export function visibleDiffAnchors(bundle: ReleaseBundle,state: RunState,ref: string): string[] {
  let remaining=12000;
  const snippets:string[]=[];
  for(const change of bundle.changes) {
    const content=bundle.materials.find(m=>m.material_ref===change.diff_material_ref)?.content ?? "";
    const excerpt=content.slice(0,Math.min(4000,remaining));remaining-=excerpt.length;
    if(change.diff_material_ref===ref) snippets.push(content.length>excerpt.length ? excerpt.slice(0,excerpt.lastIndexOf("\n")+1) : excerpt);
  }
  snippets.push(...state.read_receipts.filter(r=>r.material_ref===ref && r.status==="COMPLETED" && typeof r.content==="string").map(r=>String(r.content)));
  const lines=snippets.flatMap(text=>text.split("\n")).filter(line=>/^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line)).map(line=>line.slice(1).trim());
  const symbols=lines.flatMap(line=>line.match(/[A-Za-z_][A-Za-z_0-9]{0,127}/g) ?? []);
  // 本机 Provider 的 grammar 转换对含引号/括号的整行 enum 可返回采样器错误；
  // 只枚举安全标识符。完整增删行仍在 diff 正文，不删除审查依据或放宽接收门禁。
  return [...new Set(symbols)].slice(0,128);
}

/**
 * reviewContext → 本导航 → SELECT_CAPABILITY。先给工具观察边界，选择成功后再展开完整输入 Schema。
 * 导航来自安装侧合同，不带 fixture 正解、候选评价或执行授权；目录中存在工具不等于适合当前变化。
 */
export function capabilitySelectionCatalog(bundle: ReleaseBundle): Json[] {
  return registeredContracts(bundle).map(contract => ({
    capability_ref: contract.capability_ref, contract_ref: contract.id, contract_digest: digest(contract),
    execution_mode: contract.execution_mode, supported_requirements: strings(contract.supported_requirements),
    observations: objects(contract.outputs).map(({ field, type, requirement_refs, obligation_ref, observation_meaning }) =>
      ({ field, type, ...(requirement_refs ? {requirement_refs,obligation_ref,observation_meaning} : {}) })),
    entrypoint: contract.entrypoint,
    observation_scope: contract.execution_mode === "PURE_FIXTURE"
      ? "Calls the frozen commercial_decision module with a supplied context; cannot observe upstream caller, Job admission or queue transitions."
      : "Observes registered before/after Job, retry and context relationships through the fixed phase runner; not an arbitrary scenario runner.",
    source_scope: contract.execution_mode === "PURE_FIXTURE" ? "FROZEN_ENTRYPOINT_MODULE" : "DECLARED_PHASE_RELATION",
    preconditions: contract.preconditions ?? contract.stage_prerequisites,
    ...(contract.operation_semantics ? { operation_semantics: contract.operation_semantics } : {}),
    // 选择前就能看到受信工具实际比较的原始量；字段名/业务简称不能替代测量定义。
    // 这是安装侧工具说明，不是候选 READ，也不替模型选观察或产生覆盖。
    ...(contract.projection ? {observation_definition:observationDefinitionView(contract)} : {}),
    ...(contract.capability_ref===invocationPolicy.capability_ref ? {invocation_profiles:{target:invocationPolicy.target,
      profiles:invocationPolicy.profiles,observation_profiles:invocationPolicy.observation_profiles,
      meaning:"Registered call assumptions, not expected outcomes. Exact caller source is required; inspect source_investigation before selecting."}} : {}),
    ...(contract.limitations ? { limitations: contract.limitations } : {}),
    execution_authorized: false,
  }));
}

/**
 * Runtime.submit → 能力选择准入 → 保存选择身份 → 后续 PLAN_DRAFT。
 * grounded / observed 由调用方从可信 READ 回执与可见 diff 计算，避免反向依赖 context/profile。
 * 本函数只核对已存在假设、规则、差异和真实接口的机械关联，不执行候选、不证明业务因果。
 * source_scope 的纯函数限制来自受保护的入口合同；阶段能力的因果可达性仍需独立实验评价。
 */
export function assessCapabilitySelection(bundle: ReleaseBundle, state: RunState, proposal: SelectionProposal,
  grounded: readonly string[], observed: ReadonlySet<string>): CapabilitySelectionAssessment {
  const selection = proposal.payload.selection;
  const issues: CapabilitySelectionIssue[] = [];
  const add = (code: string, field: string, message: string): void => {
    issues.push({ code, path: "/payload/selection/" + field, message });
  };
  const finish = (binding?: CapabilitySelectionAssessment["binding"]): CapabilitySelectionAssessment => ({
    status: issues.length ? "NEEDS_REVISION" : "BOUND_CAPABILITY", issues,
    ...(issues.length || !binding ? {} : { binding }), semantic_correctness: "NOT_ESTABLISHED",
    execution_ready: false, execution_authorized: false, dispatch_qualified: false,
  });

  const contract = registeredContracts(bundle).find(c => c.capability_ref === selection.capability_ref);
  if (!contract) add("SELECTION_CAPABILITY_NOT_REGISTERED", "capability_ref", "选择必须绑定本任务中的同一安装侧能力合同；未知或漂移合同不能成为可执行能力。");

  if (proposal.requirement_refs.length !== 1 || proposal.requirement_refs[0] !== selection.requirement_ref)
    add("SELECTION_REQUIREMENT_SCOPE_MISMATCH", "requirement_ref", "外层要求范围必须恰好是本次选择的单项要求。");
  if (!assessReviewBasis(bundle, state.planning_confirmation).eligible_requirement_refs.includes(selection.requirement_ref))
    add("SELECTION_REQUIREMENT_NOT_ELIGIBLE", "requirement_ref", "要求须绑定已确认且没有未解决冲突的规则；能力选择不授予确认权。");
  if (!grounded.includes(selection.requirement_ref))
    add("SELECTION_APPLICABLE_RULE_READ_REQUIRED", "requirement_ref", "先通过 READ 读完适用规则正文，再选择用于验证该规则的能力。");
  if (contract && !strings(contract.supported_requirements).includes(selection.requirement_ref))
    add("SELECTION_REQUIREMENT_NOT_SUPPORTED", "requirement_ref", "所选要求不在该能力已登记的支持范围内。");

  if (proposal.hypothesis_refs.length !== 1 || proposal.hypothesis_refs[0] !== selection.hypothesis_ref)
    add("SELECTION_HYPOTHESIS_SCOPE_MISMATCH", "hypothesis_ref", "本次选择必须指向一项已经登记的未决假设，规则引用不能代替假设引用。");
  const hypothesis = state.hypotheses.find(h => h.id === selection.hypothesis_ref);
  if (!hypothesis || hypothesis.status !== "OPEN")
    add("SELECTION_OPEN_HYPOTHESIS_REQUIRED", "hypothesis_ref", "只能为既有 OPEN 假设选择实验能力；先用 UPDATE_DIRECTION 登记或重新打开假设。");
  if (proposal.hypothesis_updates.length)
    add("SELECTION_HYPOTHESIS_UPDATE_NOT_ALLOWED", "hypothesis_ref", "选择能力时不能同时改写假设；否则选择依据无法与既有状态准确绑定。");

  const change = bundle.changes.find(c => c.diff_material_ref === selection.diff_ref);
  const material = bundle.materials.find(m => m.material_ref === selection.diff_ref);
  if (!change || !material || material.kind !== "UNTRUSTED_DIFF" || material.path !== change.path || !observed.has(selection.diff_ref) ||
      !proposal.evidence_refs.includes(selection.diff_ref))
    add("SELECTION_DIFF_NOT_OBSERVED", "diff_ref", "选择必须引用本任务已观察的实际代码差异，不能借未读源码或任意文本冒充变化。");
  const investigation = sourceInvestigation(bundle, state, selection.diff_ref);
  if (investigation.status === "READ_REQUIRED")
    add("SELECTION_SOURCE_STRUCTURE_READ_REQUIRED", "diff_ref", "先 READ source_investigation 指定的变化函数结构视图，核对条件与提前返回；读到结构仍不证明所选观察能到达变化。");
  const relevance=investigation.invocation_relevance as Json|undefined;
  if(relevance?.capability_ref===selection.capability_ref&&strings(relevance.excluded_observations).includes(selection.observation_field))
    add("SELECTION_CHANGE_MASKED_BY_INVOCATION", "observation_field", "已读源码分析表明：产生这个观察的所有已登记调用前提都使实际修改的表达式贡献相同标量。该观察不能区分这处变化；检查 invocation_relevance 的实参前提和原表达式，重新选择或登记能力缺口。其他字段并不因此自动合格。");
  // 字面符号命中只是来源关联。即使命中也不能推断该字段必然支配所选观察结果。
  const changedText = (material?.content ?? "").split("\n").filter(line => /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line)).join("\n");
  if (!selection.changed_fields.length || selection.changed_fields.some(field => !field.trim() || !changedText.includes(field)))
    add("SELECTION_CHANGED_FIELD_NOT_IN_DIFF", "changed_fields", "列出实际增删行中的符号或文本；不接受文件行号或与差异无关的字段。");
  if (hypothesis && !hypothesis.evidence_refs.includes(selection.diff_ref))
    add("SELECTION_HYPOTHESIS_NOT_CHANGE_GROUNDED", "hypothesis_ref", "所选假设须已引用这一处实际变化，不能把不相关假设套入实验。");

  if (contract && !objects(contract.outputs).some(output => output.field === selection.observation_field))
    add("SELECTION_OBSERVATION_NOT_SUPPORTED", "observation_field", "选择能力实际返回的观察字段；工具名称正确不代表能够观察任意业务结果。");
  const output = contract && objects(contract.outputs).find(o=>o.field === selection.observation_field);
  // v2 阶段合同按观察字段限制要求范围。创建 Job 只能检查重新评估关系，
  // 不能借其布尔结果宣称已核实用量；纯函数旧合同没有此细分，不推造映射。
  if (output?.requirement_refs && !strings(output.requirement_refs).includes(selection.requirement_ref))
    add("SELECTION_OBSERVATION_REQUIREMENT_MISMATCH", "observation_field", "该观察不支持所选规则；按目录中的 requirement_refs 与 obligation_ref 重新关联。");
  for (const field of ["reachability_reason", "discrimination_reason"] as const)
    if (selection[field].trim().length < 12)
      add("SELECTION_RELATION_EXPLANATION_REQUIRED", field, "简述修改如何到达该工具，以及什么不同观察能区分假设；文字本身不是验证证据。");

  if (contract?.execution_mode === "PURE_FIXTURE") {
    // 这个入口只加载被固定的商业模块并接收现成 context。调用者/准入路径的变化
    // 不会因改写 fixture 标量而被它执行。这里核对准确合同路径，不推断通用调用图。
    if (!selectableCapabilityDiffs(bundle, contract).includes(selection.diff_ref))
      add("SELECTION_CHANGE_OUTSIDE_CAPABILITY_SOURCE", "capability_ref", "该纯函数工具只执行合同绑定的入口模块，不能检验这个入口之外的调用者、Job 准入或上下文刷新变化。");
  }
  if (!contract) return finish();
  return finish({ capability_ref: selection.capability_ref, contract_ref: String(contract.id), contract_digest: digest(contract),
    requirement_ref: selection.requirement_ref, hypothesis_ref: selection.hypothesis_ref, diff_ref: selection.diff_ref,
    observation_field: selection.observation_field, baseline_sha: bundle.baseline_sha, candidate_sha: bundle.candidate_sha,
    source_scope: contract.execution_mode === "PURE_FIXTURE" ? "FROZEN_ENTRYPOINT_MODULE" : "DECLARED_PHASE_RELATION" });
}
