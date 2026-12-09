import type {ProjectReviewAdmission} from "@egap/verify-runtime";
import type {ProtectedFinalReleaseApprovals} from "@egap/verify-runtime/protected-final-release";
import {auditFinalBranchProtection,finalRuleContextsDigest,type ProtectionEvidenceReader} from "./branch-policy.js";
import {auditGitHubFinalReservation,parseFinalPreviewRequest} from "./final-preview.js";
import type {GitHubClient} from "./github.js";

type ReservationClient=Parameters<typeof auditGitHubFinalReservation>[3];
type Finals=Parameters<typeof auditGitHubFinalReservation>[5];
type PublicationLedger=Pick<ProtectedFinalReleaseApprovals,"inspectPreparedCheck"|"readReservation"|"beginPreparedCheck"|
  "recordPreparedCheckObservation">;

/**
 * 显式发布入口 → 原准备对象 → 保护配置及当前候选与批准 → 本地唯一派发 → 独立 GitHub App。
 * 本地提交与 GitHub 请求分开。一旦登记派发，进程退出、超时或无效回执都按同一操作对账。
 */
export async function dispatchGitHubFinalPublication(request:ReturnType<typeof parseFinalPreviewRequest>,approvalId:string,
  project:ProjectReviewAdmission,github:ReservationClient&Pick<GitHubClient,"readFinalRuleset"|"readClassicBranchProtection"|"findProtectedFinalCheck">,
  publisher:Pick<GitHubClient,"verifyFinalPublisherInstallation"|"createProtectedFinalCheck">,final:Finals,ledger:PublicationLedger,
  observer?:ProtectionEvidenceReader) {
  const captured=parseFinalPreviewRequest(request),scope=captured.expected_scope,decision=captured.decision_ref,target=scope.github_target!;
  const prepared=await ledger.inspectPreparedCheck(scope,approvalId,decision);
  const operationRef=prepared.operation_ref;
  const withheld=(reason:string)=>({status:"GITHUB_FINAL_DISPATCH_WITHHELD",reason,operation_ref:operationRef,
    check_published:false,release_authorized:false});
  if(prepared.dispatch)return withheld("FINAL_CHECK_ALREADY_REQUIRES_RECONCILIATION");
  if(prepared.status!=="FINAL_CHECK_PREPARED_FOR_REVALIDATION")return withheld(prepared.status);
  const mode=target.kind==="GITHUB_MERGE_GROUP"?"MERGE_GROUP":"PULL_REQUEST_TEST_MERGE";
  const protection=await auditFinalBranchProtection(github,target.target_ref,prepared.publisher.app_id,mode,observer);
  if(protection.status!=="GITHUB_FINAL_PROTECTION_OBSERVED")return {...withheld("GITHUB_FINAL_PROTECTION_INCOMPLETE"),issues:protection.issues};
  // 此时已有同一外部 ID 的 Check 却无本地派发，必须暂停调查。这一步也要求完整的远端可见性。
  if(await github.findProtectedFinalCheck(scope.candidate_commit,prepared.publisher.app_id,operationRef))
    return withheld("GITHUB_FINAL_CHECK_WITHOUT_DISPATCH_RECORD");
  const audit=await auditGitHubFinalReservation(captured,approvalId,project,github,publisher,final,ledger);
  if(audit.status!=="GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT"||!audit.installation||!audit.qualification.branch||
    finalRuleContextsDigest(audit.qualification.branch.matched_contexts)!==finalRuleContextsDigest(protection.matched_contexts))
    return withheld("GITHUB_FINAL_REVALIDATION_REQUIRED");
  const {app_id,installation_id,repository_id}=audit.installation;
  const publishedBy={app_id,installation_id,repository_id};
  const dispatch=await ledger.beginPreparedCheck(scope,approvalId,decision,publishedBy,operationRef);
  if(dispatch.status!=="FINAL_CHECK_DISPATCH_STARTED")return withheld("FINAL_CHECK_ALREADY_REQUIRES_RECONCILIATION");
  let checkId:string;
  try {checkId=await publisher.createProtectedFinalCheck(dispatch);}
  catch {
    await ledger.recordPreparedCheckObservation(scope,approvalId,decision,publishedBy,operationRef,dispatch.dispatch_id,
      {kind:"OUTCOME_UNCONFIRMED",remote_check_id:null});
    return {...withheld("GITHUB_FINAL_REMOTE_RECEIPT_UNCONFIRMED"),status:"GITHUB_FINAL_DISPATCH_OUTCOME_UNKNOWN",dispatch_id:dispatch.dispatch_id};
  }
  await ledger.recordPreparedCheckObservation(scope,approvalId,decision,publishedBy,operationRef,dispatch.dispatch_id,
    {kind:"REMOTE_CHECK_VERIFIED",remote_check_id:checkId});
  return {status:"GITHUB_FINAL_CHECK_PUBLISHED",operation_ref:operationRef,dispatch_id:dispatch.dispatch_id,
    remote_check_id:checkId,check_published:true,release_authorized:false};
}
