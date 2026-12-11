import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";

type CurrentPlan = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>;
type ReadCurrent = () => Promise<CurrentPlan>;
type ReplayComparison = { result: Json; parent_bundle_sha256: string };
const hash = /^[a-f0-9]{64}$/;
const trial = /^r6-replay-[a-f0-9]{24}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const labels = ["late_usage", "post_claim_usage"] as const;
function record(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireThat(value: unknown, code = "GITHUB_R6_REPLAY_RESULT_SCOPE_MISMATCH"): asserts value {
  if (!value) throw new GitHubAppError(code, 409);
}

/** 将原生对照与本轮 App 已复验的 PR 和接受计划配对。返回内部原件供限定 Finding 复核。 */
function bindGitHubReplay(current: CurrentPlan, comparison: ReplayComparison) {
  const { summary, draft } = current;
  requireThat(summary.observation_field === "original_job_reused" &&
    summary.main_case === "after_reevaluation" && summary.control_case === "before_reevaluation",
    "GITHUB_R6_REPLAY_CURRENT_PLAN_REQUIRED");
  const { result, parent_bundle_sha256 } = comparison;
  const basis = draft.native_source.plan_basis, approved = result.github_approval;
  const { readback_sha256, ...body } = result;
  requireThat(parent_bundle_sha256 === basis.bundle_digest && result.run_id === summary.review_run_id &&
    result.baseline_sha === summary.baseline_sha && result.candidate_sha === summary.candidate_sha &&
    result.status === "POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS" && result.schema_version === 1 &&
    result.scope === "GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN" && result.executed_by_this_plan === true &&
    result.final_eligible === false && result.release_authorized === false &&
    Array.isArray(result.current_candidate_coverage) && result.current_candidate_coverage.length === 0 &&
    readback_sha256 === digest(body) && uuid.test(String(result.execution_permit_id)) &&
    hash.test(String(result.execution_permit_binding_sha256)) && hash.test(String(result.accepted_plan_binding_sha256)) &&
    record(approved) && hash.test(String(approved.approval_binding_sha256)) && digest(approved.source) === digest(draft.binding.source));

  const sides = result.sides;
  requireThat(record(sides));
  const unpack = (side: "baseline" | "candidate") => {
    const row = sides[side], subject = basis.task.comparison[side];
    requireThat(record(row) && row.commit === subject.commit && row.tree === subject.tree &&
      trial.test(String(row.trial_id)) && hash.test(String(row.originals_sha256)) && Array.isArray(row.observations) &&
      row.observations.length === labels.length);
    const cases = row.observations.map((value, index) => {
      requireThat(record(value) && value.case === labels[index] && typeof value.before_reevaluation === "boolean" &&
        typeof value.after_reevaluation === "boolean");
      return { case: labels[index]!, before_reevaluation: value.before_reevaluation, after_reevaluation: value.after_reevaluation };
    });
    return { commit: subject.commit, tree: subject.tree, trial_id: String(row.trial_id), originals_sha256: String(row.originals_sha256), cases };
  };
  const baseline = unpack("baseline"), candidate = unpack("candidate"), forecasts = result.forecast_matched;
  const earlyPreserved = [...baseline.cases, ...candidate.cases].every(row => row.before_reevaluation);
  const counterexample = earlyPreserved && baseline.cases.every(row => row.after_reevaluation) &&
    candidate.cases.some(row => !row.after_reevaluation);
  requireThat(earlyPreserved === result.before_reevaluation_control_preserved && counterexample === result.scoped_counterexample &&
    record(forecasts) && typeof forecasts.baseline === "boolean" && typeof forecasts.candidate === "boolean" &&
    baseline.trial_id !== candidate.trial_id);
  const view = { status: "GITHUB_CURRENT_R6_REPLAY_MATCHED", production_check_published: false, release_authorized: false,
    current_candidate_coverage: [], final_eligible: false, source: draft.binding.source, review_run_id: summary.review_run_id,
    snapshot_sha256: draft.binding.snapshot_sha256, plan_binding_sha256: summary.plan_binding_sha256,
    approval_binding_sha256: String(approved.approval_binding_sha256), execution_permit_id: String(result.execution_permit_id),
    execution_permit_binding_sha256: String(result.execution_permit_binding_sha256),
    readback_sha256: String(readback_sha256), obligation_ref: String(summary.obligation_ref), baseline, candidate,
    scoped_counterexample: counterexample, forecast_matched: { baseline: forecasts.baseline, candidate: forecasts.candidate } } as const;
  return { current, original: result, view };
}

export type BoundGitHubReplay = ReturnType<typeof bindGitHubReplay>;

/** 原 QA 两侧对照 → 只读投影 → 再核对当前 PR。装配候选源码期间换版，结果一并失效。 */
export async function withCurrentGitHubReplay<T, C extends ReplayComparison>(readPlan: ReadCurrent, readComparison: () => Promise<C>,
  project: (bound: BoundGitHubReplay, comparison: C) => T | Promise<T>): Promise<T> {
  const current = await readPlan();
  const comparison = await readComparison();
  const bound = bindGitHubReplay(current, comparison);
  const result = await project(bound, comparison);
  requireThat(digest(await readPlan()) === digest(bound.current), "GITHUB_R6_REPLAY_CURRENT_PLAN_CHANGED");
  return result;
}

/** 面向操作员的限定原件预览。不会暴露客户记录、模型上下文或底层回执。 */
export function previewGitHubReplayResult(readPlan: ReadCurrent, readComparison: () => Promise<ReplayComparison>) {
  return withCurrentGitHubReplay(readPlan, readComparison, ({ view }) => view);
}
