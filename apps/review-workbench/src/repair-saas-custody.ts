import path from "node:path";
import {pathToFileURL} from "node:url";
import pg from "pg";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {assertRepairProvider,localRepairReservation,repairApprovalId,validateRepairDispatchReceipt,
  type RepairReviewObject} from "./repair-approvals.js";
import {readSealedRepairCandidate} from "./repair-candidate.js";
import {retainedRepairObligation} from "./repair-recheck.js";

const pathInScope="src/genai_support/integrations/persistence.py";
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function requireThat(value:unknown,code:string):asserts value{if(!value)throw new Error(code);}

/**
 * 独立 SaaS 复验入口核对真实审批、派发、封存 Git 包及限定 R6 原义务。
 * 只使用一致性只读快照，重算 ticket 摘要也无法把其他提交冒充已结算候选。
 */
export async function verifySaasRepairCustody(filename:string) {
  const ticket=JSON.parse((await readPhasePrivateFile(filename,65536)).toString("utf8"));
  const subject=ticket?.subject;
  requireThat(ticket?.classification==="LOCAL_LIVE_CODEX_SAAS_R6_RECHECK"&&subject?.schema_version===1&&
    subject.kind==="LOCAL_REPAIR_RECHECK_SOURCE"&&subject.provider_mode==="live"&&ticket.subject_digest===digest(subject)&&
    repairApprovalId.test(subject.reviewed_object_digest)&&[subject.attempt_id,subject.dispatch_id,subject.original_review_run_id]
      .every(value=>typeof value==="string"&&uuid.test(value))&&typeof ticket.workbench_dsn_file==="string",
    "REPAIR_SAAS_TICKET_INVALID");
  const dsn=(await readPhasePrivateFile(ticket.workbench_dsn_file,16384)).toString("utf8").trim();
  assertLocalDatabase(dsn);
  const client=new pg.Client({connectionString:dsn,connectionTimeoutMillis:2500,query_timeout:4000,
    statement_timeout:3500,application_name:"egap_saas_repair_custody"});
  try{
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const row=(await client.query<{reviewed_object:RepairReviewObject;decision:Json;revocation:Json|null;dispatch_at:Date;
      input_digest:string;receipt:unknown;receipt_digest:string}>(`
      SELECT a.reviewed_object,a.decision,a.revocation,t.dispatch_at,t.input_digest,o.receipt,o.receipt_digest
      FROM egap_repair_reviews.approvals a
      JOIN egap_repair_reviews.attempts t ON t.approval_id=a.id
      JOIN egap_repair_reviews.outcomes o ON o.attempt_id=t.id AND o.dispatch_id=t.dispatch_id
      WHERE a.id=$1 AND a.review_run_id=$2 AND t.id=$3 AND t.dispatch_id=$4 AND t.state='DISPATCH_ADMITTED'`,
    [subject.reviewed_object_digest,subject.original_review_run_id,subject.attempt_id,subject.dispatch_id])).rows[0];
    requireThat(row&&digest(row.reviewed_object)===subject.reviewed_object_digest&&digest(row.receipt)===row.receipt_digest,
      "REPAIR_SAAS_DISPATCH_NOT_FOUND");
    const {reviewed_object:review,decision,revocation,dispatch_at:sent,receipt}=row;
    const reservation=localRepairReservation(review),dispatched=sent.getTime();
    requireThat(reservation.attempt_id===subject.attempt_id&&reservation.payload_digest===row.input_digest&&
      decision?.decision==="APPROVED"&&decision.actor_ref===review.approver_actor_id&&
      Date.parse(String(decision.recorded_at))<=dispatched&&dispatched<Date.parse(String(decision.expires_at))&&
      (!revocation||Date.parse(String(revocation.recorded_at))>=dispatched),"REPAIR_SAAS_APPROVAL_INVALID");
    const {brief}=review,source=subject.source;
    requireThat(!brief.follow_up&&brief.source.product_id==="evid-support"&&brief.finding.requirement_ref==="R6"&&
      brief.recheck.source_result_protocol==="saas-reevaluation-admission-v1"&&
      digest(brief.project)===digest(subject.project??null)&&digest(brief.source.baseline)===digest(source?.comparison_baseline??null)&&
      digest(brief.source.candidate)===digest(source?.repair_input??null)&&review.allowed_paths.includes(pathInScope)&&
      digest(source.changed_paths)===digest([pathInScope])&&
      digest(retainedRepairObligation(brief))===digest(subject.retained_obligation??null),"REPAIR_SAAS_SCOPE_CONFLICT");
    validateRepairDispatchReceipt(receipt);
    assertRepairProvider(review,receipt.provider);
    const proposal=receipt.result;
    requireThat(receipt.provider.execution_mode==="live"&&proposal.status==="CANDIDATE_PROPOSED"&&
      proposal.candidate_commit===source.candidate?.commit&&proposal.candidate_tree===source.candidate?.tree&&
      proposal.candidate_digest===source.candidate_digest,"REPAIR_SAAS_CANDIDATE_CONFLICT");
    const {manifest}=await readSealedRepairCandidate(path.dirname(filename),proposal,{attempt_id:subject.attempt_id,
      dispatch_id:subject.dispatch_id,reviewed_object_digest:subject.reviewed_object_digest});
    requireThat(Array.isArray(manifest.changed)&&manifest.changed.length===1&&manifest.changed[0]?.path===pathInScope,
      "REPAIR_SAAS_MANIFEST_CONFLICT");
    return {status:"REPAIR_SAAS_CUSTODY_VERIFIED",subject_digest:ticket.subject_digest,release_authorized:false};
  } finally {await client.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  void verifySaasRepairCustody(process.argv[2]!).then(value=>process.stdout.write(JSON.stringify(value)+"\n")).catch(error=>{
    const code=error instanceof Error&&/^REPAIR_SAAS_[A-Z_]+$/.test(error.message)?error.message:"REPAIR_SAAS_CUSTODY_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"REPAIR_SAAS_CUSTODY_UNVERIFIED",code})+"\n");process.exitCode=1;
  });
}
