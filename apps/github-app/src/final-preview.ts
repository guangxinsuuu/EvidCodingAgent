import {validateFinalCandidateScope,type FinalCandidateScope,
  type ProtectedFinalStore} from "@egap/verify-runtime/protected-final";
import type {ProtectedFinalReleaseApprovals} from "@egap/verify-runtime/protected-final-release";
import {digest} from "@egap/verify-runtime/review-inputs";
import type {ProjectReviewAdmission} from "@egap/verify-runtime";
import {GitHubAppError} from "./errors.js";
import type {GitHubClient,GitHubMergeGroupProof,GitHubPullRequestMergeProof} from "./github.js";
import {assessActiveFinalBranchRules,type FinalTargetMode} from "./branch-policy.js";

type FinalPreviewRequest={
  schema_version:1;webhook_url:string;delivery_number:string;final_database_url_file:string;
  expected_scope:FinalCandidateScope;decision_ref:string;
};
type FinalPreviewClient=Pick<GitHubClient,"verifyWebhookConfiguration"|"readMergeGroupDeliveryProof"|"readMergeGroupTree"|
  "readPullRequestMergeDeliveryProof"|"readPullRequestTestMergeTree">;
type FinalReceiptReader=Pick<ProtectedFinalStore,"receiptFreshness">;
type FinalQualificationClient=FinalPreviewClient&Pick<GitHubClient,"readActiveBranchRules">;
type FinalQualificationReader=FinalReceiptReader&Pick<ProtectedFinalStore,"verifyPublicationOriginals">;

/** 操作员只选择待核对的原投递和已登记收据。预检接口不接受自报结论或证据正文。 */
export function parseFinalPreviewRequest(value:unknown):FinalPreviewRequest {
  const keys=["schema_version","webhook_url","delivery_number","final_database_url_file","expected_scope","decision_ref"];
  const v=value as FinalPreviewRequest|undefined;
  if(!v||Array.isArray(v)||typeof v!=="object"||Object.keys(v).length!==keys.length||!keys.every(key=>Object.hasOwn(v,key))||
    v.schema_version!==1||typeof v.webhook_url!=="string"||typeof v.final_database_url_file!=="string"||!v.final_database_url_file||
    typeof v.delivery_number!=="string"||!/^[1-9][0-9]{0,19}$/.test(v.delivery_number)||
    typeof v.decision_ref!=="string"||!/^final:[a-f0-9]{64}$/.test(v.decision_ref))
    throw new GitHubAppError("GITHUB_FINAL_PREVIEW_REQUEST_INVALID",400);
  try {validateFinalCandidateScope(v.expected_scope);}
  catch {throw new GitHubAppError("GITHUB_FINAL_PREVIEW_SCOPE_INVALID",400);}
  if(!v.expected_scope.github_target)throw new GitHubAppError("GITHUB_FINAL_PREVIEW_TARGET_REQUIRED",400);
  return structuredClone(v);
}

/**
 * 私有 CLI → 安装项目 → 原队列或 PR 投递与当前测试合并树 → 独立 Registry 收据。
 * 前后检查避免常见的队列重建及规则撤销竞态；两边是不同系统，只能报告观察时点。
 * 此处没有 Check Publisher、权限写入或业务执行接口。
 */
export async function previewGitHubFinal(request:FinalPreviewRequest,project:ProjectReviewAdmission,
  github:FinalPreviewClient,final:FinalReceiptReader) {
  const {expected_scope:scope,decision_ref:decisionRef,delivery_number:deliveryNumber,webhook_url:webhookUrl}=parseFinalPreviewRequest(request);
  const target=scope.github_target!,profile=project.profile,repository=profile.repository;
  if(repository.kind!=="GITHUB_PULL_REQUEST"||scope.tenant_id!==profile.tenant_id||scope.project_id!==profile.project_id||
    target.installation_id!==repository.installation_id||target.repository_id!==repository.repository_id||
    !repository.allowed_target_refs.includes(target.target_ref))throw new GitHubAppError("GITHUB_FINAL_PREVIEW_PROJECT_MISMATCH",403);
  await github.verifyWebhookConfiguration(webhookUrl);
  function checkDelivery(proof:GitHubMergeGroupProof|GitHubPullRequestMergeProof,matches:boolean) {
    if(proof.remote_id!==deliveryNumber||proof.delivery_id!==target.delivery_id||proof.app_id!==target.app_id||
      proof.installation_id!==target.installation_id||proof.repository_id!==target.repository_id||!matches)
      throw new GitHubAppError("GITHUB_FINAL_PREVIEW_DELIVERY_SCOPE_MISMATCH",409);
  }
  let readTree:()=>Promise<string>;
  if(target.kind==="GITHUB_MERGE_GROUP") {
    const group=await github.readMergeGroupDeliveryProof(deliveryNumber,webhookUrl);
    checkDelivery(group,group.target_ref===target.target_ref&&group.head_ref===target.head_ref&&
      group.base_sha===scope.baseline_commit&&group.head_sha===scope.candidate_commit);
    readTree=()=>github.readMergeGroupTree(group);
  } else {
    const pr=await github.readPullRequestMergeDeliveryProof(deliveryNumber,webhookUrl),source=pr.snapshot;
    // PR head 用来验证测试合并提交的第二父提交。只有实际合并树属于 Final 候选。
    checkDelivery(pr,pr.pull_request===target.pull_request&&source.target_ref===target.target_ref&&
      source.target_sha===scope.baseline_commit&&source.candidate_sha===target.pull_request_head_sha);
    readTree=()=>github.readPullRequestTestMergeTree(pr,scope.candidate_commit);
  }
  const checkTree=async()=>{
    if(await readTree()!==scope.candidate_tree)
      throw new GitHubAppError("GITHUB_FINAL_PREVIEW_TREE_MISMATCH",409);
  };
  await checkTree();
  let receipt=await final.receiptFreshness(scope,decisionRef);
  if(receipt.status==="REGISTRY_RECEIPT_CURRENT"&&receipt.recorded_status==="ELIGIBLE") {
    await checkTree();
    receipt=await final.receiptFreshness(scope,decisionRef);
  }
  return {status:receipt.status!=="REGISTRY_RECEIPT_CURRENT" ? "GITHUB_FINAL_PREVIEW_REGISTRY_NOT_CURRENT" :
      receipt.recorded_status!=="ELIGIBLE" ? "GITHUB_FINAL_PREVIEW_RECEIPT_NOT_ELIGIBLE" : "GITHUB_FINAL_SHADOW_MATCHED",
    repository_id:target.repository_id,delivery_id:target.delivery_id,target_ref:target.target_ref,
    candidate_sha:scope.candidate_commit,target_kind:target.kind,final_check_app_id:target.final_check_app_id??null,
    decision_ref:decisionRef,receipt_status:receipt.status,recorded_status:receipt.recorded_status,
    registry_revision:receipt.current_revision,checked_at:receipt.checked_at,check_published:false,release_authorized:false};
}

/**
 * GitHub 安装 → 准确候选和 Final 收据 → 独立发布者的生效规则 → 原件与签名复验。
 * 原件复验可能较慢，完成后再读分支规则和准确候选。跨系统结果仍是观察，不是派发锁。
 */
export async function qualifyGitHubFinal(request:FinalPreviewRequest,project:ProjectReviewAdmission,
  github:FinalQualificationClient,final:FinalQualificationReader) {
  const captured=parseFinalPreviewRequest(request);
  const preview=()=>previewGitHubFinal(captured,project,github,final);
  let receipt=await preview();
  const target=captured.expected_scope.github_target!;
  const publisher=target.final_check_app_id;
  const mode:FinalTargetMode=target.kind==="GITHUB_MERGE_GROUP"?"MERGE_GROUP":"PULL_REQUEST_TEST_MERGE";
  type Policy=ReturnType<typeof assessActiveFinalBranchRules>;
  let branch:Policy|null=null;
  const checkPolicy=async(appId:string)=>assessActiveFinalBranchRules(await github.readActiveBranchRules(target.target_ref),appId,mode);
  const policyIdentity=(value:Policy)=>digest({target_mode:value.target_mode,
    merge_queue_observed:value.merge_queue_observed,pull_request_rule_observed:value.pull_request_rule_observed,
    matched_contexts:value.matched_contexts.map(row=>digest(row)).sort()});
  let rulesChanged=false;
  let originals:Awaited<ReturnType<FinalQualificationReader["verifyPublicationOriginals"]>>|null=null;
  // 同一 App 的 Checks 写权限覆盖整个仓库。检查名隔离必须由 GitHub 规则中的独立发布者完成。
  if(receipt.status==="GITHUB_FINAL_SHADOW_MATCHED"&&publisher) {
    branch=await checkPolicy(publisher);
    if(branch.status==="GITHUB_FINAL_REQUIRED_CHECK_OBSERVED") {
      receipt=await preview();
      if(receipt.status==="GITHUB_FINAL_SHADOW_MATCHED") {
        originals=await final.verifyPublicationOriginals(captured.expected_scope,captured.decision_ref);
        if(originals.status==="FINAL_ORIGINALS_VERIFIED") {
          const after=await checkPolicy(publisher);
          rulesChanged=policyIdentity(branch)!==policyIdentity(after);
          branch=after;
          // 再验真实合并树和 Registry，避免在慢原件读取期间更换候选或撤回决定。
          receipt=await preview();
        }
      }
    }
  }
  return {status:receipt.status!=="GITHUB_FINAL_SHADOW_MATCHED"?"GITHUB_FINAL_QUALIFICATION_RECEIPT_UNAVAILABLE":
    !publisher?"GITHUB_FINAL_QUALIFICATION_PUBLISHER_UNBOUND":
      branch?.status!=="GITHUB_FINAL_REQUIRED_CHECK_OBSERVED"?"GITHUB_FINAL_QUALIFICATION_RULE_GAPS":
      rulesChanged?"GITHUB_FINAL_QUALIFICATION_RULES_CHANGED":
      originals?.status!=="FINAL_ORIGINALS_VERIFIED"?"GITHUB_FINAL_QUALIFICATION_ORIGINALS_UNAVAILABLE":
      "GITHUB_FINAL_QUALIFICATION_OBSERVED",
    receipt,branch,originals,check_published:false,release_authorized:false};
}

/**
 * 已预约批准 → 独立 App 安装、准确合并树、生效规则与原件 → 再读批准。
 * 对账在撤回、权限变化或到期时停止。三处系统的读取不构成原子派发，也不写 Check。
 */
export async function auditGitHubFinalReservation(request:FinalPreviewRequest,approvalId:string,project:ProjectReviewAdmission,
  github:FinalQualificationClient,publisher:Pick<GitHubClient,"verifyFinalPublisherInstallation">,final:FinalQualificationReader,
  approvals:Pick<ProtectedFinalReleaseApprovals,"readReservation">) {
  const captured=parseFinalPreviewRequest(request),scope=captured.expected_scope,target=scope.github_target!;
  if(!target.final_check_app_id)throw new GitHubAppError("GITHUB_FINAL_QUALIFICATION_PUBLISHER_UNBOUND",409);
  const before=await approvals.readReservation(scope,approvalId,captured.decision_ref);
  const installation=await publisher.verifyFinalPublisherInstallation(target.app_id);
  if(installation.app_id!==target.final_check_app_id||installation.repository_id!==target.repository_id)
    throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_SCOPE_MISMATCH",409);
  const qualification=await qualifyGitHubFinal(captured,project,github,final);
  if(qualification.status!=="GITHUB_FINAL_QUALIFICATION_OBSERVED")
    return {status:"GITHUB_FINAL_RESERVATION_TARGET_UNAVAILABLE",qualification,check_published:false,release_authorized:false};
  const reservation=await approvals.readReservation(scope,approvalId,captured.decision_ref);
  if(reservation.scope_sha256!==before.scope_sha256||reservation.reserved_at!==before.reserved_at)
    throw new GitHubAppError("GITHUB_FINAL_RESERVATION_CHANGED",409);
  return {status:"GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT",qualification,reservation,installation,
    check_published:false,release_authorized:false};
}

/**
 * 原投递、合并树与 Registry 收据 → 远端 Final 状态 → 再核对原目标。
 * 候选或收据在读取期间变化时，本次观测失效。即使 GitHub 显示可满足门禁的状态，
 * 它与当前发布决定是否对应，仍需要可独立读取的发布账本。
 */
export async function auditGitHubFinalChecks(request:FinalPreviewRequest,project:ProjectReviewAdmission,
  github:FinalPreviewClient&Pick<GitHubClient,"readProtectedFinalChecks">,final:FinalReceiptReader) {
  const captured=parseFinalPreviewRequest(request);
  const before=await previewGitHubFinal(captured,project,github,final);
  const appId=before.final_check_app_id??captured.expected_scope.github_target!.app_id;
  const checks=await github.readProtectedFinalChecks(before.candidate_sha,appId);
  const after=await previewGitHubFinal(captured,project,github,final);
  if(before.status!==after.status||before.registry_revision!==after.registry_revision||
    before.receipt_status!==after.receipt_status||before.recorded_status!==after.recorded_status)
    throw new GitHubAppError("GITHUB_FINAL_CHECK_AUDIT_SCOPE_CHANGED",409);
  const passing=checks.filter(row=>row.could_satisfy_required_check).map(row=>row.id);
  return {status:passing.length?
    after.status==="GITHUB_FINAL_SHADOW_MATCHED"?"GITHUB_FINAL_PASSING_CHECK_UNBOUND":"GITHUB_FINAL_PASSING_CHECK_WITHOUT_CURRENT_RECEIPT":
    "GITHUB_FINAL_NO_PASSING_CHECK_OBSERVED",
    candidate_sha:after.candidate_sha,repository_id:after.repository_id,decision_ref:after.decision_ref,check_app_id:appId,
    receipt_status:after.receipt_status,registry_revision:after.registry_revision,checked_at:after.checked_at,
    observed_check_runs:checks.length,passing_check_ids:passing,release_authorized:false,check_published:false};
}

/**
 * 已登记发布身份 → GitHub Checks read → 原账本追加观察。支持撤回后的在途对账。
 * 查不到、查询失败或多条匹配均保留未知。没有开始派发记录的远端 Check 需要独立处理。
 */
export async function reconcileGitHubFinalPublication(request:FinalPreviewRequest,approvalId:string,
  github:Pick<GitHubClient,"findProtectedFinalCheck">,
  ledger:Pick<ProtectedFinalReleaseApprovals,"inspectPreparedCheck"|"recordPreparedCheckObservation">) {
  const {expected_scope:scope,decision_ref:decisionRef}=parseFinalPreviewRequest(request);
  const prepared=await ledger.inspectPreparedCheck(scope,approvalId,decisionRef);
  const {operation_ref:operationRef,publisher}=prepared;
  let remoteId:string|null=null,lookupIssue:string|null=null;
  try {remoteId=await github.findProtectedFinalCheck(scope.candidate_commit,publisher.app_id,operationRef);}
  catch(error){
    if(!(error instanceof GitHubAppError))throw error;
    lookupIssue=error.code;
  }
  // 读远端期间如果才开始派发，重新查账。尚未见到的回执仍保留未知，不扩大发送权限。
  const after=await ledger.inspectPreparedCheck(scope,approvalId,decisionRef);
  if(after.operation_ref!==operationRef||digest(after.publisher)!==digest(publisher)||
    prepared.dispatch&&after.dispatch?.dispatch_id!==prepared.dispatch.dispatch_id)
    throw new GitHubAppError("GITHUB_FINAL_RECONCILIATION_SCOPE_CHANGED",409);
  const attempt=after.dispatch;
  const base={operation_ref:operationRef,approval_status:after.status,
    observed_remote_check_id:remoteId,lookup_issue:lookupIssue,release_authorized:false};
  if(!prepared.dispatch&&attempt)return {...base,status:"GITHUB_FINAL_DISPATCH_STARTED_DURING_LOOKUP",check_published:false};
  if(!attempt)return {...base,status:remoteId?"GITHUB_FINAL_CHECK_WITHOUT_DISPATCH_RECORD":
    lookupIssue?"GITHUB_FINAL_CHECK_LOOKUP_UNCONFIRMED":"GITHUB_FINAL_DISPATCH_NOT_STARTED",check_published:false};
  if(remoteId) {
    const confirmed=await ledger.recordPreparedCheckObservation(scope,approvalId,decisionRef,publisher,operationRef,attempt.dispatch_id,
      {kind:"REMOTE_CHECK_VERIFIED",remote_check_id:remoteId});
    return {...base,status:"GITHUB_FINAL_REMOTE_RECEIPT_RECONCILED",dispatch_id:confirmed.dispatch_id,check_published:true};
  }
  const observation=await ledger.recordPreparedCheckObservation(scope,approvalId,decisionRef,publisher,operationRef,attempt.dispatch_id,
    {kind:"OUTCOME_UNCONFIRMED",remote_check_id:null});
  return {...base,status:observation.remote_check_id?"GITHUB_FINAL_RECORDED_RECEIPT_NOT_REOBSERVED":"GITHUB_FINAL_DISPATCH_OUTCOME_UNKNOWN",
    dispatch_id:observation.dispatch_id,recorded_remote_check_id:observation.remote_check_id,check_published:observation.remote_check_id!==null};
}
