import type { ReviewDecisionProposal } from "@egap/contracts";
import { planningForBundle } from "./capability-authority.js";
import type { CheckQualityIssue } from "./check-quality.js";
import type { DraftProposal } from "./planning-capability-registry.js";
import { assessReviewBasis } from "./review-planning.js";
import { focusedRequirement, sourceInvestigation } from "./source-investigation.js";
import { primaryAdmissionEffect } from "./business-packs/saas-support-admission-effect.js";
import { bindCommercialContrastAssertion } from "./business-packs/saas-commercial-assertions.js";
import { verifiedReadReceipt } from "./working-evidence.js";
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
    observation_timing?: {capture_stage:string;after_stage_ref:string};
  };
  semantic_correctness: "NOT_ESTABLISHED";
  execution_ready: false;
  execution_authorized: false;
  dispatch_qualified: false;
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const objects = (value: unknown): Json[] => Array.isArray(value)
  ? value.filter((item): item is Json => item !== null && typeof item === "object" && !Array.isArray(item)) : [];

/** 只返回本机构建认识、且与任务冻结合同逐字义相同的能力。Bundle 文字不能安装新工具。 */
export function registeredContracts(bundle: ReleaseBundle): Json[] {
  return planningForBundle(bundle).forTask(bundle).map(entry => entry.contract);
}

/** 原生生成 Schema 与接收门禁共用的确定性范围过滤，不替模型选择有价值的实验。
 * 纯函数仅可选择入口模块的实际 diff；阶段能力尚无通用调用图，所以只核对真实 diff
 * 身份，不以“可选”冒充因果可达。未安装或漂移合同得到空集，不能靠调用此 helper 安装工具。
 */
export function selectableCapabilityDiffs(bundle: ReleaseBundle, contract: Json): string[] {
  const registry = planningForBundle(bundle);
  const entry = registry.match(contract,bundle.catalog_commit);
  if (!entry || !registry.forTask(bundle).includes(entry)) return [];
  const entrypoint = contract.entrypoint as { path: string };
  const paths = strings(entry.contract.change_paths);
  return [...new Set(bundle.changes.flatMap(change => {
    const materials = bundle.materials.filter(m => m.material_ref === change.diff_material_ref);
    const material = materials.length === 1 ? materials[0] : undefined;
    if (!material || material.kind !== "UNTRUSTED_DIFF" || material.path !== change.path ||
        entry.sourceScope === "FROZEN_ENTRYPOINT_MODULE" && change.path !== entrypoint.path ||
        paths.length && !paths.includes(String(change.path))) return [];
    return [material.material_ref];
  }))];
}

/** 主图选取首个未决问题时的业务导航。只投影登记职责和材料引用，READ 仍核对规则原文。 */
export function capabilityRuleNavigation(bundle:ReleaseBundle,eligible:readonly string[]):Json[] {
  const entries=planningForBundle(bundle).forTask(bundle).filter(entry=>entry.describeRuleNavigation);
  return entries.flatMap(entry=>selectableCapabilityDiffs(bundle,entry.contract).flatMap(diffRef=>{
    const change=bundle.changes.find(row=>row.diff_material_ref===diffRef);
    const structure=bundle.materials.find(row=>row.material_ref===change?.source_structure_material_ref&&
      row.kind==="STATIC_SOURCE_STRUCTURE"&&row.path===change?.path&&row.git_commit===bundle.candidate_sha);
    if(!structure)return [];
    return (entry.describeRuleNavigation?.(structure)??[]).filter(row=>
      eligible.includes(row.requirement_ref)&&strings(entry.contract.supported_requirements).includes(row.requirement_ref))
      .map(row=>({...row,diff_ref:diffRef,structure_ref:structure.material_ref,
        authority:"REGISTERED_RESPONSIBILITY_HINT_REQUIRES_RULE_READ"}));
  }));
}

/** 给 SELECT_CAPABILITY 提供当前源码坐标支持的观察方向。未读、错片、旧 epoch 均无此提示。 */
export function investigatedCapabilityImpacts(bundle:ReleaseBundle,state:RunState,diffRef:string):Json[] {
  const change=bundle.changes.find(row=>row.diff_material_ref===diffRef);
  const material=bundle.materials.find(row=>row.material_ref===change?.source_structure_material_ref&&row.kind==="STATIC_SOURCE_STRUCTURE");
  if(!material)return [];
  const entries=planningForBundle(bundle).forTask(bundle).filter(entry=>entry.describeSourceImpact&&
    selectableCapabilityDiffs(bundle,entry.contract).includes(diffRef));
  if(!entries.length)return [];
  const reads=state.read_receipts.filter(row=>row.material_ref===material.material_ref&&verifiedReadReceipt(bundle,state,row))
    .sort((a,b)=>Number(a.start_line)-Number(b.start_line));
  let through=0;
  for(const row of reads){
    if(Number(row.start_line)>through+1)break;
    through=Math.max(through,Number(row.end_line));
  }
  if(through<material.content.split("\n").length)return [];
  return entries.flatMap(entry=>{
    const impact=entry.describeSourceImpact?.(material,bundle);
    return impact?[{...impact,capability_ref:entry.contract.capability_ref,diff_ref:diffRef,
      material_ref:material.material_ref,source_sha256:material.sha256}]:[];
  });
}

interface RegisteredInputContrast {
  readonly input_name: string;
  readonly input_kind?: "date-time";
  readonly distinguishing_values: readonly string[];
  readonly stable_control_values: readonly string[];
  readonly observation_fields: readonly string[];
  readonly preserve_fixture_defaults?: true;
  readonly observation_member_enums?: Readonly<Record<string, readonly string[]>>;
}

export function sourceInputContrast(bundle: ReleaseBundle, state: RunState, diffRef: string, capabilityRef: string) {
  const impact = investigatedCapabilityImpacts(bundle, state, diffRef).find(row =>
    row.capability_ref === capabilityRef && row.plan_input_contrast);
  return impact && { requirement_ref: impact.requirement_ref, ...impact.plan_input_contrast as RegisteredInputContrast };
}

/** 只有当前已读的对照符合安装规则的输入条件，才对所选观察提交规范断言。 */
export function sourceContrastAssertion(bundle: ReleaseBundle, state: RunState, diffRef: string, capabilityRef: string,
  requirement: string, observation: string): Json | undefined {
  const contrast = sourceInputContrast(bundle, state, diffRef, capabilityRef);
  if (!contrast || contrast.requirement_ref !== requirement || !contrast.observation_fields.includes(observation) ||
      !assessReviewBasis(bundle, state.planning_confirmation).eligible_requirement_refs.includes(requirement)) return;
  const ruleRef = bundle.review_request?.requirements.find(row => row.id === requirement)?.material_ref;
  const rule = bundle.materials.find(row => row.material_ref === ruleRef);
  if (!rule) return;
  let through = 0;
  const reads = state.read_receipts.filter(row => row.material_ref === ruleRef && verifiedReadReceipt(bundle, state, row))
    .sort((left, right) => Number(left.start_line) - Number(right.start_line));
  for (const receipt of reads) {
    if (Number(receipt.start_line) > through + 1) break;
    through = Math.max(through, Number(receipt.end_line));
  }
  if (through < rule.content.split("\n").length) return;
  return bindCommercialContrastAssertion(bundle, { capability_ref: capabilityRef, ...contrast }, observation);
}

/**
 * Runtime.submit 在草案的类型和能力绑定有效后复核本轮已读源码的对照条件。
 * 主组必须触及发生变化的因素取值，对照保持该因素的 B/C 行为。两组的其他事实一致，
 * 依赖登记夹具前提的检查只允许覆写目标因素。规则值可绑定登记断言，实际预测仍由提案给出。
 */
export function assessDraftSourceContrast(bundle: ReleaseBundle, state: RunState,
  draft: DraftProposal["payload"]["draft"]): CheckQualityIssue[] {
  if (!draft.diff_ref || !draft.capability_ref) return [];
  const contrast = sourceInputContrast(bundle, state, draft.diff_ref, draft.capability_ref);
  if (!contrast || contrast.requirement_ref !== draft.requirement_ref) return [];
  const { input_name: name, distinguishing_values: mainValues, stable_control_values: controlValues } = contrast;
  const main = draft.inputs ?? [], control = draft.control_inputs ?? [];
  const mainValue = main.find(input => input.name === name)?.value;
  const controlValue = control.find(input => input.name === name)?.value;
  const issues: CheckQualityIssue[] = [];
  // 绑定器已独立校验时间语法。同一 UTC 瞬间使用不同偏移表示仍是同一工况。
  const matches = (value: string | undefined, expected: readonly string[]) => contrast.input_kind==="date-time"
    ? value!==undefined && expected.some(instant=>Date.parse(instant)===Date.parse(value))
    : expected.includes(value ?? "");
  if (!matches(mainValue,mainValues)) issues.push({
    code: "PLAN_MAIN_MISSES_EDITED_GUARD", path: "/payload/draft/inputs",
    message: "主组应使用能区分两版条件的 " + name + "。可选 " + mainValues.join(", ") + "。",
  });
  if (!matches(controlValue,controlValues)) issues.push({
    code: "PLAN_CONTROL_NOT_SHARED_ADMITTED_MEMBER", path: "/payload/draft/control_inputs",
    message: "对照应使用两版在已核对条件上行为一致的 " + name + "。可选 " + controlValues.join(", ") + "。",
  });
  const otherInputs = (inputs: typeof main) => Object.fromEntries(inputs.filter(input => input.name !== name)
    .map(input => [input.name, input.value]));
  const otherMain = otherInputs(main), otherControl = otherInputs(control);
  if (contrast.preserve_fixture_defaults && (Object.keys(otherMain).length || Object.keys(otherControl).length)) issues.push({
    code: "PLAN_CONTRAST_REQUIRES_FIXED_FIXTURE", path: "/payload/draft/inputs",
    message: "此对照依赖登记夹具的原收据、账期和聚合事实，只覆写当前已核对的变化因素。",
  });
  else if (digest(otherMain) !== digest(otherControl)) issues.push({
    code: "PLAN_CONTRAST_ALTERS_OTHER_FACTS", path: "/payload/draft/control_inputs",
    message: "保持两组其余输入一致，以便区分当前条件变化和其他业务事实。",
  });
  const assertion = draft.requirement_ref && draft.observation_field && sourceContrastAssertion(bundle, state, draft.diff_ref,
    draft.capability_ref, draft.requirement_ref, draft.observation_field);
  if (assertion && (draft.operator !== assertion.operator || draft.expected_value !== assertion.expected_value)) issues.push({
    code: "PLAN_CONTRAST_NORMATIVE_ASSERTION_MISMATCH", path: "/payload/draft/expected_value",
    message: "当前主工况已有准确的规则断言。按登记算子和期望值保留验收规则，另行预测 B/C 实际结果。",
  });
  const memberEnum = draft.observation_field && contrast.observation_member_enums?.[draft.observation_field];
  if (memberEnum) for (const field of ["expected_baseline", "expected_candidate", "expected_value"] as const) {
    const raw = draft[field];
    if (raw === undefined || field === "expected_value" && ["PRESENT", "ABSENT"].includes(draft.operator ?? "")) continue;
    let values: unknown;
    try { values = field === "expected_value" && draft.operator === "CONTAINS" ? [raw] : JSON.parse(raw); }
    catch { continue; } // 类型错误由原绑定器报告。这里核对已编译数组中实际使用的代码。
    if (Array.isArray(values) && values.some(value => !memberEnum.includes(value))) issues.push({
      code: "PLAN_OBSERVATION_MEMBER_OUTSIDE_REGISTERED_CODES", path: `/payload/draft/${field}`,
      message: "此观察应使用已登记的缺项代码或空数组。差异引用、资格状态和解释文字属于各自的字段。",
    });
  }
  return issues;
}

/** 只有本地安装侧从当前已读源码推导的明确限制进入准入。尚未运行或不确定的输入不会生成此限制。 */
export function knownSourceContrastLimits(bundle:ReleaseBundle,state:RunState,diffRef:string,capabilityRef:string) {
  return investigatedCapabilityImpacts(bundle,state,diffRef).flatMap(impact=>{
    const limit=impact.known_contrast_limit as Json|undefined;
    return impact.capability_ref===capabilityRef&&typeof impact.requirement_ref==="string"&&typeof impact.required_contrast==="string"&&
      typeof impact.material_ref==="string"&&typeof impact.source_sha256==="string"&&
      (limit?.kind==="INPUT_FIELD_MISSING"||limit?.kind==="INPUT_VALUE_UNSUPPORTED")&&typeof limit.input_name==="string"&&
      typeof limit.proof==="string"&&(limit.kind==="INPUT_FIELD_MISSING"||typeof limit.required_value==="string")?
      [{kind:limit.kind,input_name:limit.input_name,proof:limit.proof,
        ...(typeof limit.required_value==="string"?{required_value:limit.required_value}:{}),
        requirement_ref:impact.requirement_ref,required_contrast:impact.required_contrast,
        material_ref:impact.material_ref,source_sha256:impact.source_sha256}]:[];
  });
}

/** 精确规则的全部已安装且适用能力缺同一工况时，保留这项限定结论。未知工具和其他规则仍待判断。 */
export function completeSourceContrastGaps(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]) {
  const diff=bundle.changes.length===1?bundle.changes[0]?.diff_material_ref:undefined;
  if(state.review_planning_mode!=="CAPABILITY_FIRST"||bundle.phase_result_source||bundle.repair_recheck_source||
    typeof diff!=="string"||!state.hypotheses.some(row=>row.status==="OPEN"&&row.evidence_refs.includes(diff)))return [];
  const eligible=assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs;
  const possible=registeredContracts(bundle).filter(contract=>selectableCapabilityDiffs(bundle,contract).includes(diff));
  return eligible.filter(requirement=>grounded.includes(requirement)).flatMap(requirement=>{
    const contracts=possible.filter(contract=>strings(contract.supported_requirements).includes(requirement));
    const limits=contracts.flatMap(contract=>knownSourceContrastLimits(bundle,state,diff,String(contract.capability_ref))
      .filter(limit=>limit.requirement_ref===requirement).map(limit=>({capability_ref:String(contract.capability_ref),
        contract_digest:digest(contract),...limit})));
    const required=limits[0]?.required_contrast;
    if(!required||limits.length!==contracts.length||new Set(limits.map(limit=>limit.capability_ref)).size!==contracts.length||
      limits.some(limit=>limit.required_contrast!==required))return [];
    return [{diff_ref:diff,requirement_ref:requirement,required_contrast:required,baseline_sha:bundle.baseline_sha,
      candidate_sha:bundle.candidate_sha,registered_interface_limits:limits,business_outcome_observed:false}];
  });
}

/**
 * 模型上下文与 READ 目录共用此查询，保证省略某份正文时仍提供它的回看入口。
 * 已选能力如果看不到这项摘要，正文继续随工作证据传递。
 */
export function sourceSummaryForPlanning(bundle:ReleaseBundle,state:RunState):string|undefined {
  const diffRef=bundle.changes.length===1?bundle.changes[0]?.diff_material_ref:undefined;
  const selection=state.review_cycle?.selection;
  if(bundle.schema_version!==2||state.review_planning_mode!=="CAPABILITY_FIRST"||
    typeof diffRef!=="string"||selection&&selection.diff_ref!==diffRef)return;
  const impact=investigatedCapabilityImpacts(bundle,state,diffRef).find(row=>row.source_body_recallable===true&&
    (!selection||selection.capability_ref===row.capability_ref));
  return typeof impact?.material_ref==="string"?impact.material_ref:undefined;
}

type DirectObservation = { requirement_ref: string; observation_field: string };
type PrimarySourceImpact = DirectObservation & { capability_ref:string };

/** 单一已读修改直接落在已登记操作时，当前首个实验优先该观察。其他变化或多点修改保留原选择。 */
function primarySourceImpact(bundle:ReleaseBundle,state:RunState,diffRef:string,eligible:readonly string[]):PrimarySourceImpact|undefined {
  if(bundle.changes.length!==1)return;
  const matches=investigatedCapabilityImpacts(bundle,state,diffRef).filter(impact=>impact.sole_changed_operation===true&&
    typeof impact.requirement_ref==="string"&&eligible.includes(impact.requirement_ref)&&
    typeof impact.capability_ref==="string"&&typeof impact.observation_field==="string");
  if(matches.length!==1)return;
  const focus=matches[0] as PrimarySourceImpact;
  const entry=planningForBundle(bundle).forTask(bundle).find(row=>row.contract.capability_ref===focus.capability_ref);
  if(entry?.bindAssertion?.(bundle,focus.requirement_ref,focus.observation_field).status==="BOUND")return focus;
  const contrast=sourceInputContrast(bundle,state,diffRef,focus.capability_ref);
  // 这里定位应先阅读的规则。实际生成和接收断言仍由 sourceContrastAssertion 校验完整 READ。
  if(contrast?.requirement_ref===focus.requirement_ref&&contrast.observation_fields.includes(focus.observation_field)&&
     bindCommercialContrastAssertion(bundle,{...contrast,capability_ref:focus.capability_ref},focus.observation_field))return focus;
}

/**
 * 读取结构原件后，已安装能力才可把一个可区分的直接业务观察交给选测。
 * 同一决定用于读取哪条规则、生成 Schema 和校验提交。其他 diff、规则和缺口仍各自判断。
 */
export function directSelectionObservation(bundle: ReleaseBundle, state: RunState, contract: Json, diffRef: string):
  DirectObservation | undefined {
  const primary=primarySourceImpact(bundle,state,diffRef,assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs);
  if(primary&&primary.capability_ref===contract.capability_ref)
    return {requirement_ref:primary.requirement_ref,observation_field:primary.observation_field};
  const relevance = sourceInvestigation(bundle, state, diffRef).invocation_relevance as Json | undefined;
  if (relevance?.capability_ref !== contract.capability_ref) return;
  const direct = primaryAdmissionEffect(bundle, relevance?.admission_effect as Json | undefined, state.planning_confirmation);
  if (!direct) return;
  const { requirement_ref, observation_field } = direct;
  if (typeof requirement_ref !== "string" || typeof observation_field !== "string" ||
      !strings(contract.supported_requirements).includes(requirement_ref) ||
      strings(relevance?.excluded_observations).includes(observation_field) ||
      !objects(contract.outputs).some(output => output.field === observation_field &&
        (!Array.isArray(output.requirement_refs) || output.requirement_refs.includes(requirement_ref)))) return;
  return { requirement_ref, observation_field };
}

/**
 * Runtime 的动作菜单与原生 Schema 共用实际可选范围。规则已读但没有一个字段能绑定它时，
 * 继续保留调查机会，不能预扣给一个生成器此时根本无法构造的 SELECT_CAPABILITY。
 */
export function selectionOptions(bundle: ReleaseBundle, state: RunState, grounded: readonly string[]) {
  const allowed=assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs;
  const eligible = allowed.filter(ref => grounded.includes(ref));
  if (!eligible.length || !state.hypotheses.some(h => h.status === "OPEN")) return [];
  const sole=bundle.changes.length===1?bundle.changes[0]?.diff_material_ref:undefined;
  const first=typeof sole==="string"?primarySourceImpact(bundle,state,sole,allowed):undefined;
  return planningForBundle(bundle).forTask(bundle).flatMap(entry => {
    const {contract}=entry;
    if(first&&first.capability_ref!==contract.capability_ref)return [];
    const supported = strings(contract.supported_requirements).filter(ref => eligible.includes(ref));
    if (!supported.length) return [];
    return selectableCapabilityDiffs(bundle, contract).flatMap(diffRef => {
      const source = sourceInvestigation(bundle, state, diffRef);
      if (source.status === "READ_REQUIRED") return [];
      const relevance = source.invocation_relevance as Json | undefined;
      const excluded = relevance?.capability_ref === contract.capability_ref ? strings(relevance?.excluded_observations) : [];
      const limitedRequirements=knownSourceContrastLimits(bundle,state,diffRef,String(contract.capability_ref));
      const contrast = sourceInputContrast(bundle, state, diffRef, String(contract.capability_ref));
      const direct = first??directSelectionObservation(bundle, state, contract, diffRef);
      const focused=focusedRequirement(bundle,state,diffRef);
      const groups = new Map<string, { requirements: string[]; fields: string[] }>();
      for (const output of objects(contract.outputs)) {
        if (typeof output.field !== "string" || excluded.includes(output.field) || direct && output.field !== direct.observation_field)
          continue;
        const requirements = supported.filter(ref => (!focused||ref===focused)&&!limitedRequirements.some(limit=>limit.requirement_ref===ref)&&
          (contrast?.requirement_ref !== ref || contrast.observation_fields.includes(String(output.field))) &&
          (!direct || ref === direct.requirement_ref) &&
          (!Array.isArray(output.requirement_refs) || output.requirement_refs.includes(ref)));
        if (!requirements.length) continue;
        const key = JSON.stringify(requirements);
        const group = groups.get(key) ?? { requirements, fields: [] };
        group.fields.push(output.field);
        groups.set(key, group);
      }
      return [...groups.values()].map(group => ({ ...group, capability_ref: String(contract.capability_ref), diff_ref: diffRef,
        after_stages:group.fields.some(field=>Object.hasOwn(entry.observationStages??{},field))?strings(contract.stages):[] }));
    });
  });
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
export function capabilitySelectionCatalog(bundle: ReleaseBundle, includeStageOrder = false): Json[] {
  return planningForBundle(bundle).forTask(bundle).map(entry => {
    const { contract } = entry;
    // 安装侧定义实际测量范围。导航可以带调用前提或指标定义，均无执行与裁决权限。
    const { observation_scope, ...measurement } = entry.describeObservation();
    const stages = includeStageOrder ? strings(contract.stages) : [];
    return {
      capability_ref: contract.capability_ref, contract_ref: contract.id, contract_digest: digest(contract),
      execution_mode: contract.execution_mode, supported_requirements: strings(contract.supported_requirements),
      observations: objects(contract.outputs).map(({ field, type, requirement_refs, obligation_ref, observation_meaning }) =>
        ({ field, type, ...(requirement_refs ? { requirement_refs, obligation_ref, observation_meaning } : {}),
          ...(stages.length&&typeof field==="string"&&entry.observationStages?.[field]
            ? {capture_stage:entry.observationStages[field]} : {}) })),
      entrypoint: contract.entrypoint,
      observation_scope,
      source_scope: entry.sourceScope,
      ...(contract.change_paths ? { change_paths: contract.change_paths } : {}),
      preconditions: contract.preconditions ?? contract.stage_prerequisites,
      // 选择能力前已能检查时序。例如名称相同的重试观察不能覆盖合同中缺失的后续阶段。
      ...(stages.length ? { registered_stage_order: stages } : {}),
      ...(contract.operation_semantics ? { operation_semantics: contract.operation_semantics } : {}),
      ...measurement,
      ...(contract.limitations ? { limitations: contract.limitations } : {}),
      execution_authorized: false,
    };
  });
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

  const entry = planningForBundle(bundle).forTask(bundle).find(item => item.contract.capability_ref === selection.capability_ref);
  const contract = entry?.contract;
  if (!contract) add("SELECTION_CAPABILITY_NOT_REGISTERED", "capability_ref", "选择必须绑定本任务中的同一安装侧能力合同；未知或漂移合同不能成为可执行能力。");

  if (proposal.requirement_refs.length !== 1 || proposal.requirement_refs[0] !== selection.requirement_ref)
    add("SELECTION_REQUIREMENT_SCOPE_MISMATCH", "requirement_ref", "外层要求范围必须恰好是本次选择的单项要求。");
  const eligible=assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs;
  if (!eligible.includes(selection.requirement_ref))
    add("SELECTION_REQUIREMENT_NOT_ELIGIBLE", "requirement_ref", "要求须绑定已确认且没有未解决冲突的规则；能力选择不授予确认权。");
  const focused=focusedRequirement(bundle,state,selection.diff_ref);
  if(focused&&focused!==selection.requirement_ref)
    add("SELECTION_FOCUS_REQUIREMENT_MISMATCH","requirement_ref","所选观察须验证当前问题登记的主规则。新证据支持改换调查方向时，先更新方向，再选择能力。");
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
  const contrast = sourceInputContrast(bundle, state, selection.diff_ref, selection.capability_ref);
  if (contrast?.requirement_ref === selection.requirement_ref && !contrast.observation_fields.includes(selection.observation_field))
    add("SELECTION_OBSERVATION_MISSES_EDITED_GUARD", "observation_field",
      "选用受变更条件影响且已登记的观察：" + contrast.observation_fields.join(", ") + "。其余观察可支持独立的相邻要求。");
  const relevance=investigation.invocation_relevance as Json|undefined;
  if(relevance?.capability_ref===selection.capability_ref&&strings(relevance.excluded_observations).includes(selection.observation_field))
    add("SELECTION_CHANGE_MASKED_BY_INVOCATION", "observation_field", "已读源码分析表明：产生这个观察的所有已登记调用前提都使实际修改的表达式贡献相同标量。该观察不能区分这处变化；检查 invocation_relevance 的实参前提和原表达式，重新选择或登记能力缺口。其他字段并不因此自动合格。");
  const limit=knownSourceContrastLimits(bundle,state,selection.diff_ref,selection.capability_ref)
    .find(row=>row.requirement_ref===selection.requirement_ref);
  if(limit)add("SELECTION_REQUIRED_CONTRAST_UNAVAILABLE","capability_ref",
    `该源码变化需要的区分工况为 ${limit.required_contrast}。已登记能力无法提供对应输入 ${String(limit.input_name)}，引用已读结构声明接口缺口或选择具备这一工况的能力。`);
  const first=primarySourceImpact(bundle,state,selection.diff_ref,eligible);
  if(first&&(selection.capability_ref!==first.capability_ref||selection.requirement_ref!==first.requirement_ref||
    selection.observation_field!==first.observation_field))
    add("SELECTION_PRIMARY_SOURCE_OBSERVATION_REQUIRED","capability_ref",
      "已读源码定位到唯一改动的结果写入。先选择 "+first.requirement_ref+" 对应的 "+first.observation_field+" 观察。相邻要求仍待核对。");
  const direct = !first&&contract&&directSelectionObservation(bundle,state,contract,selection.diff_ref);
  if (direct && selection.observation_field !== direct.observation_field)
    add("SELECTION_DIRECT_OBSERVATION_REQUIRED", "observation_field", "已读源码和登记工况给出了可区分的 Job 分配分支。先绑定该直接观察及其 R6 规则；最终资格可在对应范围内另外核实。");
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
  const captureStage=entry?.observationStages?.[selection.observation_field];
  const afterStage=selection.after_stage_ref;
  if(afterStage!==undefined&&contract&&output) {
    // 假设中的时间前提和安装侧真正取数的阶段分别核对；不从观察名推断它覆盖更晚的状态。
    const stages=strings(contract.stages);
    if(!captureStage||!stages.includes(afterStage))
      add("SELECTION_OBSERVATION_STAGE_UNBOUND","after_stage_ref","只有真实测量时点与所需前置阶段均已登记，才能绑定有顺序要求的观察。");
    else if(stages.indexOf(captureStage)<=stages.indexOf(afterStage))
      add("SELECTION_OBSERVATION_TOO_EARLY","after_stage_ref",
        `字段 ${selection.observation_field} 在 ${captureStage} 取值，不能测量 ${afterStage} 完成后的行为。换一个实际晚于该阶段的观察，或说明缺少哪个阶段及其顺序。`);
  }
  for (const field of ["reachability_reason", "discrimination_reason"] as const)
    if (selection[field].trim().length < 12)
      add("SELECTION_RELATION_EXPLANATION_REQUIRED", field, "简述修改如何到达该工具，以及什么不同观察能区分假设；文字本身不是验证证据。");

  if (entry && (entry.sourceScope === "FROZEN_ENTRYPOINT_MODULE" || Array.isArray(entry.contract.change_paths))) {
    // 纯函数只加载固定入口。阶段能力允许合同登记的源码范围，范围本身只说明接口可以受理。
    if (!selectableCapabilityDiffs(bundle, entry.contract).includes(selection.diff_ref))
      add("SELECTION_CHANGE_OUTSIDE_CAPABILITY_SOURCE", "capability_ref", "所选变化超出能力登记的源码范围。需要能覆盖这项变化的能力。");
  }
  if (!contract || !entry) return finish();
  return finish({ capability_ref: selection.capability_ref, contract_ref: String(contract.id), contract_digest: digest(contract),
    requirement_ref: selection.requirement_ref, hypothesis_ref: selection.hypothesis_ref, diff_ref: selection.diff_ref,
    observation_field: selection.observation_field, baseline_sha: bundle.baseline_sha, candidate_sha: bundle.candidate_sha,
    source_scope: entry.sourceScope,
    ...(afterStage&&captureStage?{observation_timing:{capture_stage:captureStage,after_stage_ref:afterStage}}:{}) });
}
