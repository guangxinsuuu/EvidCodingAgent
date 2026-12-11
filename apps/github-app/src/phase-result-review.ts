import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ProjectReviewAdmission, Runtime, digest, type RuntimeConfig } from "@egap/verify-runtime";
import { phaseResultReadStatus, saasAdmissionReviewProfile, validateBundle, verifyLocalModelIdentity,
  type Json, type PlanningConfirmation } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";
import { localGraphDriver } from "./graph-driver.js";
import { previewGitHubNativePhaseResult } from "./native-phase-result.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";
import type { ReviewScope } from "./review-store.js";
import { GitHubPhaseResultReviewStore } from "./phase-result-review-store.js";

interface ResultReviewInput {
  inbox: GitHubInbox;
  databaseUrl: string;
  scope: ReviewScope;
  project: ProjectReviewAdmission;
  permitId: string;
  installationFile: string;
  readPlan: () => ReturnType<typeof readCurrentPhasePlanForQA>;
  readOriginal: () => Promise<Json>;
  model: RuntimeConfig["model"];
  graphPython: string;
}
const limits = { model_calls: 2, reads: 8, no_progress: 2, plan_repairs: 0 } as const;

/** App 当前 PR → 原 QA 结果 → 同父任务的新 Run → 四份 MCP 原件 → 有界结果调查。 */
export async function runGitHubPhaseResultReview(input: ResultReviewInput, mode: "intake" | "investigate") {
  // 使用结果 Worker 的已发布协议，保持历史本机 Worker 的字节身份和原预算。
  const [mcpApi, tasks, sourceApi, launch] = await Promise.all([
    import(new URL("../../review-workbench/dist/phase-result-mcp.js", import.meta.url).href) as Promise<typeof import("../../review-workbench/src/phase-result-mcp.js")>,
    import(new URL("../../review-workbench/dist/phase-result-task.js", import.meta.url).href) as Promise<typeof import("../../review-workbench/src/phase-result-task.js")>,
    import(new URL("../../review-workbench/dist/phase-result-source.js", import.meta.url).href) as Promise<typeof import("../../review-workbench/src/phase-result-source.js")>,
    import(new URL("../../review-workbench/dist/phase-result-launch-store.js", import.meta.url).href) as Promise<typeof import("../../review-workbench/src/phase-result-launch-store.js")>,
  ]);

  // 按可见结果同一条路径两次复核当前 PR。MCP 适配后的材料有自己的摘要，并携带原生摘要。
  const revalidateOriginal = async () => {
    let original: Json | undefined;
    const preview = await previewGitHubNativePhaseResult(input.readPlan, async () => original = await input.readOriginal());
    const record = original!;
    const evidence = record.evidence as Json;
    if (evidence.permit_id !== input.permitId || record.execution_permission_current_status !== "REVOKED")
      throw new GitHubAppError("GITHUB_RESULT_REVIEW_REQUIRES_SETTLED_PERMIT", 409);
    const witness = record.admission_witness as Json | null | undefined;
    if (witness && (witness.status !== "SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED" ||
        witness.original_result_digest !== preview.evidence_digest || witness.run_id !== preview.review_run_id ||
        witness.permit_id !== input.permitId || witness.plan_binding_digest !== evidence.plan_binding_digest))
      throw new GitHubAppError("GITHUB_RESULT_REVIEW_WITNESS_MISMATCH", 409);
    const translated: Json = { ...evidence, authority: "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",
      plan_approval: { ...evidence.plan_approval as Json, github_native_evidence_digest: preview.evidence_digest },
      ...(witness ? { transition_review: witness } : {}) };
    return { preview, reviewProfile: witness ? saasAdmissionReviewProfile : undefined,
      original: { ...record, status: "PHASE_RESULT_HANDOFF_READY", evidence: translated,
      source_access: "REAUTHORIZED_FOR_THIS_READ_ONLY", evidence_digest: digest(translated) } };
  };
  const { preview, original, reviewProfile } = await revalidateOriginal();
  const runId = tasks.phaseResultRunId(preview.review_run_id, input.permitId, reviewProfile);
  const lease = await launch.PhaseResultLease.acquire(input.databaseUrl, runId);
  const store = new GitHubPhaseResultReviewStore(input.inbox);
  const controller = new AbortController();
  const signal = AbortSignal.any([lease.signal, controller.signal]);
  let mcp: ReturnType<typeof mcpApi.createPhaseResultMcpServer> | undefined;
  let api: ReturnType<typeof createVerifyServer> | undefined;
  let runtime: Runtime | undefined;
  let claim: Awaited<ReturnType<typeof store.claim>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let renewing: Promise<void> | undefined;
  try {
    const saved = await lease.parent(preview.review_run_id), parent = validateBundle(saved.bundle);
    const parentTask = input.project.admit(parent, saved.state.review_task);
    if (saved.state.status !== "PLANNED" || saved.state.stop_reason !== "SCOPED_PLAN_ACCEPTED" ||
        saved.state.project_scope_sha256 !== input.scope.scope_sha256 || saved.bundle_digest !== digest(parent) ||
        digest(parentTask.source) !== digest(preview.source)) throw new GitHubAppError("GITHUB_RESULT_PARENT_NOT_CURRENT", 409);
    const grant = { review_run_id: runId, parent_run_id: preview.review_run_id, permit_id: input.permitId,
      config_file: input.installationFile, parent_bundle_digest: saved.bundle_digest,
      baseline_sha: parent.baseline_sha, candidate_sha: parent.candidate_sha,
      plan_binding_digest: String(original.evidence.plan_binding_digest),
      permit_binding_digest: String(original.evidence.permit_binding_digest), evidence_digest: original.evidence_digest,
      ...(reviewProfile ? { review_profile: reviewProfile } : {}) };
    const registry = new mcpApi.RegisteredPhaseResults({ async readFresh() {
      await lease.assertHeld();
      if (signal.aborted) throw new GitHubAppError("GITHUB_RESULT_REVIEW_LEASE_LOST", 409);
      const checked = await revalidateOriginal().catch(async error => {
        if (claim && error instanceof GitHubAppError && ["GITHUB_PHASE_PREVIEW_PR_CHANGED",
          "GITHUB_PHASE_PREVIEW_REVIEW_CHANGED", "GITHUB_NATIVE_PHASE_RESULT_REVIEW_CHANGED"].includes(error.code)) {
          await store.supersede(claim);
          controller.abort();
        }
        throw error;
      });
      if (signal.aborted) throw new GitHubAppError("GITHUB_RESULT_REVIEW_LEASE_LOST", 409);
      if (checked.preview.review_run_id !== grant.parent_run_id || checked.original.evidence_digest !== grant.evidence_digest)
        throw new GitHubAppError("GITHUB_RESULT_REVIEW_EVIDENCE_CHANGED", 409);
      await lease.assertHeld();
      return checked.original;
    } });
    registry.register(grant);
    const bundle = await tasks.assemblePhaseResultTask(parent, grant, registry);
    const bound = digest(bundle.phase_result_source);
    const project = new ProjectReviewAdmission(input.project.profile, bound);
    const task = project.freezeTask(bundle, parentTask.source);
    const current = await input.readPlan();
    if (current.summary.review_run_id !== preview.review_run_id ||
        current.summary.plan_binding_sha256 !== preview.plan_binding_sha256 || current.draft.binding.snapshot_sha256 !== preview.snapshot_sha256)
      throw new GitHubAppError("GITHUB_RESULT_PARENT_NOT_CURRENT", 409);
    await store.migrate();
    claim = await store.claim({ run_id: runId, parent_run_id: grant.parent_run_id, permit_id: input.permitId,
      scope_sha256: input.scope.scope_sha256, profile_sha256: input.scope.profile_sha256,
      snapshot_sha256: current.draft.binding.snapshot_sha256, parent_bundle_digest: saved.bundle_digest,
      native_evidence_digest: preview.evidence_digest, task });
    const owned = claim;
    timer = setInterval(() => {
      renewing ??= store.renew(owned).then(active => { if (!active) controller.abort(); })
        .catch(() => controller.abort()).finally(() => { renewing = undefined; });
    }, 15_000);

    const mcpToken = randomBytes(32).toString("hex");
    mcp = mcpApi.createPhaseResultMcpServer(registry, mcpToken);
    const address = await mcp.listen({ host: "127.0.0.1", port: 0 });
    const source = new sourceApi.McpPhaseResultSource(registry, new mcpApi.McpPhaseResultReader(address + "/mcp", mcpToken), bundle);
    const confirmation = saved.state.planning_confirmation ?
      tasks.continueLocalPlanning(parent, bundle, saved.state.planning_confirmation as PlanningConfirmation) : undefined;
    runtime = new Runtime({ databaseUrl: input.databaseUrl, model: input.model, plannerPrompt: "GITHUB_NATIVE_RESULT_REVIEW_V1",
      registeredProject: project.profile, githubPhaseResultBinding: bound, registeredRunFence: store.fence(owned),
      phaseResultSource: source, phaseResultIntake: "BOUND_ORIGINALS_AND_RULE_V1",
      ...(confirmation ? { planningConfirmation: confirmation } : {}) });
    // 子 Run 的启动规格固定 App 准入、Graph 入口和实际取证代码。升级后复验不能悄悄接管旧运行。
    const worker = digest(Object.fromEntries(["phase-result-review.js", "phase-result-review-store.js", "native-phase-result.js",
      "graph-driver.js", "../../../services/verify-agent/src/verify_agent/__main__.py",
      "../../../services/verify-agent/src/verify_agent/graph.py", "../../../services/verify-agent/src/verify_agent/runtime_port.py",
      "../../../services/verify-agent/src/verify_agent/protocol.py", "../../../tools/platform-boundary/github_phase_result_readback.py",
      "../../../tools/platform-boundary/github_phase_result_witness.py", "../../../tools/platform-boundary/saas_reevaluation_admission.py",
      "../../../tools/platform-boundary/saas_transition_witness.py"].map(path => [path, digest(readFileSync(new URL(path, import.meta.url), "utf8"))])));
    const directory = fileURLToPath(new URL(`../../../artifacts/github-result-review-workers/${runId}`, import.meta.url));
    const { identity } = await launch.phaseLaunchCredential(directory, runId, { run_id: runId, worker, limits,
      task_sha256: digest(task), runtime_config_sha256: runtime.configDigest }, true);
    await runtime.acceptRun(bundle, identity.token, limits, runId, task, owned.lease_id);
    const intake = await runtime.intakePhaseResultOriginals(runId, owned.lease_id);
    const ready = await runtime.reconcileProjection(runId);
    // 恢复时原件已读且模型已有消耗，intake 会直接返回。仍可继续同一预算内的调查。
    const pending = [...ready.model_calls as Json[], ...ready.operations as Json[]].some(item =>
      ["UNKNOWN", "DISPATCHED", "RESERVED", "QUEUED"].includes(String(item.status)));
    if (mode === "investigate" && ready.status === "ACTIVE" && !pending && !signal.aborted &&
        (intake.status === "INTAKE_ORIGINALS_COMPLETE" ||
          Number(ready.model_calls_used) > 0 && phaseResultReadStatus(bundle,
            ready as unknown as Parameters<typeof phaseResultReadStatus>[1]).status === "PAIRED_RESULTS_READ_COMPLETE")) {
      await verifyLocalModelIdentity(input.model, signal);
      api = createVerifyServer(runtime);
      const url = await api.listen({ host: "127.0.0.1", port: 0 });
      await localGraphDriver(input.graphPython, url, (input.model.timeoutMs + 20_000) * 3)(
        runId, `${identity.token}.${owned.lease_id}`, signal);
    }
    const result = await runtime.reconcileProjection(runId);
    const assessment = result.phase_evidence_assessment as Json | undefined;
    return { status: "GITHUB_NATIVE_RESULT_REVIEW_RECORDED", run_id: runId, parent_run_id: grant.parent_run_id,
      native_evidence_digest: preview.evidence_digest, result_materials_digest: grant.evidence_digest,
      intake_status: intake.status, run_status: result.status, stop_reason: result.stop_reason,
      reads_used: result.reads_used, model_calls_used: result.model_calls_used,
      finding_status: assessment?.status ?? null, finding_ref: assessment?.registered_finding_ref ?? null,
      current_candidate_coverage_updated: false, final_eligible: false, release_authorized: false };
  } finally {
    if (timer) clearInterval(timer);
    controller.abort();
    await renewing;
    try {
      await api?.close();
    } finally {
      await Promise.allSettled([mcp?.close(), runtime?.close()]);
      try { if (claim) await store.release(claim); }
      finally { await lease.close(); }
    }
  }
}
