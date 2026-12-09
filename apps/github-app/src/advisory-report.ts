import { digest } from "@egap/verify-runtime";
import { GitHubAppError } from "./errors.js";
import type { AdvisoryCheck } from "./github.js";
import type { FrozenReviewInputs } from "./review-assembly.js";
import type { RegisteredPullRequestReview } from "./review-store.js";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const publicId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

/**
 * Runtime 投影 → GitHub 咨询摘要。只公开绑定身份、状态与低敏业务标识符，
 * 严禁把模型原文、源文件、凭据、工具载荷或上游证据直接写到 PR。
 */
export function advisoryReport(review: RegisteredPullRequestReview, inputs: FrozenReviewInputs,
  projection: Record<string, unknown>): AdvisoryCheck {
  const identity = object(projection["task_identity"]);
  const eligibility = object(projection["final_eligibility"]);
  if (projection["run_id"] !== review.run_id || identity["candidate_sha"] !== review.snapshot.candidate_sha ||
      identity["registered_review_task_sha256"] !== digest(inputs.task) || eligibility["eligible"] !== false ||
      !Array.isArray(projection["current_candidate_coverage"]) || projection["current_candidate_coverage"].length !== 0) {
    throw new GitHubAppError("GITHUB_ADVISORY_PROJECTION_MISMATCH", 409);
  }
  const status = projection["status"];
  if (status !== "PLANNED" && status !== "STOPPED" && status !== "BLOCKED")
    throw new GitHubAppError("GITHUB_ADVISORY_STATE_NOT_REPORTABLE", 409);

  const cycle = object(projection["review_cycle"]);
  const draft = object(cycle["draft"]);
  const phasePlan = object(draft["phase_plan"]);
  const lines = [
    `Review ${review.revision} for PR #${review.snapshot.pull_request}`,
    `Candidate \`${review.snapshot.candidate_sha}\``,
    `Comparison baseline \`${inputs.task.comparison.baseline.commit}\``,
    `Review state \`${status}\``,
    "Business verification `NOT_RUN`",
    `Review run \`${review.run_id}\``,
  ];
  if (inputs.change_intent === "REGISTERED") lines.push("Change-specific review intent registered for this comparison.");
  if (inputs.change_intent === "MISSING_FOR_SNAPSHOT") lines.push("Change-specific review intent is missing for this comparison.");
  const accepted = status === "PLANNED" && typeof cycle["accepted_plan_ref"] === "string" &&
    cycle["accepted_plan_ref"] === draft["ref"] && draft["status"] === "BOUND_PLAN";
  if (accepted) {
    const requirement = phasePlan["requirement_ref"];
    if (typeof requirement === "string" && publicId.test(requirement) && inputs.bundle.requirement_refs.includes(requirement))
      lines.push(`Proposed requirement \`${requirement}\``);
    const selection = [phasePlan["main_case"], phasePlan["control_case"], phasePlan["observation_field"]];
    if (selection.every(value => typeof value === "string" && publicId.test(value)))
      lines.push(`Planned main \`${selection[0]}\`, control \`${selection[1]}\`, observation \`${selection[2]}\``);
  } else if (status === "BLOCKED") {
    // STOP 的 reason 来自模型；在公开摘要中只保留状态，帮助有权限的人按 Run 回读。
    lines.push("Review could not complete under the registered scope.");
  }
  const summary = lines.join("\n\n");
  return { candidate_sha: review.snapshot.candidate_sha, title: accepted ? "Review plan retained" : "Review needs follow-up",
    summary, external_id: "egap-advisory:" + digest({ run_id: review.run_id, task: inputs.task, summary }) };
}
