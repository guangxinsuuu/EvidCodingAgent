import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { digest } from "@egap/verify-runtime";
import { saasR6RecheckVerdict, type Json } from "@egap/verify-runtime/review-inputs";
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

/** 操作员选择已安装的审查配置。子进程当次重验持久账本和原生 QA，入口只开放 audit。 */
export async function readNativeR6Audit(configFile: string): Promise<Json> {
  try {
    const { stdout } = await exec(process.execPath, [recheckWorker, "audit", "--config", configFile],
      { cwd: root, env: { PATH: process.env["PATH"], LANG: "C.UTF-8" }, timeout: 25_000, maxBuffer: 1_048_576 });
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
  pullRequest: number, readAudit: () => Promise<Json>) {
  const snapshot = await github.readPullRequest(pullRequest);
  const { scope_sha256, profile_sha256 } = assembler.scope;
  const { bundle, task } = await assembler.prepare({ revision: 1, scope_sha256, profile_sha256, snapshot }, null,
    "GITHUB_NATIVE_EVIDENCE_PREVIEW");
  const audit = await readAudit();
  const source = record(audit.native_qa_subject), scope = record(audit.scope);
  const cases = record(audit.qa_observations);
  const verdict = scope.verdict;
  if (audit.status !== "HISTORICAL_REPAIR_RECHECK_AUDITED" || audit.run_status !== "STOPPED" ||
      audit.pending_reconciliation !== false || audit.business_executed !== false || audit.final_eligible !== false ||
      audit.release_authorized !== false || scope.read_status !== "REPAIR_RECHECK_READ_COMPLETE" || scope.remaining_materials !== 0 ||
      (verdict !== saasR6RecheckVerdict.preserved && verdict !== saasR6RecheckVerdict.needsReview) || scope.status !== verdict ||
      scope.full_coverage !== false || scope.final_eligible !== false || scope.release_authorized !== false ||
      typeof scope.review_run_id !== "string" || !runId.test(scope.review_run_id) ||
      typeof scope.evidence_digest !== "string" || !sha256.test(scope.evidence_digest) ||
      !Array.isArray(cases.rows) || cases.rows.length !== 2) {
    throw new GitHubAppError("GITHUB_NATIVE_R6_ORIGINALS_UNSETTLED", 409);
  }
  const closure = record(scope.closure);
  if (verdict === saasR6RecheckVerdict.preserved && (closure.business_verdict !== verdict ||
      closure.candidate_sha !== snapshot.candidate_sha || closure.permit_id !== scope.permit_id ||
      closure.evidence_digest !== scope.evidence_digest || closure.release_authorized !== false))
    throw new GitHubAppError("GITHUB_NATIVE_R6_CLOSURE_MISMATCH", 409);

  if (source.schema_version !== 1 || source.kind !== "LOCAL_NATIVE_QA_READBACK" || source.tenant_id !== task.tenant_id ||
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

  // 原生审计有独立延时。目标分支或候选在此期间变化时，旧证据只留作历史。
  const snapshotSha = snapshotDigest(snapshot);
  if (snapshotSha !== snapshotDigest(await github.readPullRequest(pullRequest)))
    throw new GitHubAppError("GITHUB_PR_SNAPSHOT_MOVED", 409);
  if (task.source.kind !== "GITHUB_PULL_REQUEST") throw new GitHubAppError("GITHUB_NATIVE_R6_SUBJECT_MISMATCH", 409);
  const reviewedObject = record(audit.repair_dispatch).reviewed_object_digest;
  return { status: "GITHUB_CURRENT_R6_OBSERVATION_MATCHED", source: task.source, comparison: task.comparison,
    snapshot_sha256: snapshotSha, scope_sha256, profile_sha256,
    repair_review_ref: typeof reviewedObject === "string" && sha256.test(reviewedObject) ? reviewedObject : null,
    evidence_origin: "INDEPENDENT_LOCAL_NATIVE_QA", requirement_ref: requirement.id, obligation_ref: scope.obligation_ref,
    scoped_verdict: verdict, rule_sha256: rule.sha256, review_run_id: scope.review_run_id, evidence_digest: scope.evidence_digest,
    current_candidate_coverage_updated: false, check_published: false, final_eligible: false, release_authorized: false } as const;
}
