import { parseReviewDecisionProposal, type ReviewDecisionProposal } from "@egap/contracts";
import type { PoolClient } from "pg";
import { planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import type { PhaseReviewSnapshot } from "./phase-handoff.js";
import type { ProjectReviewAdmission } from "./registered-review.js";
import { capabilityFirst, currentPlanReady, currentSelection, expandReviewModelBody, phasePlanReviewScope, reviewPlanBasis } from "./review-profile.js";
import { digest, requireThat, sha, validateBundle, type ReleaseBundle, type RunState } from "./types.js";

/** App 在同一 PostgreSQL 只读截面读取当前审查和原回执，避免用历次运行拼一份计划。 */
export async function readPhasePreviewSnapshot(client: Pick<PoolClient, "query">, runId: string): Promise<PhaseReviewSnapshot> {
  const run = (await client.query<PhaseReviewSnapshot["run"]>(
    "SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=$1", [runId])).rows[0];
  requireThat(run, "GITHUB_PHASE_PREVIEW_RUNTIME_NOT_FOUND", 404);
  const operations = (await client.query<PhaseReviewSnapshot["operations"][number]>(
    "SELECT id,proposal_id,proposal,status,result FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at,id LIMIT 257", [runId])).rows;
  const calls = (await client.query<PhaseReviewSnapshot["calls"][number]>(
    "SELECT id,status,basis,context_ref,applied,proposal,raw_response FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id LIMIT 129", [runId])).rows;
  const { at } = (await client.query<{ at: Date }>("SELECT transaction_timestamp() AS at")).rows[0]!;
  return { run, operations, calls, observed_at: at.toISOString() };
}

type Origin = PhaseReviewSnapshot["calls"][number];

/** 供阶段和纯函数计划交接回放原模型 wire。只输出原回复的摘要，实际提案取自同一账本。 */
export function verifyPlanOrigin(proposal: ReviewDecisionProposal, calls: Origin[], bundle: ReleaseBundle, state: RunState,
  codePrefix = "GITHUB_PHASE_PREVIEW") {
  const candidates = calls.filter(call => call.status === "COMPLETED" && call.applied && digest(call.proposal) === digest(proposal));
  const origin = candidates[0];
  requireThat(candidates.length === 1 && origin && origin.basis === proposal.based_on_decision_revision &&
    origin.context_ref === proposal.context_view_ref && proposal.candidate_epoch === state.candidate_epoch &&
    typeof origin.raw_response === "string", codePrefix + "_MODEL_ORIGIN_MISMATCH");
  try {
    const response = JSON.parse(origin.raw_response);
    const body = JSON.parse(response.message.content);
    const identity = { schema_version: proposal.schema_version, proposal_id: proposal.proposal_id,
      based_on_decision_revision: proposal.based_on_decision_revision, candidate_epoch: proposal.candidate_epoch,
      context_view_ref: proposal.context_view_ref };
    requireThat(response.model === state.identities?.model_name && response.done === true && !response.error &&
      body && typeof body === "object" && !Array.isArray(body) && Object.keys(identity).every(key => !Object.hasOwn(body, key)),
    codePrefix + "_MODEL_RESPONSE_MISMATCH");
    const replayed = parseReviewDecisionProposal({ ...expandReviewModelBody(body, bundle, state), ...identity });
    requireThat(digest(replayed) === digest(proposal), codePrefix + "_MODEL_RESPONSE_MISMATCH");
  } catch {
    requireThat(false, codePrefix + "_MODEL_RESPONSE_MISMATCH");
  }
  return { model_call_id: origin.id, raw_response_sha256: sha(origin.raw_response) };
}

/**
 * GitHub 安装的只读预览沿用 Runtime 的规则、计划编译和作用范围计算。
 * 这个协议独立于本地 QA 许可的版本绑定，避免部署 App 改动时影响既有原生证据重建。
 */
export function buildGitHubPhasePlanPreview(snapshot: PhaseReviewSnapshot,
  expected: { run_id: string; baseline_sha: string; candidate_sha: string }, project: ProjectReviewAdmission) {
  const { run, operations, calls } = snapshot;
  const { state } = run;
  const bundle = validateBundle(run.bundle);
  requireThat(project.profile.repository.kind === "GITHUB_PULL_REQUEST" && state.review_task?.source.kind === "GITHUB_PULL_REQUEST" &&
    state.project_scope_sha256 === project.scopeDigest && state.identities?.registered_review_profile_sha256 === project.profileDigest &&
    expected.run_id === run.id && state.run_id === run.id && bundle.schema_version === 2 && bundle.product_binding?.schema_version === 2 &&
    bundle.baseline_sha === expected.baseline_sha && bundle.candidate_sha === expected.candidate_sha &&
    run.bundle_digest === digest(bundle) && !bundle.phase_result_source && !bundle.repair_recheck_source, "GITHUB_PHASE_PREVIEW_TASK_MISMATCH");
  const task = project.admit(bundle, state.review_task);
  requireThat(state.status === "PLANNED" && state.stop_reason === "SCOPED_PLAN_ACCEPTED" &&
    operations.length <= 256 && calls.length <= 128 &&
    operations.every(op => ["COMPLETED", "REJECTED", "CANCELLED"].includes(op.status)) &&
    calls.every(call => ["COMPLETED", "INVALID", "FAILED", "CANCELLED"].includes(call.status)), "GITHUB_PHASE_PREVIEW_RUN_UNSETTLED");
  requireThat(currentPlanReady(bundle, state), "GITHUB_PHASE_PREVIEW_PLAN_STALE");
  const cycle = state.review_cycle!;
  const draft = cycle.draft!;
  const planScope = phasePlanReviewScope(bundle, state);
  requireThat(draft.phase_plan && planScope && cycle.accepted_plan_ref === draft.ref, "GITHUB_PHASE_PREVIEW_PHASE_PLAN_REQUIRED");
  const drafts = operations.filter(op => "plan:" + op.id === draft.ref && op.status === "COMPLETED");
  const accepts = operations.filter(op => op.status === "COMPLETED" &&
    (op.proposal as { action_kind?: string })?.action_kind === "ACCEPT_PLAN");
  const planned = drafts[0], closed = accepts[0];
  requireThat(drafts.length === 1 && planned && accepts.length === 1 && closed, "GITHUB_PHASE_PREVIEW_OPERATION_MISMATCH");
  const captured = parseReviewDecisionProposal(planned.proposal);
  const accepted = parseReviewDecisionProposal(closed.proposal);
  requireThat(captured.action_kind === "PLAN_DRAFT" && captured.proposal_id === planned.proposal_id &&
    digest(captured) === digest(draft.proposal) && accepted.action_kind === "ACCEPT_PLAN" && accepted.proposal_id === closed.proposal_id &&
    accepted.payload.draft_ref === draft.ref && accepted.payload.draft_digest === draft.digest &&
    captured.based_on_decision_revision < accepted.based_on_decision_revision &&
    accepted.based_on_decision_revision < state.decision_basis_revision &&
    planned.result?.status === "BOUND_PLAN" && closed.result?.status === "PLAN_ACCEPTED_FOR_REVIEW" &&
    [planned, closed].every(op => op.result?.draft_ref === draft.ref && op.result?.draft_digest === draft.digest),
  "GITHUB_PHASE_PREVIEW_OPERATION_MISMATCH");

  const product = bundle.product_binding.product_id;
  validatePlanningAuthority(bundle.planning_contracts ?? [], product, bundle.catalog_commit);
  verifyCapabilitySource(product);
  const compilation = planningForBundle(bundle).compile(bundle, captured, state.planning_confirmation);
  const plan = compilation.phase_plan;
  const selection = currentSelection(bundle, state);
  requireThat(compilation.status === "BOUND_PLAN" && plan && draft.compiled === null,
    "GITHUB_PHASE_PREVIEW_COMPILED_PLAN_MISMATCH");
  // PostgreSQL JSONB 会省略未设置的字段。先对照实际保存的计划形状，再用编译原对象核对 Runtime 草案指纹。
  const planOnWire = JSON.parse(JSON.stringify(plan)) as typeof plan;
  requireThat(
    [draft.phase_plan, planned.result?.compiled_phase_plan, closed.result?.compiled_phase_plan]
      .every(value => digest(value ?? null) === digest(planOnWire)) &&
    [draft.planning_semantics, planned.result?.planning_semantics, closed.result?.planning_semantics]
      .every(value => digest(value ?? null) === digest(compilation.planning_semantics ?? null)) &&
    draft.digest === digest({ basis: reviewPlanBasis(bundle, state), draft: captured.payload.draft, compiled: null, phase: plan,
      ...(capabilityFirst(state) ? { selection: { ref: selection!.ref, digest: selection!.digest } } : {}) }),
  "GITHUB_PHASE_PREVIEW_COMPILED_PLAN_MISMATCH");
  const origins = [captured, accepted].map(proposal => verifyPlanOrigin(proposal, calls, bundle, state));
  // 原摘要的字段保持稳定，同时交给独立原生准入端重算来源身份。
  const basis = { kind: "GITHUB_PHASE_PLAN_QA_PREVIEW", run_id: run.id, bundle_digest: run.bundle_digest,
    task, plan_digest: draft.digest, accepted_operation_id: closed.id, origins } as const;
  return { status: "GITHUB_PHASE_PLAN_READY_FOR_QA_PREVIEW", binding_digest: digest(basis), basis, plan: planOnWire, planScope } as const;
}
