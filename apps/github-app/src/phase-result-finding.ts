import type { ReviewTask } from "@egap/contracts";
import { ProjectReviewAdmission, digest } from "@egap/verify-runtime";
import { assessPhaseFinding, isSaasAdmissionProfile, phaseFindingPolicyDigest, saasReevaluationAdmissionPolicyDigest,
  validateBundle, type Json, type PhaseResultTaskBinding, type ReleaseBundle, type RunState } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";
import { previewGitHubNativePhaseResult } from "./native-phase-result.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";
import type { GitHubPhaseResultRegistration } from "./phase-result-review-store.js";
import type { ReviewScope } from "./review-store.js";
import type { GitHubRepairBrief } from "../../review-workbench/src/github-repair-source.js";

type PhasePlan = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>;
export interface PhaseFindingView {
  status: "SCOPED_FINDING_REGISTERED";
  run_id: string;
  finding_ref: string;
  basis_ref: string;
  obligation_ref: string;
  candidate_sha: string;
  native_evidence_digest: string;
  result_materials_digest: string;
  evidence_material_refs: string[];
}
export type GitHubPhaseFindingReader = (plan: PhasePlan, permitId: string, nativeDigest: string) => Promise<PhaseFindingView | null>;

interface VerifiedFinding {
  projection: PhaseFindingView;
  bundle: ReleaseBundle;
  source: PhaseResultTaskBinding;
  basis: NonNullable<ReturnType<typeof assessPhaseFinding>["basis"]>;
  task: ReviewTask;
}

/** 当前 PR 的原生结果核对 → App 账本 → Runtime 原 Finding 复核。只读页面不启动 Worker 或结算调用。 */
export function createGitHubPhaseFindingReader(inbox: GitHubInbox, project: ProjectReviewAdmission,
  scope: ReviewScope): GitHubPhaseFindingReader {
  const read = resolveGitHubPhaseFinding(inbox, project, scope);
  return async (...args) => (await read(...args))?.projection ?? null;
}

function resolveGitHubPhaseFinding(inbox: GitHubInbox, project: ProjectReviewAdmission, scope: ReviewScope) {
  return async (plan: PhasePlan, permitId: string, nativeDigest: string): Promise<VerifiedFinding | null> => {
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
          AND (SELECT count(*) FROM verify_runtime.calls c WHERE c.run_id=v.id AND c.status='COMPLETED'
            AND c.applied AND c.proposal=o.proposal)=1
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
    const projection = { status: "SCOPED_FINDING_REGISTERED", run_id: row.run_id, finding_ref: `finding:${row.operation_id}`,
      basis_ref: basis.ref, obligation_ref: basis.obligation_ref, candidate_sha: basis.candidate_sha,
      native_evidence_digest: nativeDigest, result_materials_digest: source.evidence_digest,
      evidence_material_refs: basis.evidence_material_refs } as const;
    return { projection, bundle, source, basis, task };
  };
}

/** 受信 Finding → 当前 PR 的源码范围草案。让源码负责人审阅准确输入和独立复验条件。 */
export async function previewGitHubRepairDraft(inbox: GitHubInbox, project: ProjectReviewAdmission, scope: ReviewScope,
  findingRef: string, readPlan: () => Promise<PhasePlan>, readOriginal: () => Promise<Json>) {
  return previewScopedGitHubRepair(inbox, project, scope, findingRef, readPlan, readOriginal, buildGitHubRepairDraft);
}

async function previewScopedGitHubRepair<T>(inbox: GitHubInbox, project: ProjectReviewAdmission, scope: ReviewScope,
  findingRef: string, readPlan: () => Promise<PhasePlan>, readOriginal: () => Promise<Json>,
  build: (verified: VerifiedFinding, plan: PhasePlan) => T) {
  const read = resolveGitHubPhaseFinding(inbox, project, scope);
  let draft: T | undefined;
  // 使用与 QA 页面相同的原许可和 PR 校验。原件或 PR 在装配期间变化时，草案不会返回。
  await previewGitHubNativePhaseResult(readPlan, readOriginal, async (plan, permitId, nativeDigest) => {
    const verified = await read(plan, permitId, nativeDigest);
    if (verified?.projection.finding_ref !== findingRef)
      throw new GitHubAppError("GITHUB_REPAIR_DRAFT_FINDING_NOT_CURRENT", 409);
    draft = build(verified, plan);
    return verified.projection;
  });
  if (draft === undefined) throw new GitHubAppError("GITHUB_REPAIR_DRAFT_FINDING_NOT_CURRENT", 409);
  return draft;
}

/** 只读 App 安装 → 已证实 Finding → 可登记为源码负责人待审的输入。旧操作员草案保留原字节契约。 */
export async function previewGitHubRepairBrief(inbox: GitHubInbox, project: ProjectReviewAdmission, scope: ReviewScope,
  findingRef: string, readPlan: () => Promise<PhasePlan>, readOriginal: () => Promise<Json>): Promise<GitHubRepairBrief> {
  const { buildSaasAdmissionRepairContext } = await import(
    new URL("../../review-workbench/dist/repair-behavior-context.js", import.meta.url).href) as
      typeof import("../../review-workbench/src/repair-behavior-context.js");
  return previewScopedGitHubRepair(inbox, project, scope, findingRef, readPlan, readOriginal, (verified, plan) => {
    const preview = buildGitHubRepairDraft(verified, plan);
    const { bundle, basis, task, source } = verified;
    const product = bundle.product_binding, witness = basis.independent_admission_witness as Json;
    if (!product || basis.requirement_ref !== "R6" || typeof witness.witness_digest !== "string")
      throw new GitHubAppError("GITHUB_REPAIR_BRIEF_SCOPE_UNSUPPORTED", 409);
    // 审批及复验延用同一 R6 判定口径。编码器只收到经投影的业务观察，不接收 Job 身份或原始 QA 输入。
    const body = { schema_version: 1, kind: "PROPOSED_REPAIR_BRIEF", authority: "GITHUB_SCOPED_VERIFICATION",
      github_origin: { task, permit_id: source.permit_id, snapshot_sha256: preview.source.snapshot_sha256,
        native_evidence_digest: preview.recheck.native_evidence_digest },
      review_run_id: preview.review_run_id, original_plan_run_id: preview.parent_run_id, review_bundle_digest: preview.review_bundle_digest,
      project: { ...preview.project, profile_digest: project.profileDigest },
      source: { product_id: product.product_id, repository: product.repository_url,
        baseline: task.comparison.baseline, candidate: task.comparison.candidate },
      finding: { ...preview.finding, requirement_ref: basis.requirement_ref, basis_digest: basis.digest, observed: basis.actual },
      proposed_source_paths: preview.proposed_source_paths,
      recheck: { original_plan_binding_digest: source.plan_binding_digest, observation_field: basis.observation_field,
        expected_value: basis.expected_value, main_case: basis.main_case, control_case: basis.control_case,
        acceptance_assertion: basis.assertion, evidence_digest: source.evidence_digest,
        source_result_protocol: "saas-reevaluation-admission-v1", admission_witness_digest: witness.witness_digest,
        behavior_context: buildSaasAdmissionRepairContext(bundle, basis.evidence_material_refs, witness),
        materials: preview.recheck.material_refs, requires_new_candidate_and_independent_run: true },
      authorization_status: "PENDING_REVIEW", repair_authorized: false, release_authorized: false } as const;
    const fingerprint = digest(body);
    return { ...body, brief_ref: `repair-brief:${fingerprint}`, brief_digest: fingerprint };
  });
}

function buildGitHubRepairDraft(verified: VerifiedFinding, plan: PhasePlan) {
  const { bundle, source, projection, basis, task } = verified;
  if (basis.obligation_ref !== "R6:NEW_FACTS_NEW_ASSESSMENT" || !basis.independent_admission_witness ||
      basis.baseline_relation !== "BASELINE_SATISFIES_CANDIDATE_VIOLATES")
    throw new GitHubAppError("GITHUB_REPAIR_DRAFT_SCOPE_UNSUPPORTED", 409);
  const relevant = bundle.materials.filter(item => basis.evidence_material_refs.includes(item.material_ref));
  const [diff, extra] = relevant.filter(item => item.kind === "UNTRUSTED_DIFF");
  const matchingChanges = bundle.changes.filter(change => change.diff_material_ref === diff?.material_ref);
  const change = matchingChanges[0];
  const candidate = bundle.materials.find(item => item.kind === "CANDIDATE_SOURCE" && item.material_ref === change?.candidate_material_ref);
  // 路径来自该反例绑定的唯一实际 diff 和候选 blob，模型理由无法扩大候选补丁范围。
  if (!diff || extra || matchingChanges.length !== 1 || !candidate || !candidate.source_path ||
      candidate.git_commit !== task.comparison.candidate.commit || diff.git_commit !== candidate.git_commit ||
      candidate.source_path !== diff.source_path || candidate.path !== change?.path)
    throw new GitHubAppError("GITHUB_REPAIR_DRAFT_SOURCE_NOT_BOUND", 409);
  const body = { schema_version: 1, kind: "PROPOSED_GITHUB_REPAIR_BRIEF", authorization_status: "PENDING_SOURCE_OWNER_REVIEW",
    project: { tenant_id: task.tenant_id, project_id: task.project_id, business_pack: task.business_pack },
    source: { ...task.source, comparison: task.comparison, snapshot_sha256: plan.draft.binding.snapshot_sha256 },
    review_run_id: projection.run_id, parent_run_id: source.parent_run_id, review_bundle_digest: digest(bundle),
    finding: { ref: projection.finding_ref, basis_ref: basis.ref, obligation_ref: basis.obligation_ref,
      requirement_ref: basis.requirement_ref, root_cause: "NOT_ESTABLISHED" },
    proposed_source_paths: [{ path: candidate.source_path, candidate_sha256: candidate.sha256,
      diff_material_ref: diff.material_ref, diff_sha256: diff.sha256 }],
    recheck: { observation_field: basis.observation_field, expected_value: basis.expected_value,
      main_case: basis.main_case, control_case: basis.control_case, observed: basis.actual,
      native_evidence_digest: projection.native_evidence_digest, result_materials_digest: source.evidence_digest,
      material_refs: relevant.map(({ material_ref, sha256 }) => ({ material_ref, sha256 })),
      requires_new_candidate_and_independent_run: true },
    repair_authorized: false, final_eligible: false, release_authorized: false } as const;
  const fingerprint = digest(body);
  return { ...body, brief_ref: `github-repair-brief:${fingerprint}`, brief_digest: fingerprint };
}
