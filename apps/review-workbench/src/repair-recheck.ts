import path from "node:path";
import {digest} from "@egap/verify-runtime/review-inputs";
import {localRepairReservation,type RepairApprovalStore} from "./repair-approvals.js";
import {importRepairCandidate} from "./repair-candidate.js";
import type {PhaseRepairBrief} from "./repair-brief.js";

/** 封存和只读对账使用同一份义务投影，C1 仍须保留 C0 的主实验与对照。 */
export function retainedRepairObligation(brief:Pick<PhaseRepairBrief,"finding"|"recheck">) {
  const result=brief.recheck;
  return {finding_ref:brief.finding.ref,basis_digest:brief.finding.basis_digest,requirement_ref:brief.finding.requirement_ref,
    obligation_ref:brief.finding.obligation_ref,original_plan_binding_digest:result.original_plan_binding_digest,
    original_evidence_digest:result.evidence_digest,
    ...(result.source_result_protocol?{source_result_protocol:result.source_result_protocol}:{}),
    ...(result.settlement_witness_digest?{settlement_witness_digest:result.settlement_witness_digest}:{}),
    ...(result.admission_witness_digest?{admission_witness_digest:result.admission_witness_digest}:{}),
    acceptance_assertion:result.acceptance_assertion,observation_field:result.observation_field,
    expected_value:result.expected_value,main_case:result.main_case,control_case:result.control_case};
}

/**
 * 独立复验入口。数据库里真实结算的派发 → 封存 C1 → 新 Git 对象库与反例绑定。
 * 只创建只读的候选输入，不复用旧 Run 的覆盖，也不签发实验或发布许可。
 */
export async function prepareLocalRepairRecheck(store:RepairApprovalStore,approvalId:string,artifactRoot:string,recheckRoot:string) {
  const review=store.executionObject(approvalId);
  const request=localRepairReservation(review);
  const settled=await store.settledDispatch(request);
  if(settled?.receipt.result.status!=="CANDIDATE_PROPOSED")throw new Error("REPAIR_RECHECK_CANDIDATE_REQUIRED");
  const binding={attempt_id:request.attempt_id,dispatch_id:settled.dispatch_id,reviewed_object_digest:request.reviewed_object_digest};
  const imported=await importRepairCandidate(recheckRoot,path.join(artifactRoot,request.attempt_id),review,settled.receipt.result,binding);
  const brief=review.brief;
  const subject={schema_version:brief.follow_up?2:1,kind:"LOCAL_REPAIR_RECHECK_SOURCE",...binding,project:brief.project,
    source:imported.source,provider_mode:settled.receipt.provider.execution_mode,original_review_run_id:brief.review_run_id,
    ...(brief.authority==="GITHUB_SCOPED_VERIFICATION"?{github_origin:brief.github_origin,original_plan_run_id:brief.original_plan_run_id}:{}),
    ...(brief.follow_up?{prior_recheck:{review_bundle_digest:brief.review_bundle_digest,
      follow_up_brief_digest:brief.follow_up.brief_digest,
      evidence_digest:brief.follow_up.recurrence.evidence_digest,subject_digest:brief.follow_up.recurrence.subject_digest,
      permit_id:brief.follow_up.recurrence.permit_id,experiment_run_id:brief.follow_up.recurrence.experiment_run_id,
      previous_repair_input:brief.follow_up.previous_repair_input}}:{}),
    retained_obligation:retainedRepairObligation(brief),
    current_candidate_coverage:[],execution_authorized:false,final_eligible:false,release_authorized:false} as const;
  // 新运行由独立准入创建和去重。内容摘要跨同一尝试的重复导入稳定。
  return {...imported,subject,subject_digest:digest(subject)};
}
