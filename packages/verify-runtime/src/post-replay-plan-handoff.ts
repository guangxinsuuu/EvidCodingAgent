import { parseReviewDecisionProposal } from "@egap/contracts";
import { planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import type { PhaseReviewSnapshot } from "./phase-handoff.js";
import { verifyPlanOrigin } from "./phase-plan-preview.js";
import { validateConfirmation } from "./planning-confirmation.js";
import { capabilityFirst, currentPlanReady, currentSelection, reviewPlanBasis } from "./review-profile.js";
import { digest, requireThat, validateBundle, type Json } from "./types.js";
import { saasPostReevaluationPlanning } from "./business-packs/saas-post-reevaluation-planning.js";

interface ExpectedPostReplayPlan {
  run_id:string; bundle_digest:string; baseline_sha:string; candidate_sha:string;
}

/**
 * 只读 PostgreSQL → 原选择、草案、接受三份回执 → 重验后置重放计划。
 * 旧阶段批准协议使用自己的交接器。本结果只能关联同一 B/C 的已结算原件，
 * 或作为将来新试验的候选方案，不能成为旧许可或调用产品的凭据。
 */
export function buildPostReplayPlanReview(snapshot:PhaseReviewSnapshot,expected:ExpectedPostReplayPlan):Json {
  const {run,calls,operations}=snapshot, state=run.state;
  const bundle=validateBundle(run.bundle), product=bundle.product_binding;
  requireThat(run.id===expected.run_id&&state.run_id===run.id&&bundle.schema_version===2&&
    run.bundle_digest===expected.bundle_digest&&digest(bundle)===run.bundle_digest&&
    bundle.baseline_sha===expected.baseline_sha&&bundle.candidate_sha===expected.candidate_sha&&
    product?.schema_version===1&&product.product_id==="evid-support"&&!bundle.external_sources?.length&&
    !bundle.phase_result_source&&!bundle.repair_recheck_source&&!state.review_task&&!state.project_scope_sha256&&
    !state.identities?.registered_review_profile_sha256,"POST_REPLAY_PLAN_REVIEW_TASK_MISMATCH");
  requireThat(state.status==="PLANNED"&&state.stop_reason==="SCOPED_PLAN_ACCEPTED"&&capabilityFirst(state)&&
    operations.length<=256&&calls.length<=128&&new Set(operations.map(op=>op.id)).size===operations.length&&
    new Set(calls.map(call=>call.id)).size===calls.length&&
    operations.every(op=>["COMPLETED","REJECTED","CANCELLED"].includes(op.status))&&
    calls.every(call=>["COMPLETED","INVALID","FAILED","CANCELLED"].includes(call.status)),"POST_REPLAY_PLAN_REVIEW_NOT_SETTLED");
  validatePlanningAuthority(bundle.planning_contracts,product.product_id,bundle.catalog_commit);
  verifyCapabilitySource(product.product_id);
  if (state.planning_confirmation) validateConfirmation(bundle,state.planning_confirmation);

  const contract=saasPostReevaluationPlanning.contract, capability=contract.capability_ref;
  const cycle=state.review_cycle, draft=cycle?.draft, selection=currentSelection(bundle,state);
  requireThat(currentPlanReady(bundle,state)&&draft&&selection&&selection.capability_ref===capability&&draft.compiled===null&&
    draft.phase_plan&&cycle?.accepted_plan_ref===draft.ref,"POST_REPLAY_PLAN_REVIEW_SCOPE_MISMATCH");
  const find=(match:(row:PhaseReviewSnapshot["operations"][number])=>boolean)=>{
    const found=operations.filter(op=>op.status==="COMPLETED"&&match(op));
    requireThat(found.length===1,"POST_REPLAY_PLAN_REVIEW_OPERATION_MISMATCH");
    const op=found[0]!, proposal=parseReviewDecisionProposal(op.proposal);
    requireThat(op.proposal_id===proposal.proposal_id,"POST_REPLAY_PLAN_REVIEW_OPERATION_MISMATCH");
    return {op,proposal,origin:verifyPlanOrigin(proposal,calls,bundle,state,"POST_REPLAY_PLAN_REVIEW")};
  };
  const selected=find(op=>"selection:"+op.id===selection.ref), planned=find(op=>"plan:"+op.id===draft.ref);
  const accepted=find(op=>(op.proposal as {action_kind?:string})?.action_kind==="ACCEPT_PLAN");
  const basis=reviewPlanBasis(bundle,state), contractDigest=digest(contract);
  requireThat(selected.proposal.action_kind==="SELECT_CAPABILITY"&&planned.proposal.action_kind==="PLAN_DRAFT"&&
    accepted.proposal.action_kind==="ACCEPT_PLAN"&&digest(selected.proposal)===digest(selection.proposal)&&
    digest(planned.proposal)===digest(draft.proposal)&&selection.contract_digest===contractDigest&&
    selection.digest===digest({basis,selection:selected.proposal.payload.selection,contract_digest:contractDigest})&&
    selected.op.result?.status==="CAPABILITY_SELECTED"&&selected.op.result.selection_digest===selection.digest&&
    planned.op.result?.status==="BOUND_PLAN"&&accepted.op.result?.status==="PLAN_ACCEPTED_FOR_REVIEW"&&
    digest(accepted.proposal.payload)===digest({draft_ref:draft.ref,draft_digest:draft.digest})&&
    [planned,accepted].every(({op})=>op.result?.draft_ref===draft.ref&&op.result.draft_digest===draft.digest)&&
    selected.proposal.based_on_decision_revision<planned.proposal.based_on_decision_revision&&
    planned.proposal.based_on_decision_revision<accepted.proposal.based_on_decision_revision&&
    accepted.proposal.based_on_decision_revision<state.decision_basis_revision,"POST_REPLAY_PLAN_REVIEW_OPERATION_MISMATCH");

  const rebuilt=planningForBundle(bundle).compile(bundle,planned.proposal,state.planning_confirmation);
  const plan=rebuilt.phase_plan;
  requireThat(rebuilt.status==="BOUND_PLAN"&&plan&&plan.contract_digest===contractDigest&&plan.dispatch_qualified===false,
    "POST_REPLAY_PLAN_REVIEW_COMPILATION_MISMATCH");
  // JSONB 只保存可传输字段。草案原摘要与编译时对象核对，回执与同对象的 JSON 表示核对。
  const planOnWire=JSON.parse(JSON.stringify(plan)) as Json;
  requireThat([draft.phase_plan,planned.op.result?.compiled_phase_plan,accepted.op.result?.compiled_phase_plan]
      .every(value=>digest(value??null)===digest(planOnWire))&&
    [draft.planning_semantics,planned.op.result?.planning_semantics,accepted.op.result?.planning_semantics].every(value=>
      digest(value??null)===digest(rebuilt.planning_semantics??null))&&
    draft.digest===digest({basis,draft:planned.proposal.payload.draft,compiled:null,phase:plan,
      selection:{ref:selection.ref,digest:selection.digest}}),"POST_REPLAY_PLAN_REVIEW_COMPILATION_MISMATCH");
  const binding={...expected,product_binding:product,accepted_draft_digest:draft.digest,accepted_operation_id:accepted.op.id,
    origins:[selected.origin,planned.origin,accepted.origin],selected_after_stage:selected.proposal.payload.selection.after_stage_ref??null,plan:planOnWire};
  return {schema_version:1,status:"POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION",binding,binding_digest:digest(binding),
    execution_authorized:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}
