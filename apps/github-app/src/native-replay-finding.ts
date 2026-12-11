import { createHash } from "node:crypto";
import { digest, saasPostReevaluationPlanning, validateBundle, type Json, type ReleaseBundle } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";
import { withCurrentGitHubReplay, type BoundGitHubReplay } from "./native-replay-preview.js";

const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
function requireThat(value: unknown, code = "GITHUB_R6_REPLAY_FINDING_EVIDENCE_MISMATCH"): asserts value {
  if (!value) throw new GitHubAppError(code, 409);
}

/**
 * 按已接受计划指向的唯一变更提议源码审阅范围。多文件改动仍可以形成反例，
 * 但这里无法为源码负责人推定完整修复边界，留待单独划定范围。
 */
function repairScope(bundle: ReleaseBundle, diffRef: unknown) {
  if (bundle.changes.length !== 1) return [];
  const change = bundle.changes[0]!;
  if (change.diff_material_ref !== diffRef) return [];
  const diff = bundle.materials.find(row => row.material_ref === diffRef && row.kind === "UNTRUSTED_DIFF");
  const before = bundle.materials.find(row =>
    row.material_ref === change.baseline_material_ref && row.kind === "BASELINE_SOURCE");
  const after = bundle.materials.find(row =>
    row.material_ref === change.candidate_material_ref && row.kind === "CANDIDATE_SOURCE");
  const path = after?.source_path;
  if (!diff || !before || !after || !path || !/^[A-Za-z0-9_./-]{1,512}$/.test(path) ||
      path.split("/").some(part => !part || part.startsWith(".")) ||
      before.git_commit !== bundle.baseline_sha || after.git_commit !== bundle.candidate_sha ||
      diff.git_commit !== after.git_commit ||
      [before, after, diff].some(row => row.source_path !== path || row.path !== change.path || sha(row.content) !== row.sha256))
    return [];
  return [{ path, baseline_sha256: before.sha256, candidate_sha256: after.sha256,
    diff_material_ref: diff.material_ref, diff_sha256: diff.sha256 }];
}

/**
 * App 当前 PR 和原许可 → 已冻结的业务条款 → 反例依据和源码范围。
 * 事前模型预测供校准，Finding 只用实际对照与条款。输出是待审材料，未登记源码批准。
 */
function assessReplayFinding({ current: { draft, summary }, original, view }: BoundGitHubReplay, bundle: ReleaseBundle) {
  const { plan } = draft.binding;
  const parent = draft.native_source.plan_basis;
  const assertion = saasPostReevaluationPlanning.bindAssertion?.(bundle, String(summary.requirement_ref), String(summary.observation_field));
  requireThat(bundle.schema_version === 2 && bundle.product_binding?.schema_version === 2 &&
    bundle.product_binding.product_id === "evid-support" && bundle.product_binding.repository_url === draft.native_source.repository_url &&
    digest(bundle.product_binding.baseline) === digest(parent.task.comparison.baseline) &&
    digest(bundle.product_binding.candidate) === digest(parent.task.comparison.candidate) &&
    digest(bundle) === parent.bundle_digest && assertion?.status === "BOUND" &&
    digest(assertion.assertion) === digest(plan.normative_assertion) && summary.obligation_ref === assertion.assertion.obligation_ref &&
    plan.observation_stage === "observe.original.after_replay" && plan.required_predecessor_stage === "observe.j2",
  "GITHUB_R6_REPLAY_FINDING_POLICY_MISMATCH");
  if (!view.scoped_counterexample) return { status: "GITHUB_R6_REPLAY_NO_SCOPED_FINDING", result: view } as const;

  const sides = original.sides as Record<"baseline" | "candidate", Json>;
  requireThat(hash.test(String(sides.baseline.scenario_specs_sha256)) &&
    sides.baseline.scenario_specs_sha256 === sides.candidate.scenario_specs_sha256 &&
    hash.test(String(sides.baseline.recorded_executor_sha256)) &&
    sides.baseline.recorded_executor_sha256 === sides.candidate.recorded_executor_sha256);
  const allOperations = new Set<string>();
  const verifyWitness = (side: "baseline" | "candidate") => {
    const { cases, ...identity } = view[side];
    const rows = sides[side].observations as Json[];
    const observations = cases.map((observed, index) => {
      const row = rows[index]!;
      const operationRefs = [row.early_operation_ref, row.late_operation_ref];
      requireThat(operationRefs.every(ref => typeof ref === "string" && uuid.test(ref)) &&
        [row.early_receipt_sha256, row.late_receipt_sha256].every(value => typeof value === "string" && hash.test(value)));
      for (const ref of operationRefs as string[]) {
        requireThat(!allOperations.has(ref));
        allOperations.add(ref);
      }
      return { ...observed,
        early_operation_ref: String(row.early_operation_ref), early_receipt_sha256: String(row.early_receipt_sha256),
        late_operation_ref: String(row.late_operation_ref), late_receipt_sha256: String(row.late_receipt_sha256) };
    });
    return { ...identity, observations };
  };
  const baseline = verifyWitness("baseline"), candidate = verifyWitness("candidate");
  const body = {
    schema_version: 1, scope: "LOCAL_CALIBRATION", root_cause: "NOT_ESTABLISHED",
    parent_run_id: view.review_run_id, parent_bundle_sha256: parent.bundle_digest, source: view.source,
    product_id: bundle.product_binding.product_id, repository: bundle.product_binding.repository_url,
    snapshot_sha256: view.snapshot_sha256, plan_binding_sha256: view.plan_binding_sha256,
    qa_approval_binding_sha256: view.approval_binding_sha256, execution_permit_id: view.execution_permit_id,
    execution_permit_binding_sha256: view.execution_permit_binding_sha256,
    readback_sha256: view.readback_sha256, accepted_native_plan_sha256: String(original.accepted_plan_binding_sha256),
    requirement_ref: "R6", obligation_ref: view.obligation_ref, assertion: assertion.assertion,
    main_case: "after_reevaluation", control_case: "before_reevaluation", baseline, candidate,
    regression_cases: candidate.observations.filter(row => !row.after_reevaluation).map(row => row.case),
    proposed_source_paths: repairScope(bundle, plan.diff_ref),
    repair_authorized: false, final_eligible: false, release_authorized: false, current_candidate_coverage: [],
  } as const;
  const binding = digest(body);
  return { status: "GITHUB_R6_REPLAY_FINDING_READY_FOR_REVIEW", finding: { ...body, ref: `replay-finding:${binding}`,
    finding_sha256: binding }, forecast_matched: view.forecast_matched } as const;
}

/** 通过已验计划的 bundle 摘要读取原冻结输入。调用方仍用实时 Reader 完成最终的 PR 复核。 */
export function previewGitHubReplayFinding(inbox: Pick<GitHubInbox, "pool">, readPlan: Parameters<typeof withCurrentGitHubReplay>[0],
  readComparison: Parameters<typeof withCurrentGitHubReplay>[1]) {
  return withCurrentGitHubReplay(readPlan, readComparison, async bound => {
    const basis = bound.current.draft.native_source.plan_basis;
    const { rows: [saved] } = await inbox.pool.query<{ bundle: unknown }>(
      "SELECT bundle FROM verify_runtime.runs WHERE id=$1 AND bundle_digest=$2", [basis.run_id, basis.bundle_digest]);
    requireThat(saved, "GITHUB_R6_REPLAY_FINDING_BUNDLE_UNAVAILABLE");
    return assessReplayFinding(bound, validateBundle(saved.bundle));
  });
}
