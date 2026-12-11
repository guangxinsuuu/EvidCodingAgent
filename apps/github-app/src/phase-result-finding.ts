import { ProjectReviewAdmission, digest } from "@egap/verify-runtime";
import { assessPhaseFinding, isSaasAdmissionProfile, phaseFindingPolicyDigest, saasReevaluationAdmissionPolicyDigest,
  validateBundle, type Json, type RunState } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";
import type { GitHubPhaseResultRegistration } from "./phase-result-review-store.js";
import type { ReviewScope } from "./review-store.js";

type PhasePlan = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>;
export type GitHubPhaseFindingReader = (plan: PhasePlan, permitId: string, nativeDigest: string) => Promise<{
  status: "SCOPED_FINDING_REGISTERED";
  run_id: string;
  finding_ref: string;
  basis_ref: string;
  obligation_ref: string;
  candidate_sha: string;
  native_evidence_digest: string;
  result_materials_digest: string;
  evidence_material_refs: string[];
} | null>;

/** 当前 PR 的原生结果核对 → App 账本 → Runtime 原 Finding 复核。只读页面不启动 Worker 或结算调用。 */
export function createGitHubPhaseFindingReader(inbox: GitHubInbox, project: ProjectReviewAdmission,
  scope: ReviewScope): GitHubPhaseFindingReader {
  return async (plan, permitId, nativeDigest) => {
    const { draft, summary } = plan;
    const parent = draft.native_source.plan_basis;
    const snapshot = await inbox.transaction(async client => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout='5s'");
      // 尚无结果 Worker 的安装仍可查看独立 QA。读取入口没有迁移或创建表的权限需求。
      const table = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('egap_github_app.phase_result_reviews') IS NOT NULL AS exists");
      if (!table.rows[0]?.exists) return [];
      const result = await client.query<{ run_id: string; binding: GitHubPhaseResultRegistration; state: RunState;
        bundle: unknown; bundle_digest: string; operation_id: string; recorded_basis: Json }>(`
        SELECT r.run_id,r.binding,v.state,v.bundle,v.bundle_digest,o.id AS operation_id,o.result->'finding'->'basis' AS recorded_basis
        FROM egap_github_app.phase_result_reviews r
        JOIN verify_runtime.runs v ON v.id=r.run_id
        JOIN verify_runtime.operations o ON o.run_id=v.id AND o.status='COMPLETED' AND o.proposal->>'action_kind'='REPORT_FINDING'
          AND o.result->>'status'='SCOPED_FINDING_REGISTERED_FOR_REVIEW'
          AND o.result->'finding'->>'ref'='finding:'||o.id::text
          AND o.result->'finding'->>'ref'=v.state->'review_cycle'->>'registered_finding_ref'
        WHERE r.parent_run_id=$1 AND r.permit_id=$2 AND r.runtime_admitted AND r.superseded_at IS NULL
          AND r.binding->>'native_evidence_digest'=$3 AND r.binding->>'scope_sha256'=$4
          AND r.binding->>'profile_sha256'=$5 AND r.binding->>'snapshot_sha256'=$6 AND r.binding->>'parent_bundle_digest'=$7
          AND v.state->>'project_scope_sha256'=$4 AND v.state->'identities'->>'registered_review_profile_sha256'=$8
          AND v.state->>'status'='STOPPED' AND v.state->>'stop_reason'='SCOPED_FINDING_REGISTERED'
        LIMIT 2
      `, [summary.review_run_id, permitId, nativeDigest, scope.scope_sha256, scope.profile_sha256,
        draft.binding.snapshot_sha256, parent.bundle_digest, project.profileDigest]);
      return result.rows;
    });
    if (!snapshot.length) return null;
    const mismatch = () => new GitHubAppError("GITHUB_PHASE_FINDING_SCOPE_MISMATCH", 409);
    if (snapshot.length !== 1) throw mismatch();
    const row = snapshot[0]!, bundle = validateBundle(row.bundle), source = bundle.phase_result_source;
    if (!source || source.review_run_id !== row.run_id || source.parent_run_id !== summary.review_run_id ||
        source.permit_id !== permitId || source.parent_bundle_digest !== parent.bundle_digest || digest(bundle) !== row.bundle_digest)
      throw mismatch();
    // App 安装配置与 Runtime 项目身份分别校验。旧判定策略无法复核时仍可展示独立 QA 原件。
    if (row.state.identities?.phase_finding_policy_sha256 !== phaseFindingPolicyDigest ||
        isSaasAdmissionProfile(source.review_profile) &&
        row.state.identities.saas_reevaluation_admission_policy_sha256 !== saasReevaluationAdmissionPolicyDigest) return null;
    const task = new ProjectReviewAdmission(project.profile, digest(source)).admit(bundle, row.state.review_task);
    if (digest(task) !== digest(row.binding.task) || digest(task.source) !== digest(draft.binding.source) ||
        digest(task.comparison) !== digest(parent.task.comparison)) throw mismatch();

    // 读取实际写入的依据，并用当前受信规则重建。模型注解不进入页面响应。
    const comparison = bundle.materials.find(item => item.material_ref === source.materials[0]?.material_ref);
    if (!comparison) throw mismatch();
    const original = JSON.parse(comparison.content) as { plan_approval?: { github_native_evidence_digest?: string } };
    const { basis } = assessPhaseFinding(bundle, row.state);
    if (original.plan_approval?.github_native_evidence_digest !== nativeDigest || !basis ||
        digest(basis) !== digest(row.recorded_basis) || basis.requirement_ref !== summary.requirement_ref ||
        basis.obligation_ref !== summary.obligation_ref || basis.observation_field !== summary.observation_field) throw mismatch();
    return { status: "SCOPED_FINDING_REGISTERED", run_id: row.run_id, finding_ref: `finding:${row.operation_id}`,
      basis_ref: basis.ref, obligation_ref: basis.obligation_ref, candidate_sha: basis.candidate_sha,
      native_evidence_digest: nativeDigest, result_materials_digest: source.evidence_digest,
      evidence_material_refs: basis.evidence_material_refs };
  };
}
