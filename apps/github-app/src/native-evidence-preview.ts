import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { digest } from "@egap/verify-runtime";
import { saasR6RecheckVerdict, type Json } from "@egap/verify-runtime/review-inputs";
import type { R6PostReplayReader } from "../../review-workbench/dist/r6-post-replay-evidence.js";
import { GitHubAppError } from "./errors.js";
import type { GitHubClient } from "./github.js";
import type { GitHubReleaseAssembler } from "./review-assembly.js";
import { snapshotDigest } from "./review-store.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const recheckWorker = fileURLToPath(new URL("../../review-workbench/dist/repair-recheck-worker.js", import.meta.url));
const sha256 = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function record(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

/** 操作员固定 Worker 类型。每次读取从持久账本和独立 QA 重建原件，浏览器和模型不能选择来源。 */
export async function readNativeR6Audit(configFile: string, source: "local" | "github" = "local"): Promise<Json> {
  try {
    const command = source === "github" ? [fileURLToPath(new URL("../../../tools/product-boundary/.venv/bin/python", import.meta.url)),
      fileURLToPath(new URL("../../../tools/platform-boundary/github_r6_recheck_readback.py", import.meta.url)), "--config", configFile] :
      [process.execPath, recheckWorker, "audit", "--config", configFile];
    const { stdout } = await exec(command[0]!, command.slice(1),
      { cwd: root, env: { PATH: process.env["PATH"], LANG: "C.UTF-8", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" },
        timeout: 25_000, maxBuffer: 1_048_576 });
    return record(JSON.parse(stdout));
  } catch {
    throw new GitHubAppError("GITHUB_NATIVE_R6_SOURCE_UNAVAILABLE", 503);
  }
}

/**
 * 当前 GitHub PR → 实际 Git 装配 → 同一次原生独立复验 → 精确匹配 → 只读回流预览。
 * 本地实验可解释当前版本的一个行为。列出证据来源，完整候选验收仍由专用门禁处理。
 */
export async function previewNativeR6Evidence(assembler: GitHubReleaseAssembler, github: Pick<GitHubClient, "readPullRequest">,
  pullRequest: number, readAudit: () => Promise<Json>, postReplay?: R6PostReplayReader) {
  const snapshot = await github.readPullRequest(pullRequest);
  const { scope_sha256, profile_sha256 } = assembler.scope;
  const { bundle, task } = await assembler.prepare({ revision: 1, scope_sha256, profile_sha256, snapshot }, null,
    "GITHUB_NATIVE_EVIDENCE_PREVIEW");
  const audit = await readAudit();
  const source = record(audit.native_qa_subject), scope = record(audit.scope);
  const cases = record(audit.qa_observations);
  const verdict = scope.verdict;
  const githubRepair = audit.status === "GITHUB_NATIVE_REPAIR_RECHECK_AUDITED" || audit.status === "GITHUB_NATIVE_REPAIR_FOLLOWUP_AUDITED";
  const closed = githubRepair ? audit.execution_permission_now === "REVOKED" && scope.read_status === "NATIVE_RECHECK_ORIGINALS_VERIFIED" &&
    typeof scope.permit_id === "string" && runId.test(scope.permit_id) : audit.status === "HISTORICAL_REPAIR_RECHECK_AUDITED" &&
    audit.run_status === "STOPPED" && scope.read_status === "REPAIR_RECHECK_READ_COMPLETE" && scope.remaining_materials === 0;
  if (!closed ||
      audit.pending_reconciliation !== false || audit.business_executed !== false || audit.final_eligible !== false ||
      audit.release_authorized !== false ||
      (verdict !== saasR6RecheckVerdict.preserved && verdict !== saasR6RecheckVerdict.needsReview) || scope.status !== verdict ||
      scope.full_coverage !== false || scope.final_eligible !== false || scope.release_authorized !== false ||
      typeof scope.review_run_id !== "string" || !runId.test(scope.review_run_id) ||
      typeof scope.evidence_digest !== "string" || !sha256.test(scope.evidence_digest) ||
      !Array.isArray(cases.rows) || cases.rows.length !== 2) {
    throw new GitHubAppError("GITHUB_NATIVE_R6_ORIGINALS_UNSETTLED", 409);
  }
  const closure = record(scope.closure);
  if ((githubRepair || verdict === saasR6RecheckVerdict.preserved) && (closure.business_verdict !== verdict ||
      closure.candidate_sha !== snapshot.candidate_sha || closure.permit_id !== scope.permit_id ||
      closure.evidence_digest !== scope.evidence_digest || closure.release_authorized !== false))
    throw new GitHubAppError("GITHUB_NATIVE_R6_CLOSURE_MISMATCH", 409);

  // 修复的实物必须已成为同一 PR 的 head，并且目标仍和原批准一致。相同树或不同 PR 的原件不能借用。
  const sourceMatches = githubRepair ? source.schema_version === 2 && source.kind === "GITHUB_R6_NATIVE_QA_READBACK" &&
    source.profile_sha256 === assembler.projectProfileSha256 && digest(source.original_pr ?? null) === digest(task.source) :
    source.schema_version === 1 && source.kind === "LOCAL_NATIVE_QA_READBACK";
  if (!sourceMatches || source.tenant_id !== task.tenant_id ||
      source.project_id !== task.project_id || source.product_id !== "evid-support" ||
      bundle.product_binding?.schema_version !== 2 || source.repository_url !== bundle.product_binding.repository_url ||
      digest(source.business_pack ?? null) !== digest(task.business_pack) ||
      digest(scope.baseline ?? null) !== digest(task.comparison.baseline) ||
      digest(scope.current_candidate ?? null) !== digest(task.comparison.candidate)) {
    throw new GitHubAppError("GITHUB_NATIVE_R6_SUBJECT_MISMATCH", 409);
  }
  const requirement = bundle.review_request?.requirements.find(row => row.id === "R6");
  const rule = bundle.materials.find(item => item.material_ref === requirement?.material_ref && item.kind === "REGISTERED_RULE_EXCERPT");
  if (!requirement || requirement.status !== "CONFIRMED_LOCAL" || !rule ||
      scope.requirement_ref !== requirement.id || scope.obligation_ref !== "R6:NEW_FACTS_NEW_ASSESSMENT" ||
      source.observation_field !== "new_job_created" || source.rule_material_ref !== rule.material_ref || source.rule_sha256 !== rule.sha256 ||
      bundle.review_request?.known_gaps.some(gap => !gap.requirement_refs.length || gap.requirement_refs.includes(requirement.id))) {
    throw new GitHubAppError("GITHUB_NATIVE_R6_REQUIREMENT_MISMATCH", 409);
  }

  if (task.source.kind !== "GITHUB_PULL_REQUEST") throw new GitHubAppError("GITHUB_NATIVE_R6_SUBJECT_MISMATCH", 409);
  const reviewedObject = record(audit.repair_dispatch).reviewed_object_digest;
  const reviewRef = typeof reviewedObject === "string" && sha256.test(reviewedObject) ? reviewedObject : null;
  if (githubRepair && !reviewRef) throw new GitHubAppError("GITHUB_NATIVE_R6_WORKBENCH_REVIEW_UNBOUND", 409);
  const replay = postReplay && await previewPostReplay(postReplay, reviewRef, task.comparison.candidate);

  // 原生审计有独立延时。包含补充原件时也在最后重新读取 PR，避免拼接两个时点的证据。
  const snapshotSha = snapshotDigest(snapshot);
  if (snapshotSha !== snapshotDigest(await github.readPullRequest(pullRequest)))
    throw new GitHubAppError("GITHUB_PR_SNAPSHOT_MOVED", 409);
  return { status: "GITHUB_CURRENT_R6_OBSERVATION_MATCHED", source: task.source, comparison: task.comparison,
    snapshot_sha256: snapshotSha, scope_sha256, profile_sha256,
    repair_review_ref: reviewRef,
    evidence_origin: "INDEPENDENT_LOCAL_NATIVE_QA",
    repair_origin: githubRepair ? "GITHUB_PULL_REQUEST_REPAIR" : "LOCAL_REPAIR_RECHECK",
    requirement_ref: requirement.id, obligation_ref: scope.obligation_ref,
    scoped_verdict: verdict, rule_sha256: rule.sha256, review_run_id: scope.review_run_id, evidence_digest: scope.evidence_digest,
    ...(replay ? { post_reevaluation_replay: replay } : {}),
    current_candidate_coverage_updated: false, check_published: false, final_eligible: false, release_authorized: false } as const;
}

/** 受理与重放分别读取原件，必须属于同一审批与候选。调用方独立保留原修复的 PR 归属。 */
async function previewPostReplay(source: R6PostReplayReader, approval: string | null, candidate: { commit: string; tree: string }) {
  const { attachment } = source;
  const mismatch = () => new GitHubAppError("GITHUB_NATIVE_R6_POST_REPLAY_SCOPE_MISMATCH", 409);
  if (!approval || attachment.approval_id !== approval || attachment.candidate_sha !== candidate.commit ||
      attachment.candidate_tree !== candidate.tree) throw mismatch();
  const result = await source.read(AbortSignal.timeout(15_000))
    .catch(() => { throw new GitHubAppError("GITHUB_NATIVE_R6_POST_REPLAY_UNAVAILABLE", 503); });
  if (result.approval_id !== approval || result.candidate_sha !== candidate.commit || result.candidate_tree !== candidate.tree ||
      result.trial_id !== attachment.trial_id || result.evidence_sha256 !== attachment.evidence_sha256 ||
      result.current_candidate_coverage_updated !== false || result.final_eligible !== false || result.release_authorized !== false)
    throw mismatch();
  return {
    requirement_ref: "R6",
    obligation_ref: "R6:ORIGINAL_REQUEST_AFTER_REEVALUATION",
    origin: "INDEPENDENT_LOCAL_OPERATOR_TRIAL",
    trial_id: result.trial_id,
    evidence_sha256: result.evidence_sha256,
    status: result.status,
    cases: result.observations.map(row => ({ case: row.case, returned_job: row.observed_job_role })),
  } as const;
}
