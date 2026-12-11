import {createHash} from "node:crypto";
import {digest,isSaasPhaseResultReviewProfile,mlSettlementFindingReviewProfile,phaseResultRequestId,validateBundle,validateConfirmation,validatePhaseResultBinding,
  validatePhaseResultParent,type Json,type ReleaseBundle,type PlanningConfirmation,
  type PhaseResultReviewProfile,type PhaseResultTaskBinding,type PhaseResultReviewBundle} from "@egap/verify-runtime/review-inputs";
import {RegisteredPhaseResults,type PhaseResultGrant} from "./phase-result-mcp.js";

const requireThat=(ok:unknown,code:string):void=>{if(!ok)throw new Error(code);};
const namespace=Buffer.from("3ddfcde29fd54aac96809b0f6ac2cf71","hex");

/**
 * 同一父规划、许可与验收类型只有一个结果审查 Run。默认 v1 命名保持兼容。
 * 额外类型只供版本化验收补充审查；同一类型不能通过换预算或模型重新消费。
 * 使用 UUID v5 的标准 SHA-1 命名算法；这里做稳定去重，不作密码签名。
 */
export function phaseResultRunId(parentRunId:string,permitId:string,profile?:PhaseResultReviewProfile):string {
  requireThat([parentRunId,permitId].every(v=>/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v)),"PHASE_TASK_IDENTITY_INVALID");
  requireThat(profile===undefined||isSaasPhaseResultReviewProfile(profile)||profile===mlSettlementFindingReviewProfile,
    "PHASE_TASK_PROFILE_INVALID");
  const identity=`phase-result-review.v1/${parentRunId}/${permitId}`+(profile?`/${profile}`:"");
  const bytes=createHash("sha1").update(namespace).update(identity).digest().subarray(0,16);
  bytes[6]=(bytes[6]!&0x0f)|0x50;bytes[8]=(bytes[8]!&0x3f)|0x80;
  const hex=bytes.toString("hex");return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/**
 * 受信启动器 → 原父包核对 → MCP 注册源的现场重验 → 新 review_request revision。
 * 不从磁盘报告或 Agent JSON 导入结果；registry.snapshot 已对原 QA/许可/ACL 重验。
 * 原业务要求、diff 和来源身份逐字保留；不继承父状态、旧 READ、预算或 PASS。
 */
export async function assemblePhaseResultTask(parent:unknown,grant:PhaseResultGrant,registry:RegisteredPhaseResults):Promise<PhaseResultReviewBundle> {
  const original=validateBundle(parent);
  requireThat(original.schema_version===2 && original.review_request && digest(original)===grant.parent_bundle_digest &&
    original.baseline_sha===grant.baseline_sha && original.candidate_sha===grant.candidate_sha &&
    grant.review_run_id===phaseResultRunId(grant.parent_run_id,grant.permit_id,grant.review_profile) && !("phase_result_source" in original) &&
    original.materials.every(m=>m.kind!=="CURRENT_PHASE_RESULT"),"PHASE_TASK_PARENT_BINDING_MISMATCH");
  const materials=await registry.snapshot(grant.review_run_id,{recoveryCallId:grant.recovery_call_id});
  requireThat(materials.length===4 && materials.every(m=>m.provenance.parent_bundle_digest===grant.parent_bundle_digest &&
    m.provenance.parent_run_id===grant.parent_run_id && m.provenance.permit_id===grant.permit_id &&
    m.provenance.evidence_digest===grant.evidence_digest),"PHASE_TASK_ORIGINAL_BINDING_MISMATCH");
  const binding:PhaseResultTaskBinding={schema_version:1,kind:"PAIRED_PHASE_RESULT_REVIEW",review_run_id:grant.review_run_id,
    parent_run_id:grant.parent_run_id,parent_bundle_digest:grant.parent_bundle_digest,permit_id:grant.permit_id,
    permit_binding_digest:grant.permit_binding_digest,plan_binding_digest:grant.plan_binding_digest,evidence_digest:grant.evidence_digest,
    baseline_sha:grant.baseline_sha,candidate_sha:grant.candidate_sha,
    materials:materials.map(m=>({material_ref:m.material_ref,sha256:m.sha256})),authority:"LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",
    ...(grant.review_profile?{review_profile:grant.review_profile}:{}),
    ...(grant.recovery_call_id?{recovery_call_id:grant.recovery_call_id}:{}),
    business_execution_authorized:false,inherits_parent_coverage:false,release_authorized:false};
  const request=original.review_request!;
  const next:PhaseResultReviewBundle={...original,
    review_request:{...request,request_id:phaseResultRequestId(request.request_id,grant.permit_id,grant.review_profile),
      revision:request.revision+1,predecessor_run_id:grant.parent_run_id},
    materials:[...original.materials,...materials.map(m=>({...m,
      // 兼容既有材料接口；该值绑定本次审查候选，不声称结果 JSON 是 Git 中的文件。
      // B/C 的实际执行版本始终在 provenance 及每侧原 QA 回执中单独给出。
      git_commit:grant.candidate_sha,path:`phase-evidence/${grant.evidence_digest}/${m.material_ref.split(":").at(-1)}.json`}))],
    phase_result_source:binding,current_candidate_coverage:[],evaluation_status:"NOT_RUN"};
  validateBundle(next);
  validatePhaseResultBinding(next);
  return next;
}

/**
 * 同一规则版本的本地续查校准声明。此方法只供受信启动器调用；不得从模型传入。
 * 公司批准不在此继承，原规则仍保留 PENDING/LOCAL_CALIBRATION。执行、修复与发布
 * 权限始终 false。Runtime.acceptRun 还会按新包重新验证本次声明。
 */
export function continueLocalPlanning(parent:ReleaseBundle,next:PhaseResultReviewBundle,confirmation:PlanningConfirmation):PlanningConfirmation {
  const prior=validateConfirmation(parent,confirmation);
  validatePhaseResultParent(parent,next);
  return validateConfirmation(next,{...prior,bundle_digest:digest(next),
    purpose:"本地配对结果续查；保留同一版本规则，仅授权有界读取和规划，不授权业务执行、修复或发布。"});
}

/** 只匹配完整、不可变材料清单。新旧摘要混配或额外原件都需要新的受信交接。 */
export async function authorizePhaseResultTask(bundle:PhaseResultReviewBundle,registry:RegisteredPhaseResults):Promise<Json> {
  validatePhaseResultBinding(bundle);
  const source=bundle.phase_result_source,materials=await registry.snapshot(source.review_run_id,{recoveryCallId:source.recovery_call_id});
  requireThat(source.review_run_id===phaseResultRunId(source.parent_run_id,source.permit_id,source.review_profile) &&
    source.schema_version===1 && source.kind==="PAIRED_PHASE_RESULT_REVIEW" && source.authority==="LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS" &&
    source.business_execution_authorized===false && source.inherits_parent_coverage===false && source.release_authorized===false &&
    source.baseline_sha===bundle.baseline_sha && source.candidate_sha===bundle.candidate_sha &&
    digest(materials.map(m=>({material_ref:m.material_ref,sha256:m.sha256})))===digest(source.materials) &&
    materials.every(m=>m.provenance.parent_run_id===source.parent_run_id && m.provenance.parent_bundle_digest===source.parent_bundle_digest &&
      m.provenance.evidence_digest===source.evidence_digest && m.provenance.permit_id===source.permit_id &&
      m.provenance.permit_binding_digest===source.permit_binding_digest && m.provenance.plan_binding_digest===source.plan_binding_digest &&
      m.provenance.baseline_sha===bundle.baseline_sha && m.provenance.candidate_sha===bundle.candidate_sha),"PHASE_TASK_MANIFEST_CHANGED");
  const actual=bundle.materials.filter(m=>m.kind==="CURRENT_PHASE_RESULT");
  requireThat(actual.length===materials.length && actual.every(m=>materials.some(original=>original.material_ref===m.material_ref &&
    original.sha256===m.sha256 && original.content===m.content)),"PHASE_TASK_MATERIAL_CHANGED");
  return {status:"REAUTHORIZED",source_ref:`phase-result:${source.evidence_digest}`,binding_digest:digest(source),
    evidence_digest:source.evidence_digest,reusable_authorization:false};
}
