import type {PoolClient} from "pg";
import {digest,requireThat,type Json,type ReleaseBundle,type EvidenceReadPort,type RunState} from "./types.js";

export const saasAdmissionReviewProfile = "saas-reevaluation-admission-v1" as const;
export const saasAdmissionClosureProfile = "saas-reevaluation-admission-closure-v1" as const;
export const saasAdmissionRecoveryProfile = "saas-reevaluation-admission-recovery-v1" as const;
export const saasWordingReviewProfile = "saas-wording-review-v1" as const;
export const mlSettlementFindingReviewProfile = "ml-settlement-finding-v2" as const;
export type SaasAdmissionRecoveryReason = "MODEL_RECONCILIATION_UNAVAILABLE" | "MODEL_EXECUTION_UNCERTAIN";
type SaasAdmissionFollowupProfile = typeof saasAdmissionClosureProfile | typeof saasAdmissionRecoveryProfile;
type SaasAdmissionProfile = typeof saasAdmissionReviewProfile | SaasAdmissionFollowupProfile;
type SaasPhaseResultProfile = SaasAdmissionProfile | typeof saasWordingReviewProfile;
export type PhaseResultReviewProfile = SaasPhaseResultProfile | typeof mlSettlementFindingReviewProfile;
export const isSaasAdmissionFollowupProfile=(profile:unknown):profile is SaasAdmissionFollowupProfile=>
  profile===saasAdmissionClosureProfile||profile===saasAdmissionRecoveryProfile;
export const isSaasAdmissionProfile=(profile:unknown):profile is SaasAdmissionProfile=>
  profile===saasAdmissionReviewProfile||isSaasAdmissionFollowupProfile(profile);
export const isSaasPhaseResultReviewProfile=(profile:unknown):profile is SaasPhaseResultProfile=>
  isSaasAdmissionProfile(profile)||profile===saasWordingReviewProfile;

export interface PhaseResultTaskBinding {
  schema_version:1;kind:"PAIRED_PHASE_RESULT_REVIEW";
  review_run_id:string;parent_run_id:string;parent_bundle_digest:string;
  permit_id:string;permit_binding_digest:string;plan_binding_digest:string;evidence_digest:string;
  baseline_sha:string;candidate_sha:string;materials:{material_ref:string;sha256:string}[];
  authority:"LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS";
  business_execution_authorized:false;inherits_parent_coverage:false;release_authorized:false;
  review_profile?:PhaseResultReviewProfile;
  recovery_call_id?:string;
}
export type PhaseResultReviewBundle=ReleaseBundle & {phase_result_source:PhaseResultTaskBinding};
/** 仅受信启动器可注入；模型不能提供 endpoint/token、结果原件或授权回执。 */
export interface PhaseResultSourcePort extends EvidenceReadPort {
  readonly identity:Json;
  authorize(bundle:PhaseResultReviewBundle):Promise<Json>;
}
const uuid=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const hash=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const record=(v:unknown):v is Json=>v!==null&&typeof v==="object"&&!Array.isArray(v);

/** 一次指定验收版本的补充审查使用同一许可的独立任务身份。模型、种子与预算不进入键。 */
export function phaseResultRequestId(parentRequestId:string,permitId:string,profile?:PhaseResultReviewProfile):string {
  return profile ? "phase-result-review:"+digest({parentRequestId,permitId,profile}) : parentRequestId;
}

/** 纯结构门禁；来源真实权限与原 QA 完成事实仍由 PhaseResultSourcePort 现场核验。 */
export function validatePhaseResultBinding(bundle:ReleaseBundle):void {
  const source=(bundle as ReleaseBundle & {phase_result_source?:unknown}).phase_result_source;
  const materials=bundle.materials.filter(m=>m.kind==="CURRENT_PHASE_RESULT");
  if(source===undefined) {
    requireThat(materials.length===0,"PHASE_RESULT_SOURCE_REQUIRED",400);return;
  }
  const keys=["schema_version","kind","review_run_id","parent_run_id","parent_bundle_digest","permit_id","permit_binding_digest",
    "plan_binding_digest","evidence_digest","baseline_sha","candidate_sha","materials","authority","business_execution_authorized",
    "inherits_parent_coverage","release_authorized"];
  const product=bundle.product_binding?.product_id;
  if(record(source)&&(isSaasPhaseResultReviewProfile(source.review_profile)&&product==="evid-support"||
      source.review_profile===mlSettlementFindingReviewProfile&&product==="ml-inference"))
    keys.push("review_profile");
  const recovery=record(source)&&source.review_profile===saasAdmissionRecoveryProfile;
  if(recovery)keys.push("recovery_call_id");
  requireThat(record(source)&&Object.keys(source).length===keys.length&&keys.every(key=>Object.hasOwn(source,key))&&
    (!recovery||uuid(source.recovery_call_id))&&
    source.schema_version===1&&source.kind==="PAIRED_PHASE_RESULT_REVIEW"&&bundle.schema_version===2&&
    [source.review_run_id,source.parent_run_id,source.permit_id].every(uuid)&&source.review_run_id!==source.parent_run_id&&
    [source.parent_bundle_digest,source.permit_binding_digest,source.plan_binding_digest,source.evidence_digest].every(hash)&&
    source.baseline_sha===bundle.baseline_sha&&source.candidate_sha===bundle.candidate_sha&&
    source.authority==="LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS"&&source.business_execution_authorized===false&&
    source.inherits_parent_coverage===false&&source.release_authorized===false&&
    bundle.review_request?.predecessor_run_id===source.parent_run_id&&Array.isArray(source.materials)&&source.materials.length===4,
    "PHASE_RESULT_BINDING_INVALID",400);
  const suffixes=["comparison","plan","baseline-qa","candidate-qa"];
  const declared=source.materials as unknown[];
  requireThat(materials.length===4&&declared.every((entry,index)=>record(entry)&&Object.keys(entry).length===2&&
    entry.material_ref===`phase-result:${source.evidence_digest}:${suffixes[index]}`&&hash(entry.sha256)&&
    materials.filter(m=>m.material_ref===entry.material_ref&&m.sha256===entry.sha256).length===1),"PHASE_RESULT_MANIFEST_INVALID",400);
}

export function phaseResultBinding(bundle:ReleaseBundle):PhaseResultTaskBinding|undefined {
  return (bundle as ReleaseBundle & {phase_result_source?:PhaseResultTaskBinding}).phase_result_source;
}

/** 工作台启动与 Runtime 登记均复核旧 Run 和新任务之间的准确原件。 */
export function validateSaasAdmissionFollowupPredecessor(previous:ReleaseBundle,state:RunState,next:ReleaseBundle,
  recoveryReason:SaasAdmissionRecoveryReason="MODEL_RECONCILIATION_UNAVAILABLE"):void {
  const prior=previous.phase_result_source,current=next.phase_result_source;
  const recovery=current?.review_profile===saasAdmissionRecoveryProfile;
  requireThat(prior?.review_profile===saasAdmissionReviewProfile&&isSaasAdmissionFollowupProfile(current?.review_profile)&&current&&
    prior.review_run_id===state.run_id&&prior.review_run_id!==current.review_run_id&&
    !state.review_cycle?.registered_finding_ref&&
    (recovery ? state.status==="BLOCKED"&&state.stop_reason===recoveryReason :
      state.status==="STOPPED"&&state.stop_reason==="NO_PROGRESS_LIMIT"&&
      state.latest_feedback?.status==="CACHE_REUSED"&&state.no_progress>=state.limits.no_progress),
    recovery?"PHASE_WORKER_ADMISSION_RECOVERY_NOT_APPLICABLE":"PHASE_WORKER_ADMISSION_CLOSURE_NOT_APPLICABLE");
  const exactOriginals=({review_run_id:_id,review_profile:_profile,recovery_call_id:_call,...proof}:PhaseResultTaskBinding)=>digest(proof);
  requireThat(exactOriginals(prior)===exactOriginals(current),
    recovery?"PHASE_WORKER_ADMISSION_RECOVERY_SOURCE_CHANGED":"PHASE_WORKER_ADMISSION_CLOSURE_SOURCE_CHANGED");
}

/** 历史补评入口仍只接受已耗尽停滞额度的 Run。 */
export function validateSaasAdmissionClosurePredecessor(previous:ReleaseBundle,state:RunState,next:ReleaseBundle):void {
  requireThat(next.phase_result_source?.review_profile===saasAdmissionClosureProfile,
    "PHASE_WORKER_ADMISSION_CLOSURE_NOT_APPLICABLE");
  validateSaasAdmissionFollowupPredecessor(previous,state,next);
}

/**
 * 仅受信 Worker 启动和 Runtime 登记可检查恢复窗口。原调用按原 ID 保留 UNKNOWN，
 * 已收到回复或还有其他在途动作时停止。GitHub 操作员也可从确定已耗尽客户端期限、
 * 未收到响应头的调用发起新调查。原费用仍未知，Runtime 在新 Run 登记事务锁定原行。
 */
export async function requireUnresolvedSaasModelCall(client:Pick<PoolClient,"query">,runId:string,callId:string,
  reason:SaasAdmissionRecoveryReason="MODEL_RECONCILIATION_UNAVAILABLE"):Promise<void> {
  requireThat(uuid(runId)&&uuid(callId),"PHASE_WORKER_ADMISSION_RECOVERY_CALL_REQUIRED");
  const result=await client.query(`
    SELECT c.id FROM verify_runtime.calls c
      JOIN verify_runtime.outbox o ON o.id=c.id AND o.run_id=c.run_id
     WHERE c.run_id=$1 AND c.id=$2 AND c.status='UNKNOWN'
       AND c.error_code=$3 AND c.deadline<=now()
       AND NOT c.applied AND c.raw_response IS NULL AND c.proposal IS NULL
       AND c.usage IS NULL
       AND (c.error_code='MODEL_RECONCILIATION_UNAVAILABLE' AND c.transport_observation IS NULL
         OR c.error_code='MODEL_EXECUTION_UNCERTAIN' AND c.transport_observation @> $4::jsonb
           AND jsonb_typeof(c.transport_observation->'dispatch_started_elapsed_ms')='number')
       AND o.kind='MODEL' AND o.status='UNKNOWN'
       AND EXISTS (SELECT 1 FROM verify_runtime.events e WHERE e.run_id=c.run_id
         AND e.kind='MODEL_UNKNOWN' AND e.payload->>'model_call_id'=c.id::text
         AND e.payload->>'reason'=c.error_code)
       AND NOT EXISTS (SELECT 1 FROM verify_runtime.calls other WHERE other.run_id=c.run_id
         AND other.id<>c.id AND (other.status IN ('RESERVED','DISPATCHED','UNKNOWN')
           OR (other.status='COMPLETED' AND NOT other.applied)))
       AND NOT EXISTS (SELECT 1 FROM verify_runtime.operations op WHERE op.run_id=c.run_id
         AND op.status IN ('QUEUED','DISPATCHED','UNKNOWN'))
     FOR SHARE OF c,o
  `,[runId,callId,reason,{schema_version:1,clock_basis:"CLIENT_MONOTONIC_ELAPSED_MS",
    outcome:"FAILED",phase:"AWAITING_RESPONSE_HEADERS",failure_code:"MODEL_TRANSPORT_TIMEOUT",
    response_bytes_received:0,http_status:null,response_headers_elapsed_ms:null,first_body_byte_elapsed_ms:null}]);
  requireThat(result.rowCount===1,"PHASE_WORKER_ADMISSION_RECOVERY_CALL_UNAVAILABLE",409);
}

/**
 * 从续查任务移除四份新原件并恢复原修订后，必须重建准确的父 Bundle。
 * 仅核对父摘要声明不足以保证续查未更换合同、来源 ACL、请求范围或候选。
 */
export function validatePhaseResultParent(parent:ReleaseBundle,next:PhaseResultReviewBundle):void {
  const {phase_result_source:source,...rest}=next;
  requireThat(parent.review_request&&next.review_request&&!parent.phase_result_source&&
    next.review_request.request_id===phaseResultRequestId(parent.review_request.request_id,source.permit_id,source.review_profile)&&
    next.review_request.revision===parent.review_request.revision+1&&
    next.review_request.predecessor_run_id===source.parent_run_id,"PHASE_TASK_RULE_SCOPE_CHANGED",409);
  const restored={...rest,materials:next.materials.filter(m=>m.kind!=="CURRENT_PHASE_RESULT"),
    review_request:{...next.review_request,request_id:parent.review_request.request_id,revision:parent.review_request.revision,
      predecessor_run_id:parent.review_request.predecessor_run_id}};
  const parentDigest=digest(parent);
  requireThat(parentDigest===source.parent_bundle_digest&&digest(restored)===parentDigest,"PHASE_TASK_RULE_SCOPE_CHANGED",409);
}

/** 新 Run 必须实际读取原配对材料；父 Run 的 READ、未知回执或内存拷贝不能充数。 */
export function phaseResultReadStatus(bundle:ReleaseBundle,state:RunState):Json {
  const source=phaseResultBinding(bundle);
  if(!source)return {status:"NO_PHASE_RESULT_SOURCE",unread_material_refs:[]};
  const unread=source.materials.flatMap(item=>{
    const material=bundle.materials.find(m=>m.material_ref===item.material_ref&&m.sha256===item.sha256);
    let through=0;
    for(const receipt of state.read_receipts.filter(r=>r.status==="COMPLETED"&&r.transport==="MCP_PHASE_RESULT"&&
      r.material_ref===item.material_ref&&r.source_sha256===item.sha256&&r.candidate_epoch===state.candidate_epoch)
      .sort((a,b)=>Number(a.start_line)-Number(b.start_line))) {
      if(Number(receipt.start_line)>through+1)break;
      through=Math.max(through,Number(receipt.end_line));
    }
    return material&&through>=material.content.split("\n").length ? [] : [item.material_ref];
  });
  return {status:unread.length ? "PAIRED_RESULTS_READ_REQUIRED" : "PAIRED_RESULTS_READ_COMPLETE",unread_material_refs:unread,
    ...(source.review_profile===saasWordingReviewProfile?{purpose:"WORDING_ORIGINAL_LINKS",
      review_scope:"Compare provider draft, stored draft and delivered note links. QA wording flags are review items. Record remaining semantic questions for a reviewer."}:{}),
    proves_full_business_correctness:false,final_eligible:false};
}
