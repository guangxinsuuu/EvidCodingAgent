import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { loadGitHubPhasePlanReviewSource } from "./github-phase-plan-source.js";
import { PhasePlanReviewStore } from "./phase-plan-reviews.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { ReviewStore } from "./store.js";
import { ReviewError } from "./types.js";

function object(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 原生执行要核对 Git 对象和 Runtime 原包。额外来源字段须能重建已获 QA 同意的计划摘要。 */
function checkNativeSource(frozen: Json, draft: Json) {
  const native = frozen.native_source;
  if (!object(native) || !object(native.plan_basis) || !object(native.plan_basis.task) ||
      native.product_id !== "evid-support" || typeof native.repository_url !== "string" ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(native.repository_url))
    throw new ReviewError("GITHUB_PHASE_NATIVE_SOURCE_INVALID", 409);
  const basis = native.plan_basis, task = basis.task as Json;
  const comparison = task.comparison;
  if (basis.kind !== "GITHUB_PHASE_PLAN_QA_PREVIEW" || digest(basis) !== draft.plan_binding_sha256 ||
      basis.run_id !== draft.run_id || basis.bundle_digest !== task.bundle_sha256 ||
      task.tenant_id !== draft.tenant_id || task.project_id !== draft.project_id || digest(task.source) !== digest(draft.source) ||
      !object(comparison) || !object(comparison.baseline) || !object(comparison.candidate) ||
      comparison.baseline.commit !== draft.baseline_sha || comparison.candidate.commit !== draft.candidate_sha)
    throw new ReviewError("GITHUB_PHASE_NATIVE_SOURCE_MISMATCH", 409);
}

/** QA 已登记的决定 → Workbench 原账本 → App 重验当前 PR。交接只描述当前有效的决定。 */
export async function verifyGitHubPhaseApproval(argv = process.argv.slice(2)) {
  let native = false, historyFile: string | undefined;
  if (argv[0] === "--native-authority") { native = true; argv = argv.slice(1); }
  else if (argv[0] === "--native-history" && argv[1]) { native = true; historyFile = argv[1]; argv = argv.slice(2); }
  if (argv.length !== 8 || argv[0] !== "--review-config" || argv[2] !== "--workbench-dsn-file" ||
      argv[4] !== "--review-id" || argv[6] !== "--expected-draft-digest" ||
      !/^[a-f0-9]{64}$/.test(argv[5]!) || !/^[a-f0-9]{64}$/.test(argv[7]!))
    throw new ReviewError("GITHUB_PHASE_APPROVAL_USAGE", 400);
  const source = await loadGitHubPhasePlanReviewSource(argv[1]!);
  const databaseUrl = (await readPhasePrivateFile(resolve(argv[3]!), 16_384)).toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const store = new ReviewStore(databaseUrl);
  try {
    const reviews = new PhasePlanReviewStore(store.pool);
    let frozen: Json | undefined;
    const scopedSource = { ...source, async readCurrent() {
      if (!historyFile) { frozen = await source.readCurrent(); return frozen; }
      // 结果读取只接受原许可封存的计划。原 Workbench 的批准摘要校验仍由账本负责。
      const recording: unknown = JSON.parse((await readPhasePrivateFile(resolve(historyFile), 524_288)).toString("utf8"));
      if (!object(recording) || recording.status !== "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT" ||
          !object(recording.draft) || !object(recording.draft.binding)) throw new ReviewError("GITHUB_PHASE_NATIVE_HISTORY_INVALID", 409);
      await source.assertAccess(recording.draft.binding.source);
      frozen = recording.draft;
      return frozen;
    } };
    const approval = historyFile ? await reviews.readApprovalHistory(scopedSource, argv[5]!, argv[7]!) :
      await reviews.verifyApprovalForAdmission(scopedSource, argv[5]!, argv[7]!);
    const { draft, review_id, decision_command_id } = approval.binding;
    if (!object(draft) || !("source" in draft) || !("run_id" in draft) || !("plan_binding_sha256" in draft))
      throw new ReviewError("GITHUB_PHASE_APPROVAL_BINDING_INVALID", 409);
    if (native) {
      if (!frozen) throw new ReviewError("GITHUB_PHASE_NATIVE_SOURCE_MISSING", 409);
      checkNativeSource(frozen, draft);
      return { status: historyFile ? "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL" : "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT",
        review_id, decision_command_id, reviewer_actor_id: approval.binding.reviewer_actor_id,
        approval_binding_sha256: approval.binding_digest, approval_current_status: approval.approval_current_status,
        draft: frozen, execution_authorized: false, final_eligible: false, release_authorized: false } as const;
    }
    // 专用状态和投影仅证明 GitHub 计划的人审，保持与本地 Runner 接受的业务执行凭据分离。
    return { status: "GITHUB_PR_PHASE_QA_APPROVAL_CURRENT", review_id, decision_command_id,
      source: draft.source, run_id: draft.run_id, plan_binding_sha256: draft.plan_binding_sha256,
      draft_binding_sha256: approval.binding.draft_binding_digest, approval_binding_sha256: approval.binding_digest,
      business_executed: false, execution_authorized: false, final_eligible: false, release_authorized: false } as const;
  } finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void verifyGitHubPhaseApproval().then(result => process.stdout.write(JSON.stringify(result) + "\n")).catch(error => {
    const code = error instanceof Error && /^(GITHUB_PHASE_|PHASE_PLAN_|PHASE_RESULT_PRIVATE_)[A-Z0-9_]+$/.test(error.message) ?
      error.message : "GITHUB_PHASE_APPROVAL_UNAVAILABLE";
    process.stderr.write(JSON.stringify({ status: "GITHUB_PHASE_APPROVAL_UNAVAILABLE", code }) + "\n");
    process.exitCode = 1;
  });
}
