import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { componentObservationKind, evidenceReviewDigest, parseComponentEvidenceReviewInput } from "@egap/contracts";
import { Runtime, type RuntimeConfig } from "@egap/verify-runtime";
import { verifyLocalModelIdentity, type Json } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase } from "./config.js";
import { createBoundedReadMcpServer, McpArchiveReader, RegisteredArchive } from "./evidence-mcp.js";
import { launchGraph } from "./evidence-worker.js";
import { PhaseResultLease, phaseLaunchCredential } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";

const execute = promisify(execFile);
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const profile = "LOCAL_COMPONENT_RESULT_REVIEW_V1";
const limits = { model_calls: 4, reads: 1, no_progress: 2 };
type WorkerSettings = {
  schema_version: 1; ledger_dsn_file: string; run_id: string; baseline_sha: string; candidate_sha: string;
  bundle_digest: string; repository: string; experiment_id: string; result_file_sha256: string; model: RuntimeConfig["model"];
};

function buildReviewTask(settings: WorkerSettings, observation: Json) {
  const target = { tenant_id: "egap-local-component", historical_run_id: settings.run_id, experiment_id: settings.experiment_id,
    accepted_binding_sha256: observation.accepted_binding_sha256, subject_sha256: observation.subject_sha256,
    evidence_sha256: observation.evidence_sha256 };
  const requirement = String((observation.assertion as Json).requirement_ref);
  const content = JSON.stringify(observation);
  const source = "commercial-result:" + settings.result_file_sha256, sha256 = sha(content);
  const request_items = [{ item_id: "current-component-comparison", required: true, kind: componentObservationKind, target,
    acceptance_criteria: ["用四组原观察说明主组的版本差异和对照是否稳定，保留模型预测的失配。",
      "指出规则断言是否经过独立绑定，并写出原生业务验证仍缺少的证据。"] }];
  const specification = { target, request_items, material_sha256: sha256, candidate_sha: settings.candidate_sha };
  const requestDigest = evidenceReviewDigest(specification);
  return parseComponentEvidenceReviewInput({ schema_version: 2, task_mode: "EVIDENCE_REVIEW", scope: "LOCAL_COMPONENT_OBSERVATION",
    tenant_id: target.tenant_id, candidate_sha: settings.candidate_sha, historical_run_id: settings.run_id,
    request_id: "component-review:" + requestDigest, request_spec_revision: 1, request_spec_sha256: requestDigest,
    case_id: "component-experiment:" + settings.experiment_id, case_scope_revision: 1,
    task_id: "component-observation:" + target.subject_sha256, obligation_id: requirement + ":ISOLATED_COMPONENT_OBSERVATION",
    source_bundle_id: settings.run_id, source_bundle_sha256: settings.bundle_digest,
    goal: "依据当前候选四组隔离组件观察给出可复核的比对说明，记录预测差异和所需业务补证。",
    reviewed_policy: { policy_id: profile, policy_version: "1", sha256: sha(profile) },
    authorized_manifest: { manifest_id: source, manifest_version: "1", sha256: settings.result_file_sha256 },
    request_items,
    materials: [{ material_ref: source, kind: componentObservationKind, title: "已结算组件主组与对照观察", content, sha256,
      provenance: { ...target, candidate_sha: settings.candidate_sha, source_ref: source, source_sha256: sha256 } }],
  });
}

/**
 * 操作员指定原计划与结果摘要 → Python 只读重建 → 精确 Run/租约 → MCP → 原 ReAct Graph。
 * 父计划不重开；同一原件重复启动复用子 Run，模型只能提出带实际回执的证据说明。
 */
export async function runCommercialResultReview(filename: string, abort: AbortSignal, mode: "run" | "status" = "run") {
  const config = await readPhasePrivateFile(filename, 16_384);
  const settings = JSON.parse(config.toString("utf8")) as WorkerSettings;
  if (settings?.schema_version !== 1 || Object.keys(settings).length !== 10 || !uuid.test(settings.run_id) ||
      ![settings.baseline_sha,settings.candidate_sha].every(value => typeof value === "string" && commit.test(value)) ||
      ![settings.bundle_digest,settings.result_file_sha256].every(value => typeof value === "string" && hash.test(value)) ||
      ![settings.ledger_dsn_file,settings.repository].every(value => typeof value === "string" && isAbsolute(value)) ||
      !/^[a-z0-9_-]{3,64}$/.test(settings.experiment_id) || !settings.model)
    throw new Error("COMPONENT_RESULT_REVIEW_CONFIG_INVALID");
  const dsn = await readPhasePrivateFile(settings.ledger_dsn_file, 16_384), databaseUrl = dsn.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const reader = join(root,"tools/verify-capabilities/commercial_result.py");
  const readOriginal = async (signal: AbortSignal) => {
    const { stdout } = await execute(join(root,"tools/product-boundary/.venv/bin/python"), [reader,
      "--ledger-dsn-file",settings.ledger_dsn_file,"--run-id",settings.run_id,"--expected-baseline",settings.baseline_sha,
      "--expected-candidate",settings.candidate_sha,"--expected-bundle-digest",settings.bundle_digest,
      "--repository",settings.repository,"--experiment",settings.experiment_id,"--expected-result-sha256",settings.result_file_sha256],
      { cwd:root, encoding:"utf8", maxBuffer:32_768, timeout:12_000, signal,
        env:{ PATH:process.env.PATH ?? "/usr/bin:/bin", LANG:"en_US.UTF-8" } });
    const packet = JSON.parse(stdout) as Json;
    if (packet.status !== "CURRENT_COMPONENT_RESULT_RECONSTRUCTED" || packet.parent_run_id !== settings.run_id ||
        packet.parent_bundle_digest !== settings.bundle_digest || packet.original_result_sha256 !== settings.result_file_sha256 ||
        packet.baseline_sha !== settings.baseline_sha || packet.candidate_sha !== settings.candidate_sha || packet.experiment_id !== settings.experiment_id)
      throw new Error("COMPONENT_RESULT_REVIEW_SUBJECT_CHANGED");
    return packet;
  };

  const result = await readOriginal(abort), task = buildReviewTask(settings,result), inputSha256 = evidenceReviewDigest(task);
  const key = evidenceReviewDigest([profile, settings.run_id, settings.result_file_sha256]);
  const id = key.slice(0,8) + "-" + key.slice(8,12) + "-5" + key.slice(13,16) + "-8" + key.slice(17,20) + "-" + key.slice(20,32);
  const lease = await PhaseResultLease.acquire(databaseUrl,id), signal = AbortSignal.any([abort,lease.signal]);
  let runtime: Runtime | undefined, api: ReturnType<typeof createVerifyServer> | undefined;
  let mcp: ReturnType<typeof createBoundedReadMcpServer> | undefined;
  try {
    const assertCurrent = async () => {
      signal.throwIfAborted();
      await lease.assertHeld();
      if (!(await readPhasePrivateFile(filename,16_384)).equals(config) ||
          !(await readPhasePrivateFile(settings.ledger_dsn_file,16_384)).equals(dsn) ||
          evidenceReviewDigest(await readOriginal(signal)) !== evidenceReviewDigest(result))
        throw new Error("COMPONENT_RESULT_REVIEW_SOURCE_CHANGED");
    };
    const snapshot = async (graphStarted: boolean, graphInterrupted: boolean) => {
      const { row, calls, operations } = await lease.auditSnapshot(settings.run_id);
      await assertCurrent();
      if (row.bundle_digest !== inputSha256 || evidenceReviewDigest(row.bundle) !== inputSha256)
        throw new Error("COMPONENT_RESULT_REVIEW_RUN_CHANGED");
      const receipts = (row.state.read_receipts as Json[]).filter(receipt => receipt.transport === "MCP_COMPONENT_RESULT" &&
        receipt.status === "COMPLETED" && receipt.candidate_epoch === 1 && receipt.start_line === 1 && receipt.end_line === 1 &&
        task.materials.some(m => receipt.source_sha256 === m.sha256 && receipt.material_ref === m.material_ref));
      const usage = (field: string) => calls.reduce((sum,call) => sum + (Number(call.usage?.[field]) || 0),0);
      return { status:"COMMERCIAL_COMPONENT_REVIEW_SNAPSHOT", run_id:id, parent_run_id:settings.run_id, candidate_sha:settings.candidate_sha,
        evidence_sha256:result.evidence_sha256, run_status:row.state.status, stop_reason:row.state.stop_reason, event_seq:row.state.event_seq,
        reads_used:row.state.reads_used, exact_mcp_read_refs:receipts.map(receipt => receipt.receipt_ref), model_calls:calls.length,
        known_prompt_tokens:usage("prompt_tokens"), known_output_tokens:usage("output_tokens"),
        pending_reconciliation:[...calls,...operations].some(row => ["RESERVED","QUEUED","DISPATCHED","UNKNOWN"].includes(row.status)),
        evidence_response_proposed:operations.some(op => op.status === "COMPLETED" && op.action_kind === "PROPOSE_EVIDENCE_RESPONSE"),
        graph_started:graphStarted, graph_interrupted:graphInterrupted, native_business_executed:false,
        current_candidate_coverage:[], qa_acceptance:"NOT_EVALUATED", final_eligible:false, release_authorized:false };
    };
    if (mode === "status") return await snapshot(false,false);

    await assertCurrent();
    await verifyLocalModelIdentity(settings.model,signal);
    const archive = new RegisteredArchive();
    archive.register(id,task.materials);
    // 每次读都重新确认原件。缓存只能复用同一字节窗口，不能缓存来源授权。
    const token = randomBytes(32).toString("hex");
    mcp = createBoundedReadMcpServer({
      async list(runId) { await assertCurrent(); return archive.list(runId); },
      async read(input) { await assertCurrent(); return archive.read(input); },
    },token,"component_result");
    const endpoint = await mcp.listen({ host:"127.0.0.1",port:0 });
    runtime = new Runtime({ databaseUrl, model:settings.model, plannerPrompt:profile,
      componentEvidenceReview:{ runId:id,inputSha256 }, evidenceReadPort:new McpArchiveReader(endpoint + "/mcp",token,15_000,"component.results.read"),
      async assertEvidenceDispatchAllowed(runId) {
        if (runId !== id) throw new Error("COMPONENT_RESULT_REVIEW_SCOPE_DENIED");
        await assertCurrent();
      },
    });
    const moduleFiles = [new URL(import.meta.url),new URL("evidence-mcp.js",import.meta.url),new URL("evidence-worker.js",import.meta.url),
      new URL("phase-result-launch-store.js",import.meta.url),pathToFileURL(reader),
      new URL("../../../services/verify-agent/src/verify_agent/graph.py",import.meta.url),
      new URL("../../../services/verify-agent/src/verify_agent/runtime_port.py",import.meta.url)];
    const worker = evidenceReviewDigest(await Promise.all(moduleFiles.map(async file => sha(await readFile(file)))));
    const directory = join(root,"artifacts/commercial-component-reviews",id);
    const credential = await phaseLaunchCredential(directory,id,
      { worker,inputSha256,limits,configuration_sha256:sha(config),runtime_config_digest:runtime.configDigest },true);
    await runtime.store.migrate();
    await runtime.acceptRun(task,credential.identity.token,limits,id);
    const state = await runtime.reconcileProjection(id);
    if (state.status !== "ACTIVE") return await snapshot(false,false);
    api = createVerifyServer(runtime);
    const address = await api.listen({ host:"127.0.0.1",port:0 });
    let interrupted = false;
    try { await launchGraph({ runtime_origin:address,run_id:id,token_file:credential.tokenFile,
      output_file:join(directory,"graph." + randomUUID() + ".private.json"),signal }); }
    catch { interrupted = true; }
    await runtime.reconcileProjection(id);
    return await snapshot(true,interrupted);
  } finally {
    try { await api?.close(); } finally { try { await mcp?.close(); } finally {
      try { await runtime?.close(); } finally { await lease.close(); }
    } }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController(), stop = () => controller.abort();
  process.once("SIGINT",stop);
  process.once("SIGTERM",stop);
  void (async () => {
    const argv = process.argv.slice(2), mode = argv[0] === "status" ? "status" : "run";
    const [arg,file,extra] = mode === "status" ? argv.slice(1) : argv;
    if (arg !== "--config" || !file || extra !== undefined || !isAbsolute(file)) throw new Error("COMPONENT_RESULT_REVIEW_USAGE");
    process.stdout.write(JSON.stringify(await runCommercialResultReview(file,controller.signal,mode)) + "\n");
  })().catch(error => {
    const message: unknown = error?.message;
    process.stderr.write(JSON.stringify({ status:"COMPONENT_RESULT_REVIEW_UNAVAILABLE",
      code:typeof message === "string" && /^[A-Z_0-9]{3,100}$/.test(message) ? message : "COMPONENT_RESULT_REVIEW_FAILED" }) + "\n");
    process.exitCode = 2;
  }).finally(() => { process.off("SIGINT",stop); process.off("SIGTERM",stop); });
}
