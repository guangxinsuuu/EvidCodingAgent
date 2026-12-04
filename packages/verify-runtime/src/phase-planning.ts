import type { ReviewDecisionProposal } from "@egap/contracts";
import { phaseContract } from "./capability-authority.js";
import { bindPhaseAssertion } from "./phase-assertions.js";
import { assessReviewBasis, type PlanDraftCompilation } from "./review-planning.js";
import { digest, type Json, type ReleaseBundle } from "./types.js";
import type { PlanningConfirmation } from "./planning-confirmation.js";
import { assessPlanSemantics, forecastConflictMessage } from "./plan-semantics.js";

/**
 * PLAN_DRAFT → 固定阶段能力编译。只绑定已有 runner 的两个 profile，不能编造参数/阶段。
 * 返回的 phase_plan 是执行准入的输入，不是执行命令；B/C 部署、资源和凭据仍须另行提供。
 * changed_fields 的字面命中仅作证据关联，不把它冒充业务语义正确性。
 */
export function compilePhasePlan(bundle: ReleaseBundle,
  proposal: Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>, confirmation?: PlanningConfirmation): PlanDraftCompilation {
  const d = proposal.payload.draft;
  const issues: {code:string;path:string;message:string}[] = [];
  const semantics=assessPlanSemantics(bundle,d); issues.push(...semantics.issues);
  const add = (code: string, field: string, message: string) => issues.push({code,path:"/payload/draft/"+field,message});
  if (d.capability_ref !== phaseContract.capability_ref) add("PHASE_CAPABILITY_MISMATCH", "capability_ref", "必须明确选择登记的阶段能力");
  for (const key of ["requirement_ref", "diff_ref", "changed_fields", "inputs", "control_inputs", "observation_field",
    "operator", "expected_value", "expected_baseline", "expected_candidate", "control_relation", "control_reason", "change_reason", "phase_stages"] as const)
    if (d[key] === undefined) add("PHASE_FIELD_REQUIRED", key, "补充阶段计划字段 " + key);
  if (d.plan_semantics_version === undefined && d.claim === undefined) add("PHASE_FIELD_REQUIRED","claim","历史计划须提供 claim，或显式升级语义 v2");
  if (!bundle.planning_contracts?.some(c => digest(c) === digest(phaseContract))) add("PHASE_AUTHORITY_MISSING", "capability_ref", "本任务未登记阶段能力");
  if (!d.requirement_ref || !assessReviewBasis(bundle, confirmation).eligible_requirement_refs.includes(d.requirement_ref) ||
      !(phaseContract.supported_requirements as string[]).includes(d.requirement_ref)) add("PHASE_REQUIREMENT_NOT_ELIGIBLE", "requirement_ref", "选择已确认且阶段能力支持的规则");
  if (proposal.requirement_refs.length !== 1 || proposal.requirement_refs[0] !== d.requirement_ref) add("PHASE_SCOPE_MISMATCH", "requirement_ref", "计划只覆盖这一项要求");
  if (digest(d.phase_stages ?? []) !== digest(phaseContract.stages)) add("PHASE_PRECONDITION_SEQUENCE_INVALID", "phase_stages", "必须保留能力契约声明的完整先后次序；不能提前封存或跳过旧快照观察");
  const cases = ["late_usage", "post_claim_usage"];
  const inputCase = (inputs: typeof d.inputs, field: string): string | undefined => {
    if (inputs?.length !== 1 || inputs[0]?.name !== "case" || !cases.includes(inputs[0].value)) {
      add("PHASE_INPUT_NOT_BOUND", field, "真实 runner 仅接收登记的 case profile，不支持任意上下文覆盖"); return;
    }
    return inputs[0].value;
  };
  const primary = inputCase(d.inputs, "inputs"), control = inputCase(d.control_inputs, "control_inputs");
  if (primary && primary === control) add("PHASE_CONTROL_NOT_DISTINGUISHING", "control_inputs", "主组和对照组必须区分事件相对原申请的发生时点");
  const output = (phaseContract.outputs as Json[]).find(o => o.field === d.observation_field);
  if (!output) add("PHASE_OBSERVATION_NOT_BOUND", "observation_field", "只能选择 project_case 实际返回的字段");
  // 共享编译器也核验，防止 DIRECT_DRAFT/HTTP 提交绕过选择节点的同一约束。
  if (output && !(output.requirement_refs as string[]).includes(d.requirement_ref ?? ""))
    add("PHASE_OBSERVATION_REQUIREMENT_MISMATCH", "observation_field", "该字段不支持所选要求；Job 身份观察不能证明 R3 用量规则");
  const assertion=bindPhaseAssertion(bundle,d.requirement_ref,d.observation_field);
  if (assertion.status === "SOURCE_MISMATCH")
    add("PHASE_ASSERTION_SOURCE_MISMATCH","requirement_ref","R6 原文或能力版本与受保护断言不符；不能仅凭同名规则套用旧期望，需确认来源或登记新版本");
  if (assertion.status === "BOUND" && d.expected_value !== assertion.assertion.expected_value)
    add("PHASE_RULE_ASSERTION_MISMATCH","expected_value","当前完整阶段的 R6 不变量要求 true。可预测候选为 false，但不能把验收断言改成 false");
  if (d.operator !== "EQUALS") add("PHASE_OPERATOR_NOT_SUPPORTED", "operator", "本版本阶段适配器只绑定 EQUALS");
  const values = output?.type === "boolean" ? ["true", "false"] : (output?.enum as string[] ?? []);
  for (const key of ["expected_value", "expected_baseline", "expected_candidate"] as const)
    if (!values.includes(d[key] ?? "")) add("PHASE_EXPECTATION_TYPE_INVALID", key, "预期必须符合所选观察字段的类型和枚举");
  // 规则要求与候选预测必须分开：怀疑缺陷时可以预测 false，同时仍断言应为 true。
  if (d.plan_semantics_version === 2) {
    if (d.expected_baseline !== undefined && d.expected_candidate !== undefined &&
        d.forecast_relation !== (d.expected_baseline === d.expected_candidate ? "SAME" : "DIFFERENT"))
      add("PLAN_FORECAST_CONFLICT","forecast_relation",forecastConflictMessage(d,d.expected_baseline === d.expected_candidate));
  } else if (d.claim === "SHOULD_PRESERVE" && d.expected_baseline !== d.expected_candidate)
    add("PHASE_PRESERVATION_CONFLICT", "claim", "历史 claim 的保持预测须在 B/C 上一致；新计划可显式使用语义 v2");
  const change = bundle.changes.find(c => c.diff_material_ref === d.diff_ref);
  const diff = bundle.materials.find(m => m.material_ref === d.diff_ref)?.content ?? "";
  const changed = diff.split("\n").filter(l => /^[+-]/.test(l) && !/^(---|\+\+\+)/.test(l)).join("\n");
  if (!change || !proposal.evidence_refs.includes(d.diff_ref!) || !d.changed_fields?.length || d.changed_fields.some(f => !changed.includes(f)))
    add("PHASE_CHANGE_NOT_GROUNDED", "changed_fields", "引用真实 diff 中改变的符号；关联仍需要独立语义评价");
  for (const key of ["control_reason", "change_reason"] as const)
    if ((d[key]?.trim().length ?? 0) < 12) add("PHASE_RELATION_EXPLANATION_REQUIRED", key, "说明具体业务关系以及该观察怎样区分未决假设");
  const phase = { contract_ref: phaseContract.id, contract_digest: digest(phaseContract), baseline_sha: bundle.baseline_sha,
    candidate_sha: bundle.candidate_sha, requirement_ref: d.requirement_ref, main_case: primary, control_case: control,
    stages: d.phase_stages, observation_field: d.observation_field, obligation_ref: output?.obligation_ref,
    coverage_claim: "SCOPED_OBSERVATION_ONLY", operator: d.operator, expected_value: d.expected_value,
    ...(assertion.status === "BOUND" ? {normative_assertion:assertion.assertion} : {}),
    expected_baseline: d.expected_baseline, expected_candidate: d.expected_candidate, control_relation: d.control_relation,
    ...(d.plan_semantics_version === 2 ? {plan_semantics_version:2,forecast_relation:d.forecast_relation,planning_semantics:semantics.semantics} : {claim:d.claim}),
    diff_ref: d.diff_ref, changed_fields: d.changed_fields, change_reason: d.change_reason, control_reason: d.control_reason,
    preconditions: phaseContract.preconditions, estimated_cost: phaseContract.cost,
    admission_status: "REQUIRES_FRESH_B_C_DEPLOYMENTS_AND_EXECUTION_PERMIT", dispatch_qualified: false };
  return {status:issues.length ? "NEEDS_REVISION" : "BOUND_PLAN", proposal:null, issues,
    ...(semantics.semantics ? {planning_semantics:semantics.semantics} : {}),
    ...(issues.length ? {} : {phase_plan:phase}), execution_ready:false,semantic_correctness:"NOT_ESTABLISHED",dispatch_qualified:false};
}
