import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { evidenceReviewDigest, nativeReplayObservationKind, parseNativeReplayEvidenceReviewInput } from "@egap/contracts";
import { Runtime, type RuntimeConfig } from "@egap/verify-runtime";
import { nativeReplayPairIdentity, projectNativeReplayEvidence, verifyLocalModelIdentity, type Json } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase } from "./config.js";
import { createBoundedReadMcpServer, McpArchiveReader, RegisteredArchive } from "./evidence-mcp.js";
import { launchGraph } from "./evidence-worker.js";
import { PhaseResultLease, phaseLaunchCredential } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";

const execute = promisify(execFile);
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const profile = "LOCAL_R6_NATIVE_REPLAY_RESULT_REVIEW_V2";
// 一次 READ、一次解读、最多一次修正。重启恢复同一组额度，不重新发放。
const limits = { model_calls: 3, reads: 1, no_progress: 2 };
type Settings = { schema_version: 1; comparison_config_file: string; expected_readback_sha256: string; model: RuntimeConfig["model"] };

/** 组合父计划和两侧原试验的身份。证据请求绑定本地已结算比较及新的只读子 Run。 */
function buildTask(result: Json, parentBundleDigest: string) {
  const sides = result.sides as Json;
  const target = { tenant_id:"egap-local-native-replay", historical_run_id:String(result.run_id),
    ...nativeReplayPairIdentity(sides.baseline as Json, sides.candidate as Json, parentBundleDigest),
    accepted_binding_sha256:result.accepted_plan_binding_sha256, evidence_sha256:result.readback_sha256 };
  const candidate = String(result.candidate_sha), content = JSON.stringify(result), contentDigest = sha(content);
  const source = "r6-native-replay:" + String(result.readback_sha256);
  const request_items = [{ item_id:"r6-native-timing-comparison", required:true, kind:nativeReplayObservationKind, target,
    acceptance_criteria:["按两版和两种用量工况报告 J2 前后原 Job 是否仍被复用。",
      "保留实际对照与候选预测的分歧，并指出结论适用的业务范围。"] }];
  const identity = evidenceReviewDigest({target,candidate,content_sha256:contentDigest,request_items});
  const task = parseNativeReplayEvidenceReviewInput({ schema_version:2, task_mode:"EVIDENCE_REVIEW", scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",
    tenant_id:target.tenant_id, candidate_sha:candidate, historical_run_id:target.historical_run_id,
    request_id:"native-replay-review:" + identity, request_spec_revision:1, request_spec_sha256:identity,
    case_id:target.experiment_id, case_scope_revision:1, task_id:"native-replay-observation:" + target.subject_sha256,
    obligation_id:"R6:ORIGINAL_REQUEST_AFTER_REEVALUATION", source_bundle_id:target.historical_run_id, source_bundle_sha256:parentBundleDigest,
    goal:"复核已结算的原生重放对照，准确记录时序、版本和预测的关系。",
    reviewed_policy:{policy_id:profile,policy_version:"2",sha256:sha(profile)},
    authorized_manifest:{manifest_id:source,manifest_version:"1",sha256:result.readback_sha256},
    request_items, materials:[{material_ref:source, kind:nativeReplayObservationKind, title:"R6 重评前后原键重放的配对原件",
      sha256:contentDigest,content,provenance:{...target,candidate_sha:candidate,source_ref:source,source_sha256:contentDigest}}] });
  if (!projectNativeReplayEvidence(result,task)) throw new Error("NATIVE_REPLAY_RESULT_SCOPE_MISMATCH");
  return task;
}

/**
 * 可信配置 → Python 从两个已结算试验重建配对 → 专用 MCP → 现有 Verify Graph。
 * 比较器只读查询原受理与观察。在子 Run 重启时，使用同一租约和输入，未结算操作按原身份处理。
 */
export async function runNativeReplayResultReview(filename: string, abort: AbortSignal, mode: "run" | "status" = "run") {
  const config = await readPhasePrivateFile(filename,16_384);
  const settings = JSON.parse(config.toString("utf8")) as Settings;
  if (settings?.schema_version !== 1 || Object.keys(settings).length !== 4 ||
      typeof settings.comparison_config_file !== "string" || !isAbsolute(settings.comparison_config_file) ||
      typeof settings.expected_readback_sha256 !== "string" || !hash.test(settings.expected_readback_sha256) || !settings.model)
    throw new Error("NATIVE_REPLAY_REVIEW_CONFIG_INVALID");

  const comparisonFile = settings.comparison_config_file;
  const comparisonBytes = await readPhasePrivateFile(comparisonFile,16_384);
  const comparison = JSON.parse(comparisonBytes.toString("utf8")) as Json;
  const expected = comparison.plan as Json;
  const databaseFile = String(comparison.ledger_dsn_file);
  if (comparison.schema_version !== 1 || !expected || !hash.test(String(expected.bundle_digest)) || !isAbsolute(databaseFile))
    throw new Error("NATIVE_REPLAY_COMPARISON_CONFIG_INVALID");
  const database = await readPhasePrivateFile(databaseFile,16_384), databaseUrl = database.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);

  const reader = join(root,"tools/platform-boundary/saas_r6_plan_comparison.py");
  const files = [[filename,config],[comparisonFile,comparisonBytes],[databaseFile,database]] as const;
  const readOriginal = async (signal: AbortSignal) => {
    const verifyFiles = async () => {
      for (const [path,original] of files)
        if (!(await readPhasePrivateFile(path,16_384)).equals(original)) throw new Error("NATIVE_REPLAY_REVIEW_INSTALLATION_CHANGED");
    };
    await verifyFiles();
    const {stdout} = await execute(join(root,"tools/product-boundary/.venv/bin/python"), [reader,"--config",comparisonFile],
      {cwd:root,encoding:"utf8",maxBuffer:32_768,timeout:12_000,signal,
        env:{PATH:process.env.PATH ?? "/usr/bin:/bin",LANG:"en_US.UTF-8"}});
    await verifyFiles();
    const result = JSON.parse(stdout) as Json;
    if (result.readback_sha256 !== settings.expected_readback_sha256 ||
        result.run_id !== expected.run_id || result.baseline_sha !== expected.baseline_sha || result.candidate_sha !== expected.candidate_sha)
      throw new Error("NATIVE_REPLAY_COMPARISON_CHANGED");
    return result;
  };

  const result = await readOriginal(abort);
  const task = buildTask(result,String(expected.bundle_digest)), inputSha256 = evidenceReviewDigest(task);
  const key = evidenceReviewDigest([profile,task.historical_run_id,result.readback_sha256]);
  const id = `${key.slice(0,8)}-${key.slice(8,12)}-5${key.slice(13,16)}-8${key.slice(17,20)}-${key.slice(20,32)}`;
  const lease = await PhaseResultLease.acquire(databaseUrl,id);
  const signal = AbortSignal.any([abort,lease.signal]);
  let runtime: Runtime | undefined;
  let api: ReturnType<typeof createVerifyServer> | undefined;
  let mcp: ReturnType<typeof createBoundedReadMcpServer> | undefined;
  try {
    const assertCurrent = async () => {
      signal.throwIfAborted();
      await lease.assertHeld();
      if (evidenceReviewDigest(await readOriginal(signal)) !== evidenceReviewDigest(result))
        throw new Error("NATIVE_REPLAY_COMPARISON_CHANGED");
    };
    const snapshot = async (graphStarted: boolean,graphInterrupted: boolean) => {
      const {row,calls,operations,modelDecisions} = await lease.auditSnapshot(task.historical_run_id);
      await assertCurrent();
      if (row.bundle_digest !== inputSha256 || evidenceReviewDigest(row.bundle) !== inputSha256)
        throw new Error("NATIVE_REPLAY_REVIEW_INPUT_CHANGED");
      const material = task.materials[0]!;
      const reads = (row.state.read_receipts as Json[]).filter(receipt => receipt.transport === "MCP_NATIVE_REPLAY_RESULT" &&
        receipt.status === "COMPLETED" && receipt.candidate_epoch === 1 && receipt.start_line === 1 && receipt.end_line === 1 &&
        receipt.material_ref === material.material_ref && receipt.fragment_sha256 === material.sha256);
      const sum = (field: string) => calls.reduce((total,call) => total + (Number(call.usage?.[field]) || 0),0);
      return {status:"NATIVE_REPLAY_RESULT_REVIEW_SNAPSHOT",run_id:id,parent_run_id:task.historical_run_id,candidate_sha:task.candidate_sha,
        readback_sha256:settings.expected_readback_sha256,run_status:row.state.status,stop_reason:row.state.stop_reason,event_seq:row.state.event_seq,
        exact_mcp_read_refs:reads.map(receipt=>receipt.receipt_ref),model_calls:calls.length,known_prompt_tokens:sum("prompt_tokens"),
        known_output_tokens:sum("output_tokens"),model_decisions:modelDecisions,
        evidence_response_proposed:operations.some(op=>op.status==="COMPLETED"&&op.action_kind==="PROPOSE_EVIDENCE_RESPONSE"),
        graph_started:graphStarted,graph_interrupted:graphInterrupted,native_business_executed:false,
        current_candidate_coverage:[],qa_acceptance:"NOT_EVALUATED",final_eligible:false,release_authorized:false};
    };
    if (mode === "status") return await snapshot(false,false);

    await assertCurrent();
    await verifyLocalModelIdentity(settings.model,signal);
    const archive = new RegisteredArchive();
    archive.register(id,task.materials);
    const bearer = randomBytes(32).toString("hex");
    // 授权在读取前重验，即使本地快照曾被缓存。模型只选择已登记的精确材料窗口。
    mcp = createBoundedReadMcpServer({
      async list(runId) { await assertCurrent(); return archive.list(runId); },
      async read(input) { await assertCurrent(); return archive.read(input); },
    },bearer,"native_replay_result");
    const origin = await mcp.listen({host:"127.0.0.1",port:0});
    runtime = new Runtime({databaseUrl,model:settings.model,plannerPrompt:profile,
      nativeReplayEvidenceReview:{runId:id,inputSha256},evidenceReadPort:new McpArchiveReader(origin+"/mcp",bearer,15_000,"native.replay.results.read"),
      async assertEvidenceDispatchAllowed(runId) {
        if (runId !== id) throw new Error("NATIVE_REPLAY_EVIDENCE_SCOPE_DENIED");
        await assertCurrent();
      }});
    const sources = [new URL(import.meta.url),new URL("evidence-mcp.js",import.meta.url),new URL("evidence-worker.js",import.meta.url),
      new URL("phase-result-launch-store.js",import.meta.url),reader,join(root,"tools/platform-boundary/saas_r6_post_reevaluation_originals.py"),
      join(root,"tools/platform-boundary/saas_r6_guarded_replay_readback.py"),
      join(root,"services/verify-agent/src/verify_agent/graph.py"),join(root,"services/verify-agent/src/verify_agent/runtime_port.py")];
    const worker = evidenceReviewDigest(await Promise.all(sources.map(async path => sha(await readFile(path)))));
    const directory = join(root,"artifacts/native-replay-result-reviews",id);
    const credential = await phaseLaunchCredential(directory,id,
      {worker,inputSha256,limits,configuration_sha256:sha(config),runtime_config_digest:runtime.configDigest},true);
    await runtime.store.migrate();
    await runtime.acceptRun(task,credential.identity.token,limits,id);
    if ((await runtime.reconcileProjection(id)).status !== "ACTIVE") return await snapshot(false,false);
    api = createVerifyServer(runtime);
    const address = await api.listen({host:"127.0.0.1",port:0});
    let interrupted = false;
    try { await launchGraph({runtime_origin:address,run_id:id,token_file:credential.tokenFile,
      output_file:join(directory,"graph."+randomUUID()+".private.json"),signal}); }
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
  process.once("SIGINT",stop); process.once("SIGTERM",stop);
  void (async () => {
    const argv = process.argv.slice(2), mode = argv[0] === "status" ? "status" : "run";
    const [flag,file,extra] = mode === "status" ? argv.slice(1) : argv;
    if (flag !== "--config" || !file || extra !== undefined || !isAbsolute(file)) throw new Error("NATIVE_REPLAY_REVIEW_USAGE");
    process.stdout.write(JSON.stringify(await runNativeReplayResultReview(file,controller.signal,mode))+"\n");
  })().catch(error => {
    const message:unknown = error?.message;
    process.stderr.write(JSON.stringify({status:"NATIVE_REPLAY_REVIEW_UNAVAILABLE",
      code:typeof message === "string"&&/^[A-Z_0-9]{3,100}$/.test(message)?message:"NATIVE_REPLAY_REVIEW_FAILED"})+"\n");
    process.exitCode = 2;
  }).finally(()=>{process.off("SIGINT",stop);process.off("SIGTERM",stop);});
}
