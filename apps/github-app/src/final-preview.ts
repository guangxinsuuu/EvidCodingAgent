import {isFinalMergeQueueRef,validateFinalCandidateScope,type FinalCandidateScope,
  type ProtectedFinalStore} from "@egap/verify-runtime/protected-final";
import type {ProjectReviewAdmission} from "@egap/verify-runtime";
import {GitHubAppError} from "./errors.js";
import type {GitHubClient} from "./github.js";

type FinalPreviewRequest={
  schema_version:1;webhook_url:string;delivery_number:string;final_database_url_file:string;
  expected_scope:FinalCandidateScope;decision_ref:string;
};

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
  if(!v.expected_scope.github_target)throw new GitHubAppError("GITHUB_FINAL_PREVIEW_QUEUE_TARGET_REQUIRED",400);
  return structuredClone(v);
}

/**
 * 私有 CLI → 安装项目 → 原 merge_group 投递与当前 Git 树 → 独立 Registry 收据。
 * 前后检查避免常见的队列重建及规则撤销竞态；两边是不同系统，只能报告观察时点。
 * 此处没有 Check Publisher、权限写入或业务执行接口。
 */
export async function previewGitHubFinal(request:FinalPreviewRequest,project:ProjectReviewAdmission,
  github:Pick<GitHubClient,"verifyWebhookConfiguration"|"readMergeGroupDeliveryProof"|"readMergeGroupTree">,
  final:Pick<ProtectedFinalStore,"receiptFreshness">) {
  const {expected_scope:scope,decision_ref:decisionRef,delivery_number:deliveryNumber,webhook_url:webhookUrl}=parseFinalPreviewRequest(request);
  const target=scope.github_target!,profile=project.profile,repository=profile.repository;
  if(repository.kind!=="GITHUB_PULL_REQUEST"||scope.tenant_id!==profile.tenant_id||scope.project_id!==profile.project_id||
    target.installation_id!==repository.installation_id||target.repository_id!==repository.repository_id||
    !repository.allowed_target_refs.includes(target.target_ref))throw new GitHubAppError("GITHUB_FINAL_PREVIEW_PROJECT_MISMATCH",403);
  await github.verifyWebhookConfiguration(webhookUrl);
  const group=await github.readMergeGroupDeliveryProof(deliveryNumber,webhookUrl);
  if(group.remote_id!==deliveryNumber||group.delivery_id!==target.delivery_id||group.app_id!==target.app_id||
    group.installation_id!==target.installation_id||group.repository_id!==target.repository_id||
    group.target_ref!==target.target_ref||group.head_ref!==target.head_ref||!isFinalMergeQueueRef(group.target_ref,group.head_ref)||
    group.base_sha!==scope.baseline_commit||group.head_sha!==scope.candidate_commit)
    throw new GitHubAppError("GITHUB_FINAL_PREVIEW_DELIVERY_SCOPE_MISMATCH",409);
  const checkTree=async()=>{
    if(await github.readMergeGroupTree(group)!==scope.candidate_tree)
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
    repository_id:group.repository_id,delivery_id:group.delivery_id,target_ref:group.target_ref,candidate_sha:group.head_sha,
    decision_ref:decisionRef,receipt_status:receipt.status,recorded_status:receipt.recorded_status,
    registry_revision:receipt.current_revision,checked_at:receipt.checked_at,check_published:false,release_authorized:false};
}
