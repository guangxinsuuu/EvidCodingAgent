import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { ProjectReviewAdmission, Runtime, type RegisteredReviewProject, type RuntimeConfig } from "@egap/verify-runtime";
import { digest, materialReadWindows, readWindowGaps, validateBundle, verifyLocalModelIdentity,
  type Json, type RepairRecheckSourcePort } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase } from "./config.js";
import { launchGraph } from "./evidence-worker.js";
import { parseGitHubRepairBrief } from "./github-repair-source.js";
import { PhaseResultLease, phaseLaunchCredential } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root, phaseWorkerSummary } from "./phase-result-worker.js";
import type { RepairReviewObject } from "./repair-approvals.js";
import { createRepairRecheckMcpServer, McpRepairRecheckReader, RegisteredRepairRecheckEvidence,
  type RepairRecheckEvidenceBinding } from "./repair-recheck-mcp.js";
import { assembleRepairRecheckReview, McpRepairRecheckSource, repairRecheckReviewRunId } from "./repair-recheck-review.js";

const execute = promisify(execFile);
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const fields = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
function requireScope(valid: unknown, code: string): asserts valid { if (!valid) throw new Error(code); }
const gitIdentity = (value: unknown) => {
  const row = fields(value), { commit, tree } = row;
  requireScope(Object.keys(row).length === 2 && [commit, tree].every(id => typeof id === "string" && /^[a-f0-9]{40}$/.test(id)),
    "GITHUB_RECHECK_GRAPH_INVALID_GIT_OBJECT");
  return { commit: String(commit), tree: String(tree) };
};

async function readApproval(databaseUrl: string, approvalId: string) {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2500, statement_timeout: 3000 });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows: [row] } = await client.query<{ reviewed_object: RepairReviewObject }>(
      "SELECT reviewed_object FROM egap_repair_reviews.approvals WHERE id=$1", [approvalId]);
    requireScope(row && digest(row.reviewed_object) === approvalId, "GITHUB_RECHECK_GRAPH_APPROVAL_SCOPE_MISMATCH");
    return parseGitHubRepairBrief(row!.reviewed_object.brief);
  } finally { await client.end(); }
}

/**
 * 已关闭 C1 许可 → 只读原件 → MCP → 通用 Runtime 和 LangGraph。
 * 原件决定复验状态，模型只能基于受信观察结束审查。Run 和预算独立于原 C0 Finding。
 */
export async function runGitHubRepairRecheckGraph(filename: string, mode: "run" | "status", abort: AbortSignal) {
  const path = resolve(root, filename), configBytes = await readPhasePrivateFile(path, 16_384);
  const config = fields(JSON.parse(configBytes.toString("utf8")));
  const { audit_config_file: audit, runtime_dsn_file: runtimeFile, workbench_dsn_file: workbenchFile,
    approval_id: approvalId, native_evidence_digest: evidenceDigest } = config;
  requireScope(Object.keys(config).length === 8 && config.schema_version === 1 &&
    [audit, runtimeFile, workbenchFile].every(file => typeof file === "string" && resolve(root, file) === file) &&
    [approvalId, evidenceDigest].every(value => typeof value === "string" && hash.test(value)) &&
    config.model && typeof config.model === "object" && config.registered_project && typeof config.registered_project === "object",
  "GITHUB_RECHECK_GRAPH_CONFIG_INVALID");
  const files = [String(audit), String(runtimeFile), String(workbenchFile)];
  const [auditBytes, runtimeBytes, workbenchBytes] = await Promise.all(files.map(file => readPhasePrivateFile(file, 16_384)));
  const databaseUrl = runtimeBytes!.toString("utf8").trim(), workbenchUrl = workbenchBytes!.toString("utf8").trim();
  assertLocalDatabase(databaseUrl); assertLocalDatabase(workbenchUrl);
  const brief = await readApproval(workbenchUrl, String(approvalId)), origin = brief.github_origin;
  const installed = async () => {
    const current = await Promise.all([path, ...files].map(file => readPhasePrivateFile(file, 16_384)));
    requireScope(current.every((raw, i) => raw.equals([configBytes, auditBytes, runtimeBytes, workbenchBytes][i]!)),
      "GITHUB_RECHECK_GRAPH_CONFIG_CHANGED");
  };
  const readOriginal = async (signal: AbortSignal) => {
    await installed();
    const { stdout } = await execute(join(root, "tools/product-boundary/.venv/bin/python"),
      [join(root, "tools/platform-boundary/github_r6_recheck_graph_originals.py"), "--config", String(audit)],
      { cwd: root, signal, timeout: 22_000, maxBuffer: 128_000, encoding: "utf8",
        env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    const envelope = fields(JSON.parse(stdout)), evidenceText = envelope.evidence_json;
    requireScope(envelope.status === "LOCAL_RECHECK_RESULT_ORIGINALS_READY" && typeof evidenceText === "string" &&
      sha(evidenceText) === envelope.evidence_digest && envelope.native_recheck_evidence_digest === evidenceDigest &&
      envelope.approval_id === approvalId && envelope.finding_run_id === brief.review_run_id && envelope.origin_digest === digest(origin),
    "GITHUB_RECHECK_GRAPH_ORIGINAL_CHANGED");
    await installed();
    return { status: String(envelope.status), evidence_digest: String(envelope.evidence_digest),
      evidence: fields(JSON.parse(String(evidenceText))) };
  };
  const original = await readOriginal(abort), e = original.evidence;
  const permitId = String(e.permit_id), experimentRunId = String(e.run_id);
  requireScope(uuid.test(permitId) && uuid.test(experimentRunId) && permitId !== origin.permit_id &&
    hash.test(String(e.recheck_subject_digest)), "GITHUB_RECHECK_GRAPH_PERMIT_INVALID");
  const runId = repairRecheckReviewRunId(brief.review_run_id, permitId), lease = await PhaseResultLease.acquire(databaseUrl, runId);
  const signal = AbortSignal.any([abort, lease.signal]), fence = async () => {
    signal.throwIfAborted(); await lease.assertHeld(); await installed(); signal.throwIfAborted();
  };
  let runtime: Runtime | undefined, server: ReturnType<typeof createVerifyServer> | undefined;
  let mcp: ReturnType<typeof createRepairRecheckMcpServer> | undefined;
  try {
    const previous = await lease.settledParent(brief.review_run_id);
    const parent = validateBundle(previous.bundle), upstream = origin.task.source;
    requireScope(upstream.kind === "GITHUB_PULL_REQUEST" && parent.phase_result_source &&
      previous.bundle_digest === brief.review_bundle_digest && digest(parent) === previous.bundle_digest &&
      digest(previous.state.review_task) === digest(origin.task), "GITHUB_RECHECK_GRAPH_PARENT_CHANGED");
    const project = new ProjectReviewAdmission(config.registered_project as RegisteredReviewProject);
    requireScope(project.profileDigest === brief.project.profile_digest &&
      project.profile.repository.kind === "GITHUB_PULL_REQUEST", "GITHUB_RECHECK_GRAPH_PROJECT_CHANGED");
    const binding: RepairRecheckEvidenceBinding = { review_run_id: runId, experiment_run_id: experimentRunId, permit_id: permitId,
      subject_digest: String(e.recheck_subject_digest), evidence_digest: original.evidence_digest, protocol: 5,
      baseline: gitIdentity(e.comparison_baseline), repair_input: gitIdentity(e.repair_input), candidate: gitIdentity(e.candidate) };
    const registry = new RegisteredRepairRecheckEvidence(binding, { async readFresh() { return readOriginal(signal); } }, fence);
    const task = await assembleRepairRecheckReview(parent, brief, binding, registry, undefined, original);
    // 一份 QA 材料可能超过一个读取窗口。预算按 Runtime 实际窗口计数，完全读不下时在登记前拒绝。
    const originals = task.materials.filter(row => row.kind === "CURRENT_REPAIR_RECHECK");
    const reads = originals.reduce((sum, row) => sum + materialReadWindows(task, { read_receipts: [] }, row).length, 0);
    requireScope(reads >= originals.length && reads <= 8 && originals.every(row => readWindowGaps(row).length === 0),
      "GITHUB_RECHECK_GRAPH_ORIGINALS_EXCEED_READ_BUDGET");
    const limits = { model_calls: 2, reads, no_progress: 2, plan_repairs: 0 };
    const registered = project.freezeTask(task, upstream);
    const secret = randomBytes(32).toString("hex");
    mcp = createRepairRecheckMcpServer(registry, secret);
    const address = await mcp.listen({ host: "127.0.0.1", port: 0 });
    const source = new McpRepairRecheckSource(registry, new McpRepairRecheckReader(address + "/mcp", secret), task);
    const worker = digest(await Promise.all([new URL(import.meta.url), ...["tools/platform-boundary/github_r6_recheck_graph_originals.py",
      "services/verify-agent/src/verify_agent/graph.py", "apps/review-workbench/dist/repair-recheck-review.js",
      "apps/review-workbench/dist/repair-recheck-mcp.js"].map(file => new URL(pathToFileURL(join(root, file))))]
      .map(async file => sha(await readFile(file)))));
    const fenced: RepairRecheckSourcePort = { identity: { ...source.identity, worker_build: worker, fence: "PG_SESSION_V1" },
      async authorize(bundle) { await fence(); const receipt = await source.authorize(bundle); await fence(); return receipt; },
      async read(input) { await fence(); const receipt = await source.read(input); await fence(); return receipt; } };
    const model = config.model as RuntimeConfig["model"];
    if (mode === "run") await verifyLocalModelIdentity(model, signal);
    runtime = new Runtime({ databaseUrl, model, plannerPrompt: "GITHUB_REPAIR_RECHECK_V1",
      registeredProject: project.profile, githubRepairRecheckBinding: source.identity.binding_digest,
      repairRecheckSource: fenced, repairRecheckIntake: "BOUND_ORIGINALS_V1", repairRecheckClosure: "SCOPED_NATIVE_QA_V1" });
    // 不同隔离数据库可能复用同一源快照。各安装分开保存凭据，数据库仍以 Run 和配置摘要拒绝换预算。
    const installation = sha(configBytes);
    const directory = join(root, "artifacts/github-repair-recheck-review", installation, runId);
    const spec = { schema_version: 1, run_id: runId, approval_id: approvalId, config_sha256: installation,
      task_digest: digest(task), native_evidence_digest: evidenceDigest, worker, limits, runtime_config_digest: runtime.configDigest };
    const credential = await phaseLaunchCredential(directory, runId, spec, mode === "run");
    await fence();
    if (mode === "status") requireScope(await lease.exists(), "GITHUB_RECHECK_GRAPH_NOT_STARTED");
    await runtime.acceptRun(task, credential.identity.token, limits, runId, registered);
    let state = await runtime.reconcileProjection(runId);
    const active = () => state.status === "ACTIVE" && !phaseWorkerSummary(runId, state, false, false).pending_reconciliation;
    let intake: Json | undefined;
    if (mode === "run" && active() && state.model_calls_used === 0) {
      intake = await runtime.intakeRepairRecheckOriginals(runId);
      state = await runtime.reconcileProjection(runId);
    }
    let graphStarted = false, graphInterrupted = false;
    // 本入口取证顺序固定。仍有必读材料的 Run 留给恢复，不能把读取预算或来源故障交给模型猜。
    if (mode === "run" && active() && fields(state.repair_recheck_read_status).status === "REPAIR_RECHECK_READ_COMPLETE") {
      await fence();
      server = createVerifyServer(runtime);
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      graphStarted = true;
      try { await launchGraph({ runtime_origin: origin, run_id: runId, token_file: credential.tokenFile,
        output_file: join(directory, `graph.${randomUUID()}.private.json`), signal }); }
      catch { graphInterrupted = true; }
      await server.close(); server = undefined;
      await fence(); state = await runtime.reconcileProjection(runId);
    }
    return { ...phaseWorkerSummary(runId, state, graphStarted, graphInterrupted), status: "GITHUB_REPAIR_RECHECK_REVIEW_SNAPSHOT",
      candidate_sha: binding.candidate.commit, experiment_run_id: binding.experiment_run_id,
      ...(intake ? { original_intake_status: intake.status } : {}),
      native_evidence_digest: evidenceDigest, read_status: state.repair_recheck_read_status, final_eligible: false, release_authorized: false };
  } finally {
    try { await server?.close(); } finally { try { await mcp?.close(); } finally {
      try { await runtime?.close(); } finally { await lease.close(); }
    } }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, flag, filename] = process.argv.slice(2);
  const controller = new AbortController(), onStop = () => controller.abort();
  process.once("SIGINT", onStop); process.once("SIGTERM", onStop);
  void (async () => {
    if ((mode !== "run" && mode !== "status") || flag !== "--config" || !filename || process.argv.length !== 5)
      throw new Error("GITHUB_RECHECK_GRAPH_USAGE");
    process.stdout.write(JSON.stringify(await runGitHubRepairRecheckGraph(filename, mode, controller.signal)) + "\n");
  })().catch(error => {
    const code = error?.code ?? error?.message;
    process.stderr.write(JSON.stringify({ status: "GITHUB_RECHECK_GRAPH_UNAVAILABLE",
      code: typeof code === "string" && /^[A-Z_0-9]{3,100}$/.test(code) ? code : "GITHUB_RECHECK_GRAPH_FAILED" }) + "\n");
    process.exitCode = 1;
  }).finally(() => { process.off("SIGINT", onStop); process.off("SIGTERM", onStop); });
}
