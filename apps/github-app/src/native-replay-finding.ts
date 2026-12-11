import { createHash } from "node:crypto";
import { digest, saasPostReevaluationPlanning, validateBundle, type Json, type ReleaseBundle } from "@egap/verify-runtime/review-inputs";
import type { GitHubReplayRepairBrief } from "../../review-workbench/src/github-replay-repair-source.js";
import type { NativeReplayReviewHandoff } from "../../review-workbench/src/native-replay-workbench.js";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";
import { withCurrentGitHubReplay, type BoundGitHubReplay } from "./native-replay-preview.js";

const hash = /^[a-f0-9]{64}$/;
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
      // 原生实验账本用请求身份的摘要标识操作。同一个 Job 可以返回相同正文，因此只要求操作 ID 各自唯一。
      requireThat(operationRefs.every(ref => typeof ref === "string" && hash.test(ref)) &&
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

/** 通过已验计划的 bundle 摘要读取原冻结输入，不重新装配或写入 Runtime。 */
async function readFindingBundle(inbox: Pick<GitHubInbox, "pool">, { current }: BoundGitHubReplay) {
  const basis = current.draft.native_source.plan_basis;
  const { rows: [saved] } = await inbox.pool.query<{ bundle: unknown }>(
    "SELECT bundle FROM verify_runtime.runs WHERE id=$1 AND bundle_digest=$2", [basis.run_id, basis.bundle_digest]);
  requireThat(saved, "GITHUB_R6_REPLAY_FINDING_BUNDLE_UNAVAILABLE");
  return validateBundle(saved.bundle);
}

/** 操作员只读预览。调用方仍用实时 Reader 完成最终的 PR 复核。 */
export function previewGitHubReplayFinding(inbox: Pick<GitHubInbox, "pool">, readPlan: Parameters<typeof withCurrentGitHubReplay>[0],
  readComparison: Parameters<typeof withCurrentGitHubReplay>[1]) {
  return withCurrentGitHubReplay(readPlan, readComparison, async bound => assessReplayFinding(bound, await readFindingBundle(inbox, bound)));
}

/**
 * 专用读凭据 → 独立 Finding 和同一 Graph 回执 → 源码负责人待审对象。只将必要的条款与业务
 * 观察交给编码侧。Graph 用于证明材料确实回流，模型文字不进入 Finding 或修复权限。
 */
export function previewGitHubReplayRepairBrief(inbox: Pick<GitHubInbox, "pool">, profileDigest: string, findingRef: string,
  readPlan: Parameters<typeof withCurrentGitHubReplay>[0], readReview: () => Promise<NativeReplayReviewHandoff>): Promise<GitHubReplayRepairBrief> {
  return withCurrentGitHubReplay(readPlan, readReview, async (bound, handoff) => {
    const bundle = await readFindingBundle(inbox, bound);
    const output = assessReplayFinding(bound, bundle);
    requireThat(output.status === "GITHUB_R6_REPLAY_FINDING_READY_FOR_REVIEW" &&
      output.finding.ref === findingRef && output.finding.proposed_source_paths.length === 1,
    "GITHUB_R6_REPLAY_REPAIR_FINDING_NOT_CURRENT");
    const { finding } = output, { review } = handoff;
    requireThat(review.parent_run_id === finding.parent_run_id && review.run_id !== finding.parent_run_id &&
      review.readback_sha256 === finding.readback_sha256 &&
      review.plan_binding_sha256 === finding.accepted_native_plan_sha256 &&
      review.baseline.commit === finding.baseline.commit && review.candidate.commit === finding.candidate.commit &&
      review.graph.status === "PROPOSED" && hash.test(handoff.review_bundle_sha256) && hash.test(profileDigest),
    "GITHUB_R6_REPLAY_REPAIR_GRAPH_MISMATCH");
    const rule = bundle.materials.find(row => row.material_ref === finding.assertion.source_material_ref);
    requireThat(rule && rule.sha256 === finding.assertion.source_fragment_sha256 && Buffer.byteLength(rule.content) <= 4000);
    const task = bound.current.draft.native_source.plan_basis.task;
    const path = finding.proposed_source_paths[0]!;
    const materials = [{ material_ref: rule.material_ref, sha256: rule.sha256 },
      { material_ref: path.diff_material_ref, sha256: path.diff_sha256 }];
    const body = {
      schema_version: 1, kind: "PROPOSED_REPAIR_BRIEF", authority: "GITHUB_SCOPED_VERIFICATION",
      github_origin: {
        task, permit_id: finding.execution_permit_id, snapshot_sha256: finding.snapshot_sha256,
        native_evidence_digest: finding.readback_sha256,
        replay_review: { response_sha256: review.graph.response_sha256, mcp_read_ref: review.graph.mcp_read_ref },
      },
      project: { tenant_id: task.tenant_id, project_id: task.project_id, profile_digest: profileDigest, business_pack: task.business_pack },
      source: { product_id: finding.product_id, repository: finding.repository,
        baseline: task.comparison.baseline, candidate: task.comparison.candidate },
      review_run_id: review.run_id, original_plan_run_id: finding.parent_run_id, review_bundle_digest: handoff.review_bundle_sha256,
      finding: { ref: finding.ref, basis_ref: `finding-basis:${finding.finding_sha256}`, basis_digest: finding.finding_sha256,
        requirement_ref: finding.requirement_ref, obligation_ref: finding.obligation_ref, root_cause: finding.root_cause,
        observed: { baseline: { main: true, control: true }, candidate: { main: false, control: true } } },
      proposed_source_paths: [path],
      recheck: {
        source_result_protocol: "saas-post-reevaluation-replay-v1", original_plan_binding_digest: finding.accepted_native_plan_sha256,
        observation_field: "original_job_reused", expected_value: "true", main_case: finding.main_case, control_case: finding.control_case,
        acceptance_assertion: finding.assertion, evidence_digest: finding.readback_sha256,
        behavior_context: { kind: "READ_ONLY_SCOPED_R6_REPLAY_BEHAVIOR", rule: { material_ref: rule.material_ref, sha256: rule.sha256, excerpt: rule.content },
          baseline: [...bound.view.baseline.cases], candidate: [...bound.view.candidate.cases] },
        materials,
        requires_new_candidate_and_independent_run: true,
      },
      authorization_status: "PENDING_REVIEW", repair_authorized: false, release_authorized: false,
    } as const;
    const fingerprint = digest(body);
    return { ...body, brief_ref: `repair-brief:${fingerprint}`, brief_digest: fingerprint };
  });
}
