import {GitHubAppError} from "./errors.js";
import type {AdvisoryCheck,GitHubClient,GitHubDeliveryProof,GitHubPullRequestSnapshot} from "./github.js";
import type {GitHubInbox} from "./inbox.js";
import {snapshotDigest} from "./review-store.js";

interface AuditRow {
  delivery_state:string;
  delivery_result:string|null;
  run_id:string|null;
  candidate_snapshot:GitHubPullRequestSnapshot|null;
  snapshot_sha256:string|null;
  source_delivery_id:string|null;
  work_state:string|null;
  is_current:boolean;
  runtime_status:string|null;
  check_state:string|null;
  check_id:string|null;
  request:AdvisoryCheck|null;
}

/**
 * App 的原投递 → 已验签指纹与本地收件 → 当前审查 → 原 Check 回执。
 * 在一个 PG 只读截面取本地关联，GitHub 回读在事务外。发现新 head 时只报告原范围；
 * 这个工具没有补发、重新测试或授予业务验证资格的入口。
 */
export async function auditLiveAdvisory(inbox:GitHubInbox,github:Pick<GitHubClient,"readPullRequest"|"findAdvisoryCheck">,
  scope:string,proof:GitHubDeliveryProof) {
  const readAudit=()=>inbox.transaction(async client=>{
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    return (await client.query<AuditRow>(`
      SELECT d.state AS delivery_state,d.result_code AS delivery_result,r.run_id::text,
             r.snapshot AS candidate_snapshot,r.snapshot_sha256,r.source_delivery_id::text,r.work_state,
             (h.current_run_id=r.run_id AND r.superseded_at IS NULL) IS TRUE AS is_current,
             v.state->>'status' AS runtime_status,q.state AS check_state,q.check_id,q.request
        FROM egap_github_app.deliveries d
        JOIN egap_github_app.delivery_signatures s ON s.delivery_id=d.delivery_id AND s.signature_sha256=$2
        LEFT JOIN egap_github_app.review_runs r ON r.run_id=d.review_id AND r.scope_sha256=$7
        LEFT JOIN egap_github_app.review_heads h ON h.pr_key=r.pr_key AND h.scope_sha256=$7
        LEFT JOIN verify_runtime.runs v ON v.id=r.run_id AND v.state->>'project_scope_sha256'=$7
        LEFT JOIN egap_github_app.advisory_outbox q ON q.run_id=r.run_id
       WHERE d.delivery_id=$1 AND d.installation_id=$3 AND d.repository_id=$4 AND d.pull_request=$5 AND d.action=$6
    `,[proof.delivery_id,proof.signature_sha256,proof.installation_id,proof.repository_id,proof.pull_request,proof.action,scope])).rows[0];
  });
  const row=await readAudit();
  if(!row)throw new GitHubAppError("GITHUB_LIVE_AUDIT_SIGNED_INBOX_RECEIPT_MISSING",409);
  const base={delivery_id:proof.delivery_id,remote_delivery_id:proof.remote_id,repository_id:proof.repository_id,
    pull_request:proof.pull_request,advisory_only:true,business_verification:"NOT_ESTABLISHED",release_authorized:false};
  const view=(status:string)=>({...base,status,delivery_state:row.delivery_state,delivery_result:row.delivery_result,
    run_id:row.run_id,work_state:row.work_state,check_state:row.check_state});
  if(row.delivery_state!=="DONE"||!row.run_id)return view("GITHUB_SIGNED_DELIVERY_RECORDED");
  // 老投递可能只刷新了已经存在的审查。活动报告仍归产生它的原投递。
  if(row.source_delivery_id!==proof.delivery_id||row.delivery_result!=="REVIEW_REGISTERED")
    return view("GITHUB_DELIVERY_DID_NOT_CREATE_REVIEW");
  const snapshot=row.candidate_snapshot;
  if(!snapshot||snapshot.installation_id!==proof.installation_id||snapshot.repository_id!==proof.repository_id||
    snapshot.pull_request!==proof.pull_request||snapshotDigest(snapshot)!==row.snapshot_sha256)
    throw new GitHubAppError("GITHUB_LIVE_AUDIT_REVIEW_IDENTITY_MISMATCH",409);
  if(!row.is_current||snapshotDigest(await github.readPullRequest(proof.pull_request))!==row.snapshot_sha256)
    return view("GITHUB_REVIEW_SUPERSEDED");
  if(row.work_state!=="COMPLETED"||!row.runtime_status||row.check_state!=="CONFIRMED")
    return view("GITHUB_CURRENT_REVIEW_AWAITING_CONFIRMED_ADVISORY");
  if(!row.request||row.request.candidate_sha!==snapshot.candidate_sha||!row.check_id||
    await github.findAdvisoryCheck(row.request)!==row.check_id)
    throw new GitHubAppError("GITHUB_LIVE_AUDIT_ADVISORY_CHECK_MISMATCH",409);
  // Check 对账可能跨多页。第二次读取同时覆盖 GitHub 版本变化和本地安装撤销，
  // 避免把查询开始时的旧审查当作查询结束时仍有效的同一 PR。
  const live=await github.readPullRequest(proof.pull_request);
  const latest=await readAudit();
  if(!latest?.is_current||latest.run_id!==row.run_id||latest.snapshot_sha256!==row.snapshot_sha256||
    snapshotDigest(live)!==row.snapshot_sha256)return view("GITHUB_REVIEW_SUPERSEDED");
  if(latest.check_state!=="CONFIRMED"||latest.check_id!==row.check_id||latest.runtime_status!==row.runtime_status)
    return view("GITHUB_CURRENT_REVIEW_AWAITING_CONFIRMED_ADVISORY");
  return {...view("GITHUB_LIVE_ADVISORY_VERIFIED"),candidate_sha:snapshot.candidate_sha,runtime_status:row.runtime_status,
    check_id:row.check_id,conclusion:"neutral"};
}
