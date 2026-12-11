import type { ReviewTask } from "@egap/contracts";
import { digest, type ProjectReviewAdmission } from "@egap/verify-runtime";
import { buildGitHubPhasePlanPreview, readPhasePreviewSnapshot, RuntimeError, type Json } from "@egap/verify-runtime/review-inputs";
import type { PoolClient } from "pg";
import { GitHubAppError } from "./errors.js";
import type { GitHubClient, GitHubPullRequestSnapshot } from "./github.js";
import type { GitHubInbox } from "./inbox.js";
import { snapshotDigest, type ReviewScope } from "./review-store.js";

interface CurrentPlan {
  run_id: string;
  revision: number;
  snapshot: GitHubPullRequestSnapshot;
  snapshot_sha256: string;
  task: ReviewTask;
  event_seq: string;
}

/**
 * 已登记的 App、仓库与 PR → 实时 PR 核对 → 只读重建 Runtime 中已接受的阶段计划。
 * 只输出范围和摘要供 QA 核对。主图接受计划没有生成执行许可，也不能提升发布资格。
 */
export async function readCurrentPhasePlanForQA(inbox: GitHubInbox, github: Pick<GitHubClient, "readPullRequest">,
  project: ProjectReviewAdmission, scope: ReviewScope, pullRequest: number) {
  const repository = project.profile.repository;
  if (repository.kind !== "GITHUB_PULL_REQUEST" || scope.scope_sha256 !== project.scopeDigest)
    throw new GitHubAppError("GITHUB_PHASE_PREVIEW_PROJECT_MISMATCH", 409);
  const { installation_id: installation, repository_id: repo } = repository;
  const prKey = `${installation}:${repo}:${pullRequest}`;
  const currentPlan = async (client: Pick<PoolClient, "query">) => (await client.query<CurrentPlan>(`
    SELECT r.run_id::text,r.revision,r.snapshot,r.snapshot_sha256,r.inputs->'task' AS task,v.state->>'event_seq' AS event_seq
      FROM egap_github_app.review_heads h
      JOIN egap_github_app.review_runs r ON r.run_id=h.current_run_id AND r.pr_key=h.pr_key AND r.scope_sha256=h.scope_sha256
      JOIN verify_runtime.runs v ON v.id=r.run_id AND v.state->>'project_scope_sha256'=h.scope_sha256
      LEFT JOIN egap_github_app.repository_access a ON a.installation_id=$4 AND a.repository_id=$5
     WHERE h.pr_key=$1 AND h.scope_sha256=$2 AND r.profile_sha256=$3 AND r.superseded_at IS NULL
       AND r.runtime_admitted AND r.work_state='COMPLETED' AND a.blocked IS DISTINCT FROM true
       AND v.state->>'status'='PLANNED' AND v.state->>'stop_reason'='SCOPED_PLAN_ACCEPTED'
       AND v.state->'review_task'=r.inputs->'task'
  `, [prKey, scope.scope_sha256, scope.profile_sha256, installation, repo])).rows[0];

  const current = await currentPlan(inbox.pool);
  if (!current) throw new GitHubAppError("GITHUB_PHASE_PREVIEW_NO_CURRENT_PLAN", 409);
  const { snapshot, task } = current;
  const source = task.source;
  if (snapshot.installation_id !== installation || snapshot.repository_id !== repo || snapshot.source_repository_id !== repo ||
      snapshot.pull_request !== pullRequest || snapshot.state !== "open" || snapshot.draft ||
      snapshotDigest(snapshot) !== current.snapshot_sha256 || !repository.allowed_target_refs.includes(snapshot.target_ref) ||
      source.kind !== "GITHUB_PULL_REQUEST" || source.installation_id !== installation || source.repository_id !== repo ||
      source.pull_request !== pullRequest || source.target_ref !== snapshot.target_ref || source.target_commit !== snapshot.target_sha ||
      task.comparison.candidate.commit !== snapshot.candidate_sha || task.request.revision !== current.revision) {
    throw new GitHubAppError("GITHUB_PHASE_PREVIEW_SNAPSHOT_MISMATCH", 409);
  }

  const assertLive = async () => {
    if (snapshotDigest(await github.readPullRequest(pullRequest)) !== current.snapshot_sha256)
      throw new GitHubAppError("GITHUB_PHASE_PREVIEW_PR_CHANGED", 409);
  };
  const assertSameReview = (latest: CurrentPlan | undefined) => {
    if (!latest || digest(latest) !== digest(current)) throw new GitHubAppError("GITHUB_PHASE_PREVIEW_REVIEW_CHANGED", 409);
  };
  await assertLive();
  const preview = await inbox.transaction(async client => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    assertSameReview(await currentPlan(client));
    const ledger = await readPhasePreviewSnapshot(client, current.run_id);
    const bundle = ledger.run.bundle as Json;
    // 旧资料可能带独立 ACL。App 没有该 ACL 读取器时不借用计划时的成功授权。
    if (Array.isArray(bundle.external_sources) && bundle.external_sources.length)
      throw new GitHubAppError("GITHUB_PHASE_PREVIEW_SOURCE_ACCESS_REQUIRED", 403);
    try {
      return buildGitHubPhasePlanPreview(ledger, { run_id: current.run_id,
        baseline_sha: task.comparison.baseline.commit, candidate_sha: snapshot.candidate_sha }, project);
    } catch (error) {
      if (error instanceof RuntimeError) throw new GitHubAppError(error.code, error.statusCode);
      throw error;
    }
  });
  // 复核远端头部和本地审查指针，覆盖编译过程中同时收到换版或安装撤销的窗口。
  await assertLive();
  assertSameReview(await currentPlan(inbox.pool));

  const { plan, planScope } = preview;
  const summary = { status: preview.status, installation_id: installation, repository_id: repo, pull_request: pullRequest,
    target_ref: snapshot.target_ref, target_commit: snapshot.target_sha, review_run_id: current.run_id,
    review_revision: current.revision, candidate_sha: snapshot.candidate_sha, baseline_sha: task.comparison.baseline.commit,
    plan_binding_sha256: preview.binding_digest, requirement_ref: plan.requirement_ref, obligation_ref: plan.obligation_ref,
    observation_field: plan.observation_field, main_case: plan.main_case, control_case: plan.control_case,
    requirements_awaiting_business_verification: planScope.requirements_awaiting_business_verification,
    qa_review_authorized: false, business_verification: "NOT_RUN", execution_authorized: false, final_eligible: false,
    release_authorized: false } as const;
  // 已安装的 QA 通道需要查看完整计划。绑定原 PR 及 Runtime 编译记录，独立于本地实验许可协议。
  const binding = { authority: "GITHUB_APP_PHASE_PLAN_QA_REVIEW", run_id: current.run_id,
    tenant_id: task.tenant_id, project_id: task.project_id, source, snapshot_sha256: current.snapshot_sha256,
    profile_sha256: scope.profile_sha256, plan_binding_sha256: preview.binding_digest, baseline_sha: summary.baseline_sha,
    candidate_sha: summary.candidate_sha, source_run_status: "PLANNED", plan, scope: planScope };
  return { summary, draft: { schema_version: 1, status: "BOUND_PHASE_DRAFT_AWAITING_QA", binding, binding_digest: digest(binding),
    native_source: { repository_url: repository.repository_url ?? null, product_id: project.profile.product_id, plan_basis: preview.basis },
    qa_review_authorized: false, execution_authorized: false, release_authorized: false, final_eligible: false,
    current_candidate_coverage: [] } } as const;
}

/** 公开给操作员的预览只展示所测范围，完整计划由另一个私有授权通道提供。 */
export async function previewCurrentPhasePlan(...args: Parameters<typeof readCurrentPhasePlanForQA>) {
  return (await readCurrentPhasePlanForQA(...args)).summary;
}
