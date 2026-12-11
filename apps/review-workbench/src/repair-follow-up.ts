import {digest,isSaasRepairRecheckResult,repairRecheckReadStatus,saasR6RecheckVerdict,type Json,type RepairRecheckReviewBundle,type RunState} from "@egap/verify-runtime/review-inputs";
import type {PhaseResultLease} from "./phase-result-launch-store.js";
import type {PhaseRepairBrief} from "./repair-brief.js";

type AuditSnapshot=Awaited<ReturnType<PhaseResultLease["auditSnapshot"]>>;
const unsettled=new Set(["RESERVED","QUEUED","DISPATCHED","UNKNOWN"]);
const hash=/^[a-f0-9]{64}$/;
function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}
function record(value:unknown):value is Json {return value!==null&&typeof value==="object"&&!Array.isArray(value);}

/** SaaS 重评只把原义务的同一主组和对照交给编码器，保留素材引用而省略客户和 Job 标识。 */
function saasObservation(qa:Json,side:"baseline"|"candidate",prior:PhaseRepairBrief) {
  const observation=qa.observation;
  const actual=record(observation)?observation.actual:undefined;
  requireThat(record(actual)&&actual.main===(side==="baseline")&&actual.control===true&&
    Array.isArray(qa.incomplete_cases)&&qa.incomplete_cases.length===0,
    "REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
  const main=prior.recheck.main_case,control=prior.recheck.control_case;
  requireThat(typeof main==="string"&&typeof control==="string"&&main!==control&&
    [main,control].every(name=>name==="post_claim_usage"||name==="late_usage"),"REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
  return {main:{case_name:main,new_job_created:actual.main},control:{case_name:control,new_job_created:actual.control}};
}

/**
 * 复验审计 → 荐议下一次独立审阅。来源已经重验真实 Git 树和已关闭的原许可。
 * 只把当前 C1 的独立反例提给人看。原结论、未知模型消耗及 C0 的 Finding 都继续留在原账本。
 * 返回内容只用于人工评审，不能安装为已有 C0 批准、调用 Codex 或签发 C2 实验许可。
 */
export function buildRepairFollowUpDraft(task:RepairRecheckReviewBundle,prior:PhaseRepairBrief,
  state:RunState,snapshot:Pick<AuditSnapshot,"calls"|"operations">,sourceProof:unknown) {
  const source=task.repair_recheck_source,recheck=repairRecheckReadStatus(task,state);
  const saas=isSaasRepairRecheckResult(source.schema_version);
  const originalSaas=prior.recheck.source_result_protocol==="saas-reevaluation-admission-v1"&&prior.finding.requirement_ref==="R6";
  const supported=saas?originalSaas&&recheck.business_verdict===saasR6RecheckVerdict.needsReview:
    source.schema_version===3&&!originalSaas&&recheck.business_verdict==="SCOPED_RECOVERY_REGRESSION";
  requireThat(supported&&recheck.status==="REPAIR_RECHECK_READ_COMPLETE"&&
    source.original_finding_run_id===prior.review_run_id&&source.finding_ref===prior.finding.ref&&
    source.requirement_ref===prior.finding.requirement_ref&&source.obligation_ref===prior.finding.obligation_ref&&
    digest(source.baseline)===digest(prior.source.baseline)&&
    (source.schema_version===7&&source.follow_up||digest(source.repair_input)===digest(prior.source.candidate)),
    "REPAIR_RECHECK_FOLLOWUP_INDEPENDENT_REGRESSION_REQUIRED");
  requireThat(snapshot.operations.every(op=>!unsettled.has(op.status))&&
    snapshot.calls.every(call=>call.status==="UNKNOWN"||!unsettled.has(call.status)),
    "REPAIR_RECHECK_FOLLOWUP_ACTIONS_NOT_SETTLED");
  const unknown=snapshot.calls.filter(call=>call.status==="UNKNOWN");
  // 此处容许经证明的模型响应超时供人员阅读业务事实。模型 POST 是否完成计费仍未知。
  // 任何工具动作未知、授权丢失或其他模型错误继续拦截草案。
  const timedOut=!saas&&state.status==="BLOCKED"&&state.stop_reason==="MODEL_EXECUTION_UNCERTAIN"&&unknown.length>0&&
    unknown.every(call=>!call.applied&&call.error_code==="MODEL_EXECUTION_UNCERTAIN"&&
      call.transport_phase==="AWAITING_RESPONSE_HEADERS"&&call.transport_failure==="MODEL_TRANSPORT_TIMEOUT");
  requireThat(state.status==="STOPPED"&&!unknown.length||timedOut,"REPAIR_RECHECK_FOLLOWUP_REVIEW_UNSETTLED");
  requireThat(record(sourceProof)&&sourceProof.status==="LOCAL_FOLLOWUP_SOURCE_REVALIDATED"&&sourceProof.schema_version===1&&
    sourceProof.experiment_run_id===source.experiment_run_id&&sourceProof.permit_id===source.permit_id&&
    sourceProof.evidence_digest===source.evidence_digest&&sourceProof.subject_digest===source.subject_digest&&
    digest(sourceProof.candidate??null)===digest(source.candidate)&&sourceProof.repair_authorized===false&&sourceProof.release_authorized===false&&
    typeof sourceProof.source_path==="string"&&prior.proposed_source_paths.some(row=>row.path===sourceProof.source_path)&&
    typeof sourceProof.source_sha256==="string"&&hash.test(sourceProof.source_sha256),"REPAIR_RECHECK_FOLLOWUP_SOURCE_MISMATCH");
  const change=task.changes.length===1?task.changes[0]:undefined;
  const delta=task.materials.find(item=>item.kind==="UNTRUSTED_DIFF"&&item.material_ref===change?.diff_material_ref);
  requireThat(delta?.git_commit===source.candidate.commit&&delta.source_path===sourceProof.source_path,
    "REPAIR_RECHECK_FOLLOWUP_DIFF_REQUIRED");
  const observations=Object.fromEntries((["baseline","candidate"] as const).map(side=>{
    const ref=source.materials.find(entry=>entry.material_ref.endsWith(":"+side+"-qa"));
    const material=task.materials.find(item=>item.material_ref===ref?.material_ref&&item.sha256===ref?.sha256);
    requireThat(material,"REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
    const qa:unknown=JSON.parse(material.content);
    requireThat(record(qa),"REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
    if(saas)return [side,saasObservation(qa,side,prior)] as const;
    requireThat(record(qa.observation)&&record(qa.observation.facts),"REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
    const {recovered_same_job,original_entry_pending,original_job_status,fresh_done,observed_seconds_after_loss}=qa.observation.facts;
    requireThat(typeof recovered_same_job==="boolean"&&typeof original_entry_pending==="boolean"&&typeof original_job_status==="string"&&
      typeof fresh_done==="boolean"&&typeof observed_seconds_after_loss==="number"&&Number.isFinite(observed_seconds_after_loss),
      "REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
    return [side,{recovered_same_job,original_entry_pending,original_job_status,fresh_done,observed_seconds_after_loss}] as const;
  }));
  const body={schema_version:1,kind:"PROPOSED_FOLLOWUP_REPAIR",authority:"LOCAL_INDEPENDENT_RECHECK",
    review_run_id:source.review_run_id,review_bundle_digest:digest(task),original_finding_run_id:prior.review_run_id,
    source_finding_ref:source.finding_ref,original_repair_brief_digest:prior.brief_digest,
    project:prior.project,source:{...prior.source,candidate:{...source.candidate}},previous_repair_input:{...source.repair_input},
    proposed_source_paths:[{path:sourceProof.source_path,candidate_sha256:sourceProof.source_sha256,
      diff_material_ref:delta.material_ref,diff_sha256:delta.sha256}] as const,
    recurrence:{requirement_ref:source.requirement_ref,obligation_ref:source.obligation_ref,verdict:recheck.business_verdict,
      experiment_run_id:source.experiment_run_id,permit_id:source.permit_id,evidence_digest:source.evidence_digest,
      subject_digest:source.subject_digest,observations,evidence:source.materials,root_cause:"NOT_ESTABLISHED"},
    retained_recheck:prior.recheck,model_review_status:state.status,model_unknown_calls:unknown.length,
    model_reconciliation_required:!!unknown.length,authorization_status:"PENDING_REVIEW",
    repair_authorized:false,final_eligible:false,release_authorized:false};
  const fingerprint=digest(body);
  return {...body,brief_ref:"repair-followup:"+fingerprint,brief_digest:fingerprint};
}

type RepairFollowUpDraft=ReturnType<typeof buildRepairFollowUpDraft>;
type FollowUpBasis=Pick<RepairFollowUpDraft,"brief_ref"|"brief_digest"|"previous_repair_input"|"recurrence"|
  "model_review_status"|"model_unknown_calls"|"model_reconciliation_required">;
export type LocalRepairBrief=PhaseRepairBrief & {readonly follow_up?:FollowUpBasis};

/** 授权对象继续使用同一个领域协议。新范围的审批身份来自 C1 审查，而非原 C0 的批准。 */
export function followUpApprovalBrief(prior:PhaseRepairBrief,draft:RepairFollowUpDraft):LocalRepairBrief {
  const {brief_ref:_ref,brief_digest:_digest,...initial}=prior;
  const {brief_ref,brief_digest,previous_repair_input,recurrence,model_review_status,model_unknown_calls,model_reconciliation_required}=draft;
  const {baseline,candidate}=recurrence.observations;
  const observed=(side:typeof baseline)=>side&&("main" in side?side.main.new_job_created:side.recovered_same_job);
  requireThat(observed(baseline)===true&&observed(candidate)===false,"REPAIR_RECHECK_FOLLOWUP_QA_REQUIRED");
  const body={...initial,review_run_id:draft.review_run_id,review_bundle_digest:draft.review_bundle_digest,source:draft.source,
    proposed_source_paths:draft.proposed_source_paths,
    finding:{...prior.finding,observed:{baseline:true,candidate:false}},
    follow_up:{brief_ref,brief_digest,previous_repair_input,recurrence,model_review_status,model_unknown_calls,model_reconciliation_required}};
  const fingerprint=digest(body);
  return {...body,brief_ref:"repair-brief:"+fingerprint,brief_digest:fingerprint};
}
