import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceReviewDigest } from "@egap/contracts";
import { Runtime, type RuntimeConfig } from "@egap/verify-runtime";
import type { Json } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase, loadConfig } from "./config.js";
import { createBoundedReadMcpServer, McpArchiveReader } from "./evidence-mcp.js";
import { launchGraph } from "./evidence-worker.js";
import { PhaseResultLease, phaseLaunchCredential } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root, phaseWorkerSummary } from "./phase-result-worker.js";
import { loadR6PostReplayReaders } from "./r6-post-replay-evidence.js";
import { prepareR6PostReplayReview, r6PostReplayRunId } from "./r6-post-replay-review.js";
import { RepairApprovalStore } from "./repair-approvals.js";
import { installRepairReviews } from "./repair-review-installation.js";
import { ReviewStore } from "./store.js";

const hash = /^[a-f0-9]{64}$/;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const profile = "R6_POST_REPLAY_EVIDENCE_V1";
const limits = { model_calls: 4, reads: 2, no_progress: 2 };
interface WorkerSettings {
  schema_version: 1;
  workbench_config_file: string;
  runtime_dsn_file: string;
  approval_id: string;
  owner_actor_id: string;
  model: RuntimeConfig["model"];
}

/**
 * 操作员配置 → 原审批负责人 → 唯一 PG 运行租约 → MCP 取证 → 同一 Python Graph。
 * 这些证据是独立试验的归档，Agent 产生补证提案。产品重试与发布仍归原有执行域。
 */
export async function runR6PostReplayAgent(filename: string, abort: AbortSignal, mode: "run" | "status" = "run") {
  const config = await readPhasePrivateFile(filename, 16_384);
  const settings = JSON.parse(config.toString("utf8")) as WorkerSettings;
  if (!settings || settings.schema_version !== 1 || Object.keys(settings).length !== 6 ||
      ![settings.workbench_config_file, settings.runtime_dsn_file].every(file => typeof file === "string" && isAbsolute(file)) ||
      typeof settings.approval_id !== "string" || !hash.test(settings.approval_id) ||
      typeof settings.owner_actor_id !== "string" || !settings.owner_actor_id || !settings.model ||
      typeof settings.model !== "object" || Array.isArray(settings.model)) throw new Error("R6_POST_REPLAY_WORKER_CONFIG_INVALID");
  const webFile = await readPhasePrivateFile(settings.workbench_config_file, 65_536);
  const dsnFile = await readPhasePrivateFile(settings.runtime_dsn_file, 16_384);
  const databaseUrl = dsnFile.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const web = await loadConfig(settings.workbench_config_file);
  const actor = web.identities.find(identity => identity.actor.id === settings.owner_actor_id && identity.actor.role === "SOURCE")?.actor;
  const source = (await loadR6PostReplayReaders(web.r6_post_replay_evidence_files ?? [])).get(settings.approval_id);
  if (!actor || !source || web.repair_reviews === undefined) throw new Error("R6_POST_REPLAY_WORKER_SCOPE_UNREGISTERED");
  const id = r6PostReplayRunId(actor, source.attachment);
  const lease = await PhaseResultLease.acquire(databaseUrl, id), signal = AbortSignal.any([abort, lease.signal]);
  const store = new ReviewStore(web.database_url);
  let runtime: Runtime | undefined, api: ReturnType<typeof createVerifyServer> | undefined;
  let mcp: ReturnType<typeof createBoundedReadMcpServer> | undefined;
  try {
    const fence = async () => {
      signal.throwIfAborted();
      await lease.assertHeld();
      const files = [filename, settings.workbench_config_file, settings.runtime_dsn_file];
      const originals = [config, webFile, dsnFile];
      for (const [index, file] of files.entries()) {
        if (!(await readPhasePrivateFile(file, index === 1 ? 65_536 : 16_384)).equals(originals[index]!))
          throw new Error("R6_POST_REPLAY_WORKER_CONFIG_CHANGED");
      }
    };
    await fence();
    const approvals = new RepairApprovalStore(store.pool);
    if (mode === "run") await installRepairReviews(approvals, web.repair_reviews, web.identities, new Map());
    const approvalReader = mode === "status" ? { view: approvals.viewArchivedByOwner.bind(approvals) } : approvals;
    const { task, registry, assertCurrent } = await prepareR6PostReplayReview(approvalReader, actor, source, fence, signal);
    const snapshot = (state: Json, proposed: boolean, started: boolean, interrupted: boolean) => {
      const fullReceipts = (state.read_receipts as Json[]).filter(receipt => receipt.transport === "MCP_ARCHIVE" &&
        receipt.status === "COMPLETED" && receipt.candidate_epoch === 1 &&
        task.materials.some(row => row.material_ref === receipt.material_ref && row.sha256 === receipt.source_sha256 &&
          receipt.start_line === 1 && receipt.end_line === row.content.split("\n").length));
      return { ...phaseWorkerSummary(id, state, started, interrupted), status: "R6_POST_REPLAY_AGENT_SNAPSHOT",
        candidate_sha: task.candidate_sha, source_trial_id: task.historical_run_id, evidence_sha256: source.attachment.evidence_sha256,
        source_profile: "LOCAL_ARCHIVED_EVIDENCE", stop_reason: state.stop_reason,
        exact_mcp_read_refs: fullReceipts.map(receipt => receipt.receipt_ref), evidence_response_proposed: proposed };
    };
    if (mode === "status") {
      // 审计读取现有 Run 和原件，无需复用旧模型/编译产物的派发身份。
      // 任务不一致时仍拒绝回流；同一原件的历史读回执可以跨部署查询。
      if (!(await lease.exists())) throw new Error("R6_POST_REPLAY_AGENT_NOT_STARTED");
      const saved = await lease.auditSnapshot(id), { row, calls, operations } = saved;
      if (row.state.run_id !== id || row.bundle_digest !== evidenceReviewDigest(task) ||
          evidenceReviewDigest(row.bundle) !== row.bundle_digest) throw new Error("R6_POST_REPLAY_AGENT_SNAPSHOT_CHANGED");
      await assertCurrent();
      const savedProjection = snapshot({ ...row.state, model_calls: calls, operations },
        operations.some(operation => operation.action_kind === "PROPOSE_EVIDENCE_RESPONSE" && operation.status === "COMPLETED"),
        false, false);
      return { ...savedProjection, pending_reconciliation: [...calls, ...operations].some(operation =>
        ["RESERVED", "QUEUED", "DISPATCHED", "UNKNOWN"].includes(operation.status)) };
    }
    const secret = randomBytes(32).toString("hex");
    mcp = createBoundedReadMcpServer(registry, secret, "post_replay");
    const endpoint = await mcp.listen({ host: "127.0.0.1", port: 0 });
    runtime = new Runtime({ databaseUrl, model: settings.model, plannerPrompt: profile,
      evidenceReadPort: new McpArchiveReader(endpoint + "/mcp", secret, 15_000, "repair.replay.read"),
      async assertEvidenceDispatchAllowed(runId) {
        if (runId !== id) throw new Error("R6_POST_REPLAY_READ_SCOPE_DENIED");
        await assertCurrent();
      },
    });
    await runtime.store.migrate();
    const moduleFiles = [import.meta.url, new URL("r6-post-replay-review.js", import.meta.url),
      new URL("r6-post-replay-evidence.js", import.meta.url), new URL("evidence-mcp.js", import.meta.url),
      new URL("../../../tools/platform-boundary/saas_r6_post_reevaluation_originals.py", import.meta.url),
      new URL("../../../services/verify-agent/src/verify_agent/graph.py", import.meta.url)];
    const worker = evidenceReviewDigest(await Promise.all(moduleFiles.map(async file => sha(await readFile(new URL(file))))));
    const directory = join(root, "artifacts/r6-post-replay-agent", id);
    const credential = await phaseLaunchCredential(directory, id, { schema_version: 1, run_id: id,
      worker, limits, configuration_sha256: sha(config), task_sha256: evidenceReviewDigest(task), runtime_config_digest: runtime.configDigest }, true);
    await assertCurrent();
    await runtime.acceptRun(task, credential.identity.token, limits, id);
    let state = await runtime.reconcileProjection(id);
    let started = false, interrupted = false;
    if (state.status === "ACTIVE" && phaseWorkerSummary(id, state, false, false).pending_reconciliation === false) {
      api = createVerifyServer(runtime);
      const address = await api.listen({ host: "127.0.0.1", port: 0 });
      started = true;
      try {
        await launchGraph({ runtime_origin: address, run_id: id, token_file: credential.tokenFile,
          output_file: join(directory, "graph." + randomUUID() + ".private.json"), signal });
      } catch { interrupted = true; }
      await api.close();
      api = undefined;
      state = await runtime.reconcileProjection(id);
    }
    await assertCurrent();
    const proposalExists = (state.operations as Json[]).some(row => row.status === "COMPLETED" &&
      (row.result as Json | null)?.evidence_response !== undefined);
    return snapshot(state, proposalExists, started, interrupted);
  } finally {
    try { await api?.close(); } finally { try { await mcp?.close(); } finally {
      try { await runtime?.close(); } finally { try { await store.close(); } finally { await lease.close(); } }
    } }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController(), onStop = () => controller.abort();
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  void (async () => {
    const args = process.argv.slice(2), mode = args[0] === "status" ? "status" : "run";
    const [flag, file, extra] = mode === "status" ? args.slice(1) : args;
    if (extra !== undefined || flag !== "--config" || !file || !isAbsolute(file))
      throw new Error("R6_POST_REPLAY_WORKER_USAGE");
    process.stdout.write(JSON.stringify(await runR6PostReplayAgent(file, controller.signal, mode)) + "\n");
  })().catch(error => {
    const message: unknown = error?.code ?? error?.message;
    const code = typeof message === "string" && /^[A-Z_0-9]{3,100}$/.test(message) ? message : "R6_POST_REPLAY_WORKER_FAILED";
    process.stderr.write(JSON.stringify({ status: "R6_POST_REPLAY_AGENT_UNAVAILABLE", code }) + "\n");
    process.exitCode = 2;
  }).finally(() => {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  });
}
