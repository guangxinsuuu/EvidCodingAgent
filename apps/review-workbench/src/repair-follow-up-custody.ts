import pg from "pg";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {digest,saasR6RecheckVerdict,type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {assertRepairProvider,localRepairReservation,repairApprovalId,type RepairReviewObject,
  validateRepairDispatchReceipt} from "./repair-approvals.js";
import {readSealedRepairCandidate} from "./repair-candidate.js";
import {retainedRepairObligation} from "./repair-recheck.js";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const r6SourcePath="src/genai_support/integrations/persistence.py";
export const saasFollowUpTicket="LOCAL_LIVE_CODEX_SAAS_R6_FOLLOW_UP";
function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}

/**
 * C2 原生实验准入 → 只读工作台账本 → 确切人员决定、派发记录和候选回执。
 * 复验票只是引用。这里使用与审批 Worker 相同的摘要及尝试计算，避免跨语言重定义。
 * 旧批准在请求派发后撤回仍保留历史回执。只有该回执可以证明本次已封存的候选。
 */
export async function verifyFollowUpCustody(filename:string) {
  const ticket=JSON.parse((await readPhasePrivateFile(filename,65536)).toString("utf8"));
  const subject=ticket?.subject,saas=ticket?.classification===saasFollowUpTicket;
  requireThat((saas||ticket?.classification==="LOCAL_LIVE_CODEX_CALIBRATION_FOLLOW_UP")&&subject?.schema_version===2&&
    typeof ticket.workbench_dsn_file==="string"&&ticket.subject_digest===digest(subject)&&
    typeof subject.reviewed_object_digest==="string"&&repairApprovalId.test(subject.reviewed_object_digest)&&
    typeof subject.attempt_id==="string"&&uuid.test(subject.attempt_id)&&
    typeof subject.dispatch_id==="string"&&uuid.test(subject.dispatch_id)&&
    typeof subject.original_review_run_id==="string"&&uuid.test(subject.original_review_run_id),
    "REPAIR_FOLLOWUP_CUSTODY_TICKET_INVALID");
  const databaseUrl=(await readPhasePrivateFile(ticket.workbench_dsn_file,16384)).toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const client=new pg.Client({connectionString:databaseUrl,connectionTimeoutMillis:2500,query_timeout:4000,
    statement_timeout:3500,application_name:"egap_repair_followup_custody"});
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const row=(await client.query<{reviewed_object:RepairReviewObject;decision:Json;revocation:Json|null;dispatch_at:Date;
      input_digest:string;receipt:unknown;receipt_digest:string}>(`
      SELECT a.reviewed_object,a.decision,a.revocation,t.dispatch_at,t.input_digest,o.receipt,o.receipt_digest
        FROM egap_repair_reviews.approvals a
        JOIN egap_repair_reviews.attempts t ON t.approval_id=a.id
        JOIN egap_repair_reviews.outcomes o ON o.attempt_id=t.id AND o.dispatch_id=t.dispatch_id
       WHERE a.id=$1 AND a.review_run_id=$2 AND t.id=$3 AND t.dispatch_id=$4 AND t.state='DISPATCH_ADMITTED'
    `,[subject.reviewed_object_digest,subject.original_review_run_id,subject.attempt_id,subject.dispatch_id])).rows[0];
    requireThat(row&&digest(row.reviewed_object)===subject.reviewed_object_digest&&
      digest(row.receipt)===row.receipt_digest,"REPAIR_FOLLOWUP_CUSTODY_NOT_FOUND");
    const {reviewed_object:review,decision,revocation,dispatch_at:sent,receipt}=row;
    const reservation=localRepairReservation(review);
    const dispatched=sent.getTime(),approved=Date.parse(String(decision?.recorded_at));
    requireThat(reservation.attempt_id===subject.attempt_id&&reservation.payload_digest===row.input_digest&&
      decision?.decision==="APPROVED"&&decision.actor_ref===review.approver_actor_id&&
      approved<=dispatched&&dispatched<Date.parse(String(decision.expires_at))&&
      (!revocation||Date.parse(String(revocation.recorded_at))>=dispatched),"REPAIR_FOLLOWUP_CUSTODY_APPROVAL_INVALID");
    const brief=review.brief,followUp=brief.follow_up,source=subject.source;
    requireThat(followUp&&brief.review_run_id===subject.original_review_run_id&&
      brief.review_bundle_digest===subject.prior_recheck?.review_bundle_digest&&
      followUp.brief_digest===subject.prior_recheck?.follow_up_brief_digest&&
      followUp.recurrence.evidence_digest===subject.prior_recheck?.evidence_digest&&
      digest(brief.project)===digest(subject.project??null)&&
      digest(brief.source.baseline)===digest(source?.comparison_baseline??null)&&
      digest(brief.source.candidate)===digest(source?.repair_input??null)&&Array.isArray(source.changed_paths)&&
      source.changed_paths.length&&source.changed_paths.every((changed:unknown)=>typeof changed==="string"&&review.allowed_paths.includes(changed)),
      "REPAIR_FOLLOWUP_CUSTODY_SCOPE_CONFLICT");
    if(saas) {
      const {recurrence,previous_repair_input}=followUp;
      // 源码审批对应 C1 的特定失败。不能把原 C0 批准、其他 C1 实验或校准协议升级为 C2 授权。
      requireThat(brief.source.product_id==="evid-support"&&brief.finding.requirement_ref==="R6"&&
        brief.recheck.source_result_protocol==="saas-reevaluation-admission-v1"&&recurrence.verdict===saasR6RecheckVerdict.needsReview&&
        followUp.model_reconciliation_required===false&&subject.kind==="LOCAL_REPAIR_RECHECK_SOURCE"&&subject.provider_mode==="live"&&
        digest(retainedRepairObligation(brief))===digest(subject.retained_obligation??null)&&
        digest(source.changed_paths)===digest([r6SourcePath])&&digest(review.allowed_paths)===digest([r6SourcePath])&&
        ticket.prior_recheck_permit_id===recurrence.permit_id&&
        [ticket.prior_recheck_ticket_file,ticket.prior_recheck_result_config_file,ticket.prior_recheck_worker_config_file]
          .every(value=>typeof value==="string"&&path.isAbsolute(value))&&
        digest(subject.prior_recheck)===digest({review_bundle_digest:brief.review_bundle_digest,
          follow_up_brief_digest:followUp.brief_digest,evidence_digest:recurrence.evidence_digest,subject_digest:recurrence.subject_digest,
          permit_id:recurrence.permit_id,experiment_run_id:recurrence.experiment_run_id,previous_repair_input}),
        "REPAIR_FOLLOWUP_CUSTODY_SCOPE_CONFLICT");
    }
    validateRepairDispatchReceipt(receipt);
    assertRepairProvider(review,receipt.provider);
    const proposal=receipt.result;
    requireThat(receipt.provider.execution_mode==="live"&&proposal.status==="CANDIDATE_PROPOSED"&&
      proposal.candidate_commit===source.candidate?.commit&&proposal.candidate_tree===source.candidate?.tree&&
      proposal.candidate_digest===source.candidate_digest,"REPAIR_FOLLOWUP_CUSTODY_CANDIDATE_CONFLICT");
    if(saas) {
      const {manifest}=await readSealedRepairCandidate(path.dirname(filename),proposal,{attempt_id:subject.attempt_id,
        dispatch_id:subject.dispatch_id,reviewed_object_digest:subject.reviewed_object_digest});
      requireThat(Array.isArray(manifest.changed)&&manifest.changed.length===1&&manifest.changed[0]?.path===r6SourcePath,
        "REPAIR_FOLLOWUP_CUSTODY_CANDIDATE_CONFLICT");
    }
    return {status:"REPAIR_FOLLOWUP_CUSTODY_VERIFIED",subject_digest:ticket.subject_digest,release_authorized:false};
  } finally { await client.end(); }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void verifyFollowUpCustody(process.argv[2]!).then(value=>process.stdout.write(JSON.stringify(value)+"\n")).catch(error=>{
    const code=error instanceof Error&&/^REPAIR_FOLLOWUP_CUSTODY_[A-Z_]+$/.test(error.message)?error.message:"REPAIR_FOLLOWUP_CUSTODY_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"REPAIR_FOLLOWUP_CUSTODY_UNVERIFIED",code})+"\n");process.exitCode=1;
  });
}
