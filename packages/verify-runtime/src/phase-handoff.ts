import { parseReviewDecisionProposal } from "@egap/contracts";
import { phaseContract, planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import { validateConfirmation } from "./planning-confirmation.js";
import { capabilityFirst, currentPlanReady, currentSelection, expandReviewModelBody, phasePlanReviewScope, reviewPlanBasis } from "./review-profile.js";
import { digest, requireThat, sha, validateBundle, type Json, type RunState } from "./types.js";
import type { ProjectReviewAdmission } from "./registered-review.js";

/** 同一只读 PG 快照中的行；调用者不能以导出的报告或手工 JSON 替代权威读取。 */
export interface PhaseReviewSnapshot {
  run: { id: string; bundle: unknown; bundle_digest: string; state: RunState };
  operations: { id: string; proposal_id: string; proposal: unknown; status: string; result: Json | null }[];
  calls: { id: string; status: string; basis: number; context_ref: string;
    applied: boolean; proposal: unknown; raw_response: string | null }[];
  observed_at: string;
}

type ExpectedPhaseReview = { run_id: string; baseline_sha: string; candidate_sha: string };

/** 旧客服本地校准入口维持原权限，P2 的咨询 Run 在这里仍被拒绝。 */
export function buildAcceptedPhaseHandoff(snapshot: PhaseReviewSnapshot, expected: ExpectedPhaseReview): Json {
  requireThat(snapshot.run.state.review_task === undefined, "REGISTERED_ADVISORY_RUN_NOT_EXECUTABLE");
  return revalidatePhaseHandoff(snapshot, expected);
}

/**
 * 受信操作员显式登记的本地项目 → 同一交接验证。这里只冻结计划，后续许可仍须独立授予。
 * GitHub 的审核修订另需实时 head、installation 与取消 fence，留在其自身的发布/执行边界。
 */
export function buildRegisteredLocalPhaseHandoff(snapshot: PhaseReviewSnapshot, expected: ExpectedPhaseReview,
  project: ProjectReviewAdmission): Json {
  requireThat(project.profile.repository.kind === "LOCAL_REGISTERED_GIT", "REGISTERED_HANDOFF_LOCAL_PROJECT_REQUIRED");
  return revalidatePhaseHandoff(snapshot, expected, project);
}

/**
 * Workbench 的 QA 可审阅模型停止前已编译的同一草案。只读重建原草案、选测和停止
 * 回执；原 Run 继续保持 STOPPED。返回对象不能被执行端读取为已接受交接。
 */
export function buildRetainedPhasePlanReview(snapshot:PhaseReviewSnapshot,expected:ExpectedPhaseReview,
  project?:ProjectReviewAdmission):Json {
  requireThat(project ? project.profile.repository.kind==="LOCAL_REGISTERED_GIT" : snapshot.run.state.review_task===undefined,
    "PHASE_DRAFT_REVIEW_LOCAL_SCOPE_REQUIRED");
  return revalidatePhaseHandoff(snapshot,expected,project,"STOPPED_DRAFT");
}

/** QA 入口复用同一编译和原模型回执校验。Agent 接受计划只形成待审对象。 */
export function buildPhasePlanForQAReview(snapshot:PhaseReviewSnapshot,expected:ExpectedPhaseReview,
  project?:ProjectReviewAdmission):Json {
  if(snapshot.run.state.status==="STOPPED")return buildRetainedPhasePlanReview(snapshot,expected,project);
  requireThat(project ? project.profile.repository.kind==="LOCAL_REGISTERED_GIT" : snapshot.run.state.review_task===undefined,
    "PHASE_DRAFT_REVIEW_LOCAL_SCOPE_REQUIRED");
  return revalidatePhaseHandoff(snapshot,expected,project,"ACCEPTED_FOR_QA");
}

/**
 * 只读交接 CLI → buildAcceptedPhaseHandoff → 现有编译器/身份校验器。
 * 复核 ACCEPT_PLAN、原 PLAN_DRAFT、模型回执和当前状态四者一致；不会派发业务，
 * 不创建执行 permit。后续准入仍须重新检查来源权限、B/C 实物、资源和预算。
 * 数据库/本机操作员仍是信任边界；摘要不能抵御拥有数据库写权限的攻击者。
 */
function revalidatePhaseHandoff(snapshot: PhaseReviewSnapshot, expected: ExpectedPhaseReview,
  project?: ProjectReviewAdmission, mode:"ACCEPTED"|"STOPPED_DRAFT"|"ACCEPTED_FOR_QA"="ACCEPTED"): Json {
  const { run, operations, calls } = snapshot, state = run.state;
  const bundle = validateBundle(run.bundle);
  // 配对结果续查只能读原回执。即使模型在续查里形成新计划，也没有签出执行许可的资格。
  requireThat(!bundle.phase_result_source&&!bundle.repair_recheck_source, "PHASE_RESULT_REVIEW_NOT_EXECUTABLE");
  requireThat(run.id === expected.run_id && state.run_id === run.id && bundle.schema_version === 2 &&
    bundle.baseline_sha === expected.baseline_sha && bundle.candidate_sha === expected.candidate_sha &&
    run.bundle_digest === digest(bundle), "PHASE_HANDOFF_TASK_MISMATCH");
  if (project) {
    requireThat(state.review_task?.source.kind === "LOCAL_REGISTERED_GIT" &&
      state.project_scope_sha256 === project.scopeDigest &&
      state.identities?.registered_review_profile_sha256 === project.profileDigest,
    "REGISTERED_HANDOFF_PROJECT_MISMATCH");
    project.admit(bundle, state.review_task);
  }
  const stopped=mode==="STOPPED_DRAFT";
  if(stopped) requireThat(state.status==="STOPPED"&&!state.review_cycle?.accepted_plan_ref,
    "PHASE_DRAFT_REVIEW_NOT_STOPPED");
  else requireThat(state.status === "PLANNED" && state.stop_reason === "SCOPED_PLAN_ACCEPTED",
    "PHASE_HANDOFF_NOT_ACCEPTED");
  requireThat(operations.length > 0 && operations.length <= 256 && calls.length > 0 && calls.length <= 128 &&
    new Set(operations.map(op => op.id)).size === operations.length && new Set(calls.map(call => call.id)).size === calls.length,
    "PHASE_HANDOFF_HISTORY_INVALID");
  requireThat(operations.every(op => ["COMPLETED", "REJECTED", "CANCELLED"].includes(op.status)) &&
    calls.every(call => ["COMPLETED", "INVALID", "FAILED", "CANCELLED"].includes(call.status)),
    "PHASE_HANDOFF_UNRESOLVED_OPERATION");
  const product = bundle.product_binding?.product_id;
  validatePlanningAuthority(bundle.planning_contracts ?? [], product); verifyCapabilitySource(product);
  if (state.planning_confirmation) validateConfirmation(bundle, state.planning_confirmation);
  requireThat(currentPlanReady(bundle, state), "PHASE_HANDOFF_STALE_PLAN");
  const cycle = state.review_cycle!, draft = cycle.draft!, selected = currentSelection(bundle, state);
  const registry = planningForBundle(bundle);
  const capability = registry.forTask(bundle).find(entry =>
    entry.contract.capability_ref === draft.proposal.payload.draft.capability_ref)?.contract;
  requireThat(capability?.execution_mode === "DECLARED_PHASE_SEQUENCE" &&
    (project || digest(capability) === digest(phaseContract)), "PHASE_HANDOFF_COMPILATION_REJECTED");
  const contractDigest = digest(capability);

  // 原模型提案仅证明“这是哪次规划产物”，不证明业务期望正确。已经拒绝/未消费的
  // 原响应不能借一份相同形状的报告被提升为已接受计划。
  const origin = (operation: PhaseReviewSnapshot["operations"][number]) => {
    const proposal = parseReviewDecisionProposal(operation.proposal);
    requireThat(operation.status === "COMPLETED" && operation.proposal_id === proposal.proposal_id,
      "PHASE_HANDOFF_OPERATION_MISMATCH");
    const originals = calls.filter(call => call.status === "COMPLETED" && call.applied &&
      digest(call.proposal) === digest(proposal));
    requireThat(originals.length === 1 && originals[0]!.basis === proposal.based_on_decision_revision &&
      originals[0]!.context_ref === proposal.context_view_ref && proposal.candidate_epoch === state.candidate_epoch &&
      typeof originals[0]!.raw_response === "string" && originals[0]!.raw_response!.length > 0,
      "PHASE_HANDOFF_MODEL_ORIGIN_MISMATCH");
    // 从原 wire 响应重建提案；不能只相信后来保存的 proposal JSON 恰好一致。
    // 复用 Runtime 展开器重建身份、已选能力和已读源码预测，原始观测仍来自实验。
    let reconstructed: unknown;
    try {
      const response = JSON.parse(originals[0]!.raw_response!);
      const body = JSON.parse(response.message.content);
      requireThat(response.model === state.identities?.model_name && response.done === true && !response.error &&
        body && typeof body === "object" && !Array.isArray(body),
        "PHASE_HANDOFF_RAW_RESPONSE_INVALID");
      const identities = ["schema_version", "proposal_id", "based_on_decision_revision", "candidate_epoch", "context_view_ref"] as const;
      requireThat(identities.every(key => !(key in body)), "PHASE_HANDOFF_RAW_IDENTITY_OVERRIDE");
      reconstructed = parseReviewDecisionProposal({ ...expandReviewModelBody(body, bundle, state),
        ...Object.fromEntries(identities.map(key => [key, proposal[key]])) });
    } catch { requireThat(false, "PHASE_HANDOFF_RAW_RESPONSE_MISMATCH"); }
    requireThat(digest(reconstructed) === digest(proposal), "PHASE_HANDOFF_RAW_RESPONSE_MISMATCH");
    return { proposal, call: originals[0]! };
  };
  const completed = (action:string)=>operations.filter(op => (op.proposal as Json)?.action_kind===action&&op.status==="COMPLETED");
  const accepted=completed("ACCEPT_PLAN"),terminal=stopped?completed("STOP"):accepted;
  requireThat(terminal.length===1&&(!stopped||accepted.length===0),
    stopped?"PHASE_DRAFT_REVIEW_STOP_AMBIGUOUS":"PHASE_HANDOFF_ACCEPT_AMBIGUOUS");
  const closing=terminal[0]!,closingOrigin=origin(closing);
  if(stopped) requireThat(closingOrigin.proposal.action_kind==="STOP"&&closing.result?.status==="STOPPED"&&
    closingOrigin.proposal.payload.reason===state.stop_reason&&closing.result.reason===state.stop_reason,
    "PHASE_DRAFT_REVIEW_STOP_MISMATCH");
  else requireThat(closingOrigin.proposal.action_kind === "ACCEPT_PLAN" &&
    cycle.accepted_plan_ref === draft.ref &&
    digest(closingOrigin.proposal.payload) === digest({ draft_ref: draft.ref, draft_digest: draft.digest }) &&
    closing.result?.status === "PLAN_ACCEPTED_FOR_REVIEW" && closing.result.draft_ref === draft.ref &&
    closing.result.draft_digest === draft.digest, "PHASE_HANDOFF_ACCEPT_MISMATCH");
  const drafts = operations.filter(op => "plan:" + op.id === draft.ref);
  requireThat(drafts.length === 1, "PHASE_HANDOFF_DRAFT_AMBIGUOUS");
  const original = drafts[0]!, draftOrigin = origin(original);
  requireThat(draftOrigin.proposal.action_kind === "PLAN_DRAFT" && digest(draftOrigin.proposal) === digest(draft.proposal) &&
    original.result?.status === "BOUND_PLAN" && original.result.draft_ref === draft.ref &&
    original.result.draft_digest === draft.digest, "PHASE_HANDOFF_DRAFT_MISMATCH");
  requireThat(draftOrigin.proposal.based_on_decision_revision < closingOrigin.proposal.based_on_decision_revision &&
    closingOrigin.proposal.based_on_decision_revision < state.decision_basis_revision,
    "PHASE_HANDOFF_OPERATION_ORDER_INVALID");
  if (capabilityFirst(state)) {
    const selections = operations.filter(op => "selection:" + op.id === selected?.ref);
    requireThat(selected && selections.length === 1, "PHASE_HANDOFF_SELECTION_MISSING");
    const selectionOrigin = origin(selections[0]!);
    requireThat(selectionOrigin.proposal.action_kind === "SELECT_CAPABILITY" &&
      digest(selectionOrigin.proposal) === digest(selected.proposal) &&
      selected.digest === digest({ basis: reviewPlanBasis(bundle, state), selection: selected.proposal.payload.selection,
        contract_digest: contractDigest }) && selections[0]!.result?.selection_digest === selected.digest,
      "PHASE_HANDOFF_SELECTION_MISMATCH");
  }
  const compilation = registry.compile(bundle, draftOrigin.proposal, state.planning_confirmation);
  requireThat(compilation.status === "BOUND_PLAN" && compilation.phase_plan && draft.compiled === null,
    "PHASE_HANDOFF_COMPILATION_REJECTED");
  const plan = compilation.phase_plan;
  const recordedPlans=[draft.phase_plan,original.result?.compiled_phase_plan];
  const recordedSemantics=[draft.planning_semantics,original.result?.planning_semantics];
  if(!stopped){recordedPlans.push(closing.result?.compiled_phase_plan);
    recordedSemantics.push(closing.result?.planning_semantics);}
  requireThat(recordedPlans
    .every(value => digest(value ?? null) === digest(plan)) &&
    recordedSemantics.every(value => digest(value ?? null) === digest(compilation.planning_semantics ?? null)) &&
    original.result?.compiled_check === null && (stopped || closing.result?.compiled_check === null),
    "PHASE_HANDOFF_COMPILED_PLAN_MISMATCH");
  const recomputed = digest({ basis: reviewPlanBasis(bundle, state), draft: draft.proposal.payload.draft,
    compiled: null, phase: plan,
    ...(capabilityFirst(state) ? { selection: { ref: selected!.ref, digest: selected!.digest } } : {}) });
  requireThat(draft.digest === recomputed, "PHASE_HANDOFF_PLAN_DIGEST_MISMATCH");
  const base = { run_id: run.id, candidate_epoch: state.candidate_epoch, decision_revision: state.decision_basis_revision,
    event_seq: state.event_seq, bundle_digest: run.bundle_digest, baseline_sha: bundle.baseline_sha, candidate_sha: bundle.candidate_sha,
    product_binding: bundle.product_binding ?? null,draft_ref: draft.ref, draft_digest: draft.digest,
    contract_digest: contractDigest, plan,
    ...(project ? { registered_task: state.review_task, project_scope_sha256: project.scopeDigest,
      project_profile_sha256: project.profileDigest } : {}) };
  const originReceipts=[draftOrigin,closingOrigin].map(({call})=>({model_call_id:call.id,raw_response_sha256:sha(call.raw_response!)}));
  if(mode!=="ACCEPTED") {
    const scope=phasePlanReviewScope(bundle,state);
    requireThat(scope,"PHASE_DRAFT_REVIEW_SCOPE_REQUIRED");
    const binding={...base,draft_operation_id:original.id,
      ...(stopped?{stop_operation_id:closing.id,stop_reason:state.stop_reason}:
        {source_run_status:"PLANNED",accepted_operation_id:closing.id}),scope,
      origin_receipts:originReceipts};
    return {schema_version:1,status:"BOUND_PHASE_DRAFT_AWAITING_QA",binding,binding_digest:digest(binding),
      read_at:snapshot.observed_at,qa_review_authorized:false,execution_authorized:false,release_authorized:false,
      semantic_correctness:"NOT_ESTABLISHED",current_candidate_coverage:[],final_eligible:false};
  }
  const binding={...base,accepted_operation_id:closing.id};
  return { schema_version: 1, status: "ACCEPTED_PHASE_PLAN_REVALIDATED", binding, binding_digest: digest(binding),
    read_at: snapshot.observed_at,
    origin_receipts: originReceipts,
    scope: project ? "REGISTERED_LOCAL_LEDGER_HANDOFF" : "LOCAL_TRUSTED_LEDGER_HANDOFF",
    fresh_source_access_required: true, fresh_deployments_required: true,
    execution_authorized: false, semantic_correctness: "NOT_ESTABLISHED", current_candidate_coverage: [], final_eligible: false };
}
