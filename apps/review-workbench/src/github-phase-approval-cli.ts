import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertLocalDatabase } from "./config.js";
import { loadGitHubPhasePlanReviewSource } from "./github-phase-plan-source.js";
import { PhasePlanReviewStore } from "./phase-plan-reviews.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { ReviewStore } from "./store.js";
import { ReviewError } from "./types.js";

/** QA 已登记的决定 → Workbench 原账本 → App 重验当前 PR。交接只描述当前有效的决定。 */
export async function verifyGitHubPhaseApproval(argv = process.argv.slice(2)) {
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
    const approval = await reviews.verifyApprovalForAdmission(source, argv[5]!, argv[7]!);
    const { draft, review_id, decision_command_id } = approval.binding;
    if (!draft || typeof draft !== "object" || !("source" in draft) || !("run_id" in draft) || !("plan_binding_sha256" in draft))
      throw new ReviewError("GITHUB_PHASE_APPROVAL_BINDING_INVALID", 409);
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
