import { parseReviewDecisionProposal } from "@egap/contracts";
import { capabilityContract, capabilityContractDigest, planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import { assessDraftSourceContrast, sourceContrastAssertion } from "./capability-selection.js";
import type { PhaseReviewSnapshot } from "./phase-handoff.js";
import { fixtureForecastRelations } from "./plan-semantics.js";
import { verifyPlanOrigin } from "./phase-plan-preview.js";
import { validateConfirmation } from "./planning-confirmation.js";
import { capabilityFirst, currentPlanReady, currentSelection, reviewPlanBasis } from "./review-profile.js";
import { digest, requireThat, validateBundle } from "./types.js";

interface ExpectedCommercialPlan {
  readonly run_id: string;
  readonly bundle_digest: string;
  readonly baseline_sha: string;
  readonly candidate_sha: string;
}

/**
 * 只读本地账本 → 原选择、草案和接受回执 → 当前编译器与已读对照 → 冻结两组精确输入。
 * 供受信操作员准备隔离组件检查。GitHub 任务和需要重新授权的企业材料走各自的准入，
 * 这条路径不取得执行许可、当前候选覆盖或发布资格。
 */
export function buildCommercialPlanHandoff(snapshot: PhaseReviewSnapshot, expected: ExpectedCommercialPlan) {
  const { run, operations, calls } = snapshot, { state } = run;
  const bundle = validateBundle(run.bundle);
  const product = bundle.product_binding?.product_id;
  requireThat(run.id === expected.run_id && state.run_id === run.id && bundle.schema_version === 2 &&
    bundle.task_mode === "RELEASE_VERIFICATION" && (product === undefined || product === "evid-support") &&
    bundle.baseline_sha === expected.baseline_sha && bundle.candidate_sha === expected.candidate_sha &&
    run.bundle_digest === expected.bundle_digest && digest(bundle) === expected.bundle_digest,
  "COMMERCIAL_HANDOFF_TASK_MISMATCH");
  requireThat(!bundle.phase_result_source && !bundle.repair_recheck_source && !bundle.external_sources?.length &&
    !state.review_task && !state.project_scope_sha256 && !state.identities?.registered_review_profile_sha256,
  "COMMERCIAL_HANDOFF_LOCAL_CALIBRATION_REQUIRED");
  requireThat(state.status === "PLANNED" && state.stop_reason === "SCOPED_PLAN_ACCEPTED" && capabilityFirst(state),
    "COMMERCIAL_HANDOFF_NOT_ACCEPTED");
  requireThat(operations.length <= 256 && calls.length <= 128 &&
    new Set(operations.map(row => row.id)).size === operations.length && new Set(calls.map(row => row.id)).size === calls.length &&
    operations.every(row => ["COMPLETED", "REJECTED", "CANCELLED"].includes(row.status)) &&
    calls.every(row => ["COMPLETED", "INVALID", "FAILED", "CANCELLED"].includes(row.status)),
  "COMMERCIAL_HANDOFF_LEDGER_UNSETTLED");
  validatePlanningAuthority(bundle.planning_contracts, product, bundle.catalog_commit);
  verifyCapabilitySource(product);
  if (state.planning_confirmation) validateConfirmation(bundle, state.planning_confirmation);

  const cycle = state.review_cycle, draft = cycle?.draft, selection = currentSelection(bundle, state);
  requireThat(draft && selection && selection.capability_ref === capabilityContract.capability_ref &&
    currentPlanReady(bundle, state) && cycle?.accepted_plan_ref === draft.ref && !draft.phase_plan && draft.compiled,
  "COMMERCIAL_HANDOFF_CURRENT_PURE_PLAN_REQUIRED");
  const completed = operations.filter(row => row.status === "COMPLETED");
  const find = (match: (row: typeof completed[number]) => boolean) => {
    const rows = completed.filter(match);
    requireThat(rows.length === 1, "COMMERCIAL_HANDOFF_OPERATION_MISMATCH");
    const op = rows[0]!, proposal = parseReviewDecisionProposal(op.proposal);
    requireThat(proposal.proposal_id === op.proposal_id, "COMMERCIAL_HANDOFF_OPERATION_MISMATCH");
    return { op, proposal, origin: verifyPlanOrigin(proposal, calls, bundle, state, "COMMERCIAL_HANDOFF") };
  };
  const selected = find(row => `selection:${row.id}` === selection.ref);
  const captured = find(row => `plan:${row.id}` === draft.ref);
  const accepted = find(row => (row.proposal as { action_kind?: string })?.action_kind === "ACCEPT_PLAN");
  const basis = reviewPlanBasis(bundle, state);
  requireThat(selected.proposal.action_kind === "SELECT_CAPABILITY" && captured.proposal.action_kind === "PLAN_DRAFT" &&
    accepted.proposal.action_kind === "ACCEPT_PLAN" && digest(selected.proposal) === digest(selection.proposal) &&
    selected.op.result?.status === "CAPABILITY_SELECTED" && selected.op.result.selection_digest === selection.digest &&
    selection.contract_digest === capabilityContractDigest && selection.digest === digest({ basis,
      selection: selected.proposal.payload.selection, contract_digest: capabilityContractDigest }) &&
    digest(captured.proposal) === digest(draft.proposal) && captured.op.result?.status === "BOUND_PLAN" &&
    accepted.op.result?.status === "PLAN_ACCEPTED_FOR_REVIEW" &&
    digest(accepted.proposal.payload) === digest({ draft_ref: draft.ref, draft_digest: draft.digest }) &&
    [captured, accepted].every(({ op }) => op.result?.draft_ref === draft.ref && op.result?.draft_digest === draft.digest) &&
    selected.proposal.based_on_decision_revision < captured.proposal.based_on_decision_revision &&
    captured.proposal.based_on_decision_revision < accepted.proposal.based_on_decision_revision &&
    accepted.proposal.based_on_decision_revision < state.decision_basis_revision, "COMMERCIAL_HANDOFF_OPERATION_MISMATCH");

  const compilation = planningForBundle(bundle).compile(bundle, captured.proposal, state.planning_confirmation);
  const plan = compilation.binding?.compiled_plan, compiled = compilation.proposal?.payload;
  const baselineReview = plan?.baseline_source_review;
  const semantics = "planning_semantics" in compilation ? compilation.planning_semantics ?? null : null;
  // 原接受只代表模型同意计划。重新验证对照和规范断言，防止读回已失效、被替换的业务参数。
  requireThat(compilation.status === "BOUND_PLAN" && compilation.binding?.dispatch_qualified === false && compiled &&
    plan?.execution_mode === "PURE_FIXTURE" && plan.contract_sha256 === capabilityContractDigest &&
    !assessDraftSourceContrast(bundle, state, captured.proposal.payload.draft).length &&
    digest(draft.compiled) === digest(compilation.proposal) &&
    [captured, accepted].every(({ op }) => digest(op.result?.compiled_check ?? null) === digest(compiled) &&
      digest(op.result?.baseline_source_review ?? null) === digest(baselineReview ?? null)) &&
    [draft.planning_semantics, captured.op.result?.planning_semantics, accepted.op.result?.planning_semantics]
      .every(value => digest(value ?? null) === digest(semantics)) &&
    digest(draft.baseline_source_review ?? null) === digest(baselineReview ?? null) &&
    draft.digest === digest({ basis, draft: captured.proposal.payload.draft, compiled, phase: null,
      ...(baselineReview ? { baseline_source_review: baselineReview } : {}),
      selection: { ref: selection.ref, digest: selection.digest } }), "COMMERCIAL_HANDOFF_COMPILATION_MISMATCH");
  const draftSpec = captured.proposal.payload.draft;
  const output = (capabilityContract.outputs as Record<string, unknown>[]).find(row => row.field === selection.observation_field);
  const controls = draftSpec.control_forecasts && output && fixtureForecastRelations(output, draftSpec)?.decoded_controls;
  requireThat(!draftSpec.control_forecasts || controls, "COMMERCIAL_HANDOFF_CONTROL_FORECAST_MISMATCH");
  const binding = { ...expected, candidate_epoch: state.candidate_epoch, event_seq: state.event_seq,
    product_binding: bundle.product_binding ?? null, accepted_operation_id: accepted.op.id,
    draft_ref: draft.ref, draft_digest: draft.digest, selection_digest: selection.digest,
    ...(draftSpec.control_comparisons ? { control_comparisons: draftSpec.control_comparisons } : {}),
    ...(controls ? { control_forecasts: controls } : {}),
    normative_assertion: sourceContrastAssertion(bundle, state, selection.diff_ref, selection.capability_ref,
      selection.requirement_ref, selection.observation_field) ?? null,
    origins: [selected.origin, captured.origin, accepted.origin], plan };
  return { schema_version: 1, status: "COMMERCIAL_PLAN_REVALIDATED", binding, binding_digest: digest(binding),
    observed_at: snapshot.observed_at, execution_authorized: false, current_candidate_coverage: [],
    final_eligible: false, release_authorized: false } as const;
}
