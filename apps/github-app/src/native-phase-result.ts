import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { digest } from "@egap/verify-runtime";
import type { Json } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";
import type { GitHubPhaseFindingReader } from "./phase-result-finding.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const python = fileURLToPath(new URL("../../../tools/product-boundary/.venv/bin/python", import.meta.url));
const reader = fileURLToPath(new URL("../../../tools/platform-boundary/github_phase_result_readback.py", import.meta.url));
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
type PhasePlan = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>;

/** App 调用固定的读取入口，每次用 SELECT 角色重建许可和 QA 原件。 */
export async function readGitHubNativePhaseResult(config: string, permit: string, permitReader: string,
  admissionWitness = false): Promise<Json> {
  if (!uuid.test(permit)) throw new GitHubAppError("GITHUB_NATIVE_PHASE_PERMIT_INVALID", 400);
  try {
    const { stdout } = await exec(python,
      [reader, "--config", config, "--permit-id", permit, "--permit-reader-dsn-file", permitReader,
        ...(admissionWitness ? ["--admission-witness"] : [])],
      { cwd: root, env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, timeout: 60_000, maxBuffer: 524_288 });
    return object(JSON.parse(stdout));
  } catch {
    throw new GitHubAppError("GITHUB_NATIVE_PHASE_RESULT_UNAVAILABLE", 503);
  }
}

/** 当前计划 → 原生 QA 原件 → 精确版本及计划核对 → 再查 PR。只输出可归属到本轮的限定观察。 */
export async function previewGitHubNativePhaseResult(readPlan: () => Promise<PhasePlan>,
  readResult: () => Promise<Json>, readFinding?: GitHubPhaseFindingReader) {
  const before = await readPlan();
  const { summary, draft } = before;
  const result = await readResult();
  const evidence = object(result.evidence);
  const plan = object(evidence.plan);
  const comparison = object(evidence.comparison);
  const originalBasis = draft.native_source.plan_basis;
  const mismatch = () => new GitHubAppError("GITHUB_NATIVE_PHASE_RESULT_SCOPE_MISMATCH", 409);
  if (result.status !== "GITHUB_NATIVE_PHASE_RESULT_HANDOFF_READY" || result.original_qa_receipts_revalidated !== true ||
      result.fresh_business_execution !== false || result.release_authorized !== false || result.final_eligible !== false ||
      typeof result.evidence_digest !== "string" || !sha256.test(result.evidence_digest) ||
      evidence.authority !== "GITHUB_QA_REVIEWED_NATIVE_PHASE_V1" || evidence.kind !== "PAIRED_PHASE_OBSERVATIONS" ||
      evidence.business_reexecuted !== false || evidence.agent_coverage_updated !== false ||
      evidence.run_id !== summary.review_run_id || typeof evidence.permit_id !== "string" || !uuid.test(evidence.permit_id) ||
      evidence.parent_bundle_digest !== originalBasis.bundle_digest ||
      evidence.baseline_sha !== summary.baseline_sha || evidence.candidate_sha !== summary.candidate_sha ||
      digest(evidence.github_source ?? null) !== digest(draft.binding.source) || digest(plan) !== digest(draft.binding.plan) ||
      plan.requirement_ref !== "R6" || plan.obligation_ref !== "R6:NEW_FACTS_NEW_ASSESSMENT" ||
      plan.observation_field !== "new_job_created" || plan.expected_value !== "true" || plan.operator !== "EQUALS" ||
      !["OBSERVED_PAIR", "INCOMPLETE_PAIR"].includes(String(comparison.status))) throw mismatch();

  // 保留每一侧的独立 QA 状态。局部规则断言与整个检查结果分别显示，缺失观测为 null。
  const projectSide = (side: "baseline" | "candidate") => {
    const original = object(object(evidence.sides)[side]);
    const observations = object(original.plan_observations);
    const asserted = object(observations.assertion);
    const { main, control } = object(observations.actual);
    const verdict = original.scoped_result;
    const candidateSha = side === "baseline" ? summary.baseline_sha : summary.candidate_sha;
    const outputDigest = object(original.qa_receipt).output_sha256;
    if (original.candidate_sha !== candidateSha || original.side !== side ||
        original.run_id !== summary.review_run_id || original.permit_id !== evidence.permit_id ||
        original.plan_binding_digest !== evidence.plan_binding_digest ||
        typeof outputDigest !== "string" || !sha256.test(outputDigest) ||
        !["PASS_SCOPED_DETERMINISTIC_CHECKS", "FAIL", "INCOMPLETE"].includes(String(verdict))) throw mismatch();
    if (verdict === "INCOMPLETE") {
      if (observations.status !== "INCOMPLETE" || observations.actual !== null || observations.assertion !== null) throw mismatch();
      return { qa_status: verdict, job_created: null, assertion_satisfied: null, qa_output_sha256: outputDigest };
    }
    if (observations.status !== "OBSERVED" || typeof main !== "boolean" || typeof control !== "boolean" ||
        asserted.satisfied !== main || asserted.authority !== "VERSION_BOUND_RULE_ASSERTION" ||
        asserted.obligation_ref !== plan.obligation_ref) throw mismatch();
    return { qa_status: verdict, job_created: { main, control }, assertion_satisfied: main, qa_output_sha256: outputDigest };
  };
  const baseline = projectSide("baseline"), candidate = projectSide("candidate");
  const actual = { baseline: baseline.job_created, candidate: candidate.job_created };
  if (comparison.status !== (actual.baseline && actual.candidate ? "OBSERVED_PAIR" : "INCOMPLETE_PAIR") ||
      digest(comparison.actual ?? null) !== digest(actual)) throw mismatch();

  const agentFinding = result.execution_permission_current_status === "REVOKED" && readFinding ?
    await readFinding(before, evidence.permit_id, result.evidence_digest) : null;
  // QA 原件和 Finding 核对期间若 PR 或权限变化，退出当前 PR 视图，原账本仍可历史审计。
  if ((await readPlan()).draft.binding_digest !== draft.binding_digest)
    throw new GitHubAppError("GITHUB_NATIVE_PHASE_RESULT_REVIEW_CHANGED", 409);
  return { status: "GITHUB_CURRENT_PHASE_RESULT_MATCHED", source: draft.binding.source,
    comparison: originalBasis.task.comparison, review_run_id: summary.review_run_id, evidence_digest: result.evidence_digest,
    plan_binding_sha256: summary.plan_binding_sha256, snapshot_sha256: draft.binding.snapshot_sha256,
    requirement_ref: summary.requirement_ref, obligation_ref: summary.obligation_ref, main_case: summary.main_case,
    control_case: summary.control_case, observation_field: summary.observation_field, observation_status: comparison.status,
    baseline, candidate, ...(agentFinding ? { agent_finding: agentFinding } : {}),
    current_candidate_coverage_updated: false, check_published: false,
    final_eligible: false, release_authorized: false } as const;
}
