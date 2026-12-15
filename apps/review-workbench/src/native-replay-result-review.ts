import {reviewRunId,jobGapRunId} from "./native-replay-run-id.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { evidenceReviewDigest, nativeReplayObservationKind, parseNativeReplayEvidenceReviewInput } from "@egap/contracts";
import { Runtime, type RuntimeConfig } from "@egap/verify-runtime";
import { jobGapAssessment, jobGapProfile, buildJobFollowupTask,jobFollowupAssessment,jobFollowupProfile,projectJobFollowup, nativeReplayPairIdentity, projectNativeReplayEvidence, projectReplayJobGap, replayCaseFollowup, replayCaseMatrixProfile, replayCaseProfile, replayCaseScope, verifyLocalModelIdentity, type Json } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase } from "./config.js";
import { createBoundedReadMcpServer, McpArchiveReader, RegisteredArchive,type BoundedReadRegistry } from "./evidence-mcp.js";
import {McpReadJournal} from "./mcp-read-journal.js";
import { launchGraph } from "./evidence-worker.js";
import { PhaseResultLease, phaseLaunchCredential } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";
import { loadNativeReplayComparison } from "./native-replay-comparison-source.js";
import { buildJobGapTask, loadNativeJobGapSource, type GapSelector } from "./native-replay-job-gap-source.js";
import { loadJobFollowupSource,type JobFollowupSelector } from "./native-job-followup-source.js";
import {loadLookupComponentSource,type LookupSelector} from "./lookup-component-source.js";
import {assessLookup,buildLookupTask,lookupProfile,projectLookup} from "@egap/verify-runtime/review-inputs";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const hash = /^[a-f0-9]{64}$/;
// 一次 READ、一次解读、最多一次修正。重启恢复同一组额度，不重新发放。
const singleReadLimits = { model_calls: 3, reads: 1, no_progress: 2 };
type SharedSettings = { comparison_config_file: string; expected_readback_sha256: string; model: RuntimeConfig["model"] };
type Settings = SharedSettings & ({ schema_version: 1 } | { schema_version: 2 | 3 | 5; runtime_ledger_dsn_file: string } |
  {schema_version:4; runtime_ledger_dsn_file:string; predecessor_review_run_id:string} |
  ({schema_version:6; runtime_ledger_dsn_file:string} & GapSelector) |
  ({schema_version:7; runtime_ledger_dsn_file:string} & JobFollowupSelector) |
  ({schema_version:8|9; runtime_ledger_dsn_file:string} & LookupSelector));

function reviewPolicy(version:Settings["schema_version"], sourceVersion:unknown) {
  switch (version) {
    case 1: return "LOCAL_R6_NATIVE_REPLAY_RESULT_REVIEW_V2";
    case 2: return "GITHUB_R6_NATIVE_REPLAY_RESULT_REVIEW_V1";
    case 3: return sourceVersion === 3 ? replayCaseProfile : "SEALED_R6_REPAIR_RECHECK_REVIEW_V1";
    case 4: return replayCaseFollowup;
    case 5: return replayCaseMatrixProfile;
    case 6: return jobGapProfile;
    case 7: return jobFollowupProfile;
    case 8: case 9: return lookupProfile;
  }
}

export {reviewRunId} from "./native-replay-run-id.js";

/** 组合父计划和两侧原试验的身份。证据请求绑定本地已结算比较及新的只读子 Run。 */
export function buildNativeReplayTask(result: Json, parentBundleDigest: string, profile: string) {
  const sides = result.sides as Json;
  const target = { tenant_id:"egap-local-native-replay", historical_run_id:String(result.run_id),
    ...nativeReplayPairIdentity(sides.baseline as Json, sides.candidate as Json, parentBundleDigest),
    accepted_binding_sha256:result.accepted_plan_binding_sha256, evidence_sha256:result.readback_sha256 };
  const candidate = String(result.candidate_sha), content = JSON.stringify(result), contentDigest = sha(content);
  const source = "r6-native-replay:" + String(result.readback_sha256);
  const casewise = result.scope === replayCaseScope;
  const request_items = [{ item_id:"r6-native-timing-comparison", required:true, kind:nativeReplayObservationKind, target,
    acceptance_criteria:casewise ? ["逐案引用两版重评前后实际返回的 Job 归属。", "保留对照缺项，指出已成立的行为反例及其适用范围。"] : ["按两版和两种用量工况报告 J2 前后原 Job 是否仍被复用。",
      "保留实际对照与候选预测的分歧，并指出结论适用的业务范围。"] }];
  const identity = evidenceReviewDigest({target,candidate,content_sha256:contentDigest,request_items});
  const task = parseNativeReplayEvidenceReviewInput({ schema_version:2, task_mode:"EVIDENCE_REVIEW", scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",
    tenant_id:target.tenant_id, candidate_sha:candidate, historical_run_id:target.historical_run_id,
    request_id:"native-replay-review:" + identity, request_spec_revision:1, request_spec_sha256:identity,
    case_id:target.experiment_id, case_scope_revision:1, task_id:"native-replay-observation:" + target.subject_sha256,
    obligation_id:"R6:ORIGINAL_REQUEST_AFTER_REEVALUATION", source_bundle_id:target.historical_run_id, source_bundle_sha256:parentBundleDigest,
    goal:casewise ? "核对封存修复候选的重放结果，分别记录每张工单的 Job、独立对照和未决义务。" : "复核已结算的原生重放对照，准确记录时序、版本和预测的关系。",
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
  const github = settings?.schema_version === 2;
  const followup = settings?.schema_version === 4;
  const matrix = settings?.schema_version === 5;
  const gap = settings?.schema_version === 6;
  const serviceReview=settings?.schema_version===7;
  const recoverReads=settings?.schema_version===9;
  const lookup=settings?.schema_version===8 || recoverReads;
  const recheck = settings?.schema_version === 3 || followup || matrix || gap || serviceReview || lookup;
  const limits=serviceReview ? {model_calls:4,reads:2,no_progress:2} : singleReadLimits;
  const transport=lookup ? "MCP_COMPONENT_RESULT" : serviceReview ? "MCP_JOB_FOLLOWUP" : gap ? "MCP_NATIVE_JOB_GAP" : "MCP_NATIVE_REPLAY_RESULT";
  if ((!github && !recheck && settings?.schema_version !== 1) || Object.keys(settings).length !== (gap || serviceReview || lookup ? 8 : followup ? 6 : github || recheck ? 5 : 4) ||
      typeof settings.comparison_config_file !== "string" || !isAbsolute(settings.comparison_config_file) ||
      typeof settings.expected_readback_sha256 !== "string" || !hash.test(settings.expected_readback_sha256) || !settings.model)
    throw new Error("NATIVE_REPLAY_REVIEW_CONFIG_INVALID");

  const comparison = lookup ? await loadLookupComponentSource(settings.comparison_config_file,settings.expected_readback_sha256,settings) :
    serviceReview ? await loadJobFollowupSource(settings.comparison_config_file,settings.expected_readback_sha256,settings) :
    gap ? await loadNativeJobGapSource(settings.comparison_config_file,settings.expected_readback_sha256,settings) :
    await loadNativeReplayComparison(settings.comparison_config_file, settings.expected_readback_sha256);
  const databaseFile = settings.schema_version === 1 ? comparison.settings.ledger_dsn_file : settings.runtime_ledger_dsn_file;
  if (comparison.github !== github || comparison.recheck !== recheck || typeof databaseFile !== "string" || !isAbsolute(databaseFile))
    throw new Error("NATIVE_REPLAY_REVIEW_CONFIG_INVALID");
  if (followup && comparison.settings.schema_version !== 3) throw new Error("REPLAY_CASE_PREDECESSOR_SCOPE_CHANGED");
  if (matrix && comparison.settings.schema_version !== 3) throw new Error("REPLAY_CASE_MATRIX_REQUIRES_CASE_SOURCE");
  const profile = reviewPolicy(settings.schema_version,comparison.settings.schema_version);
  const database = await readPhasePrivateFile(databaseFile,16_384), databaseUrl = database.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);

  const files = [[filename,config],[databaseFile,database]] as const;
  const readOriginal = async (signal: AbortSignal) => {
    const verifyFiles = async () => {
      for (const [path,original] of files)
        if (!(await readPhasePrivateFile(path,16_384)).equals(original)) throw new Error("NATIVE_REPLAY_REVIEW_INSTALLATION_CHANGED");
    };
    await verifyFiles();
    const result = await comparison.read(signal);
    await verifyFiles();
    return result;
  };

  const result = await readOriginal(abort);
  const task = lookup ? buildLookupTask(result) : serviceReview ? buildJobFollowupTask(result) : gap ? buildJobGapTask(result) : buildNativeReplayTask(result,String(comparison.plan.bundle_digest),profile);
  const inputSha256 = evidenceReviewDigest(task);
  // 调查身份由父原件、工况、版本侧确定。替换报告摘要、配置文件或模型均不能再领一次这项调查的预算。
  const id = lookup ? reviewRunId(lookupProfile,task.historical_run_id,String(result.trial_id)) :
    serviceReview ? reviewRunId(jobFollowupProfile,task.historical_run_id,String(result.probe_id)) :
    gap ? jobGapRunId(task.historical_run_id,settings.expected_readback_sha256,settings.side,settings.case_label) :
    reviewRunId(profile,task.historical_run_id,settings.expected_readback_sha256);
  const lease = await PhaseResultLease.acquire(databaseUrl,id);
  const signal = AbortSignal.any([abort,lease.signal]);
  let runtime: Runtime | undefined;
  let api: ReturnType<typeof createVerifyServer> | undefined;
  let mcp: ReturnType<typeof createBoundedReadMcpServer> | undefined;
  let journal:McpReadJournal|undefined;
  try {
    // 只有同一份原件、已关闭的 V1 和已用完的修正机会能产生唯一 V2。刷新配置或重启不会再领额度。
    if (followup) {
      const priorId = reviewRunId(replayCaseProfile,task.historical_run_id,settings.expected_readback_sha256);
      if (priorId !== settings.predecessor_review_run_id) throw new Error("REPLAY_CASE_PREDECESSOR_SCOPE_CHANGED");
      const prior = await lease.settledParent(priorId);
      const oldTask = buildNativeReplayTask(result,String(comparison.plan.bundle_digest),replayCaseProfile), previous = prior.state;
      const original = oldTask.materials[0]!;
      const priorReads = previous.read_receipts;
      if (evidenceReviewDigest(oldTask) !== prior.bundle_digest || evidenceReviewDigest(prior.bundle) !== prior.bundle_digest ||
          previous.run_id !== priorId || previous.stop_reason !== "NO_PROGRESS_LIMIT" || previous.model_calls_used !== limits.model_calls ||
          !Array.isArray(priorReads) || priorReads.length !== 1 || priorReads[0]?.transport !== "MCP_NATIVE_REPLAY_RESULT" ||
          priorReads[0].status !== "COMPLETED" || priorReads[0].source_sha256 !== original.sha256 ||
          priorReads[0].fragment_sha256 !== original.sha256 || priorReads[0].content !== original.content ||
          previous.reads_used !== limits.reads || (previous.latest_feedback as Json | null)?.error_code !== "NATIVE_REPLAY_ASSESSMENT_MISMATCH")
        throw new Error("REPLAY_CASE_PREDECESSOR_NOT_REPAIRABLE");
    }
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
      const reads = (row.state.read_receipts as Json[]).filter(receipt => receipt.transport === transport &&
        receipt.status === "COMPLETED" && receipt.candidate_epoch === 1 && receipt.start_line === 1 && receipt.end_line === 1 &&
        task.materials.some(material=>receipt.material_ref === material.material_ref && receipt.fragment_sha256 === material.sha256 &&
          receipt.source_sha256 === material.sha256 && receipt.content === material.content));
      const response = operations.find(op=>op.status==="COMPLETED" && op.action_kind==="PROPOSE_EVIDENCE_RESPONSE");
      const lookupFacts=lookup?projectLookup(result,task):undefined;
      if (lookupFacts && response && (reads.length!==1 || evidenceReviewDigest(assessLookup(lookupFacts))!==evidenceReviewDigest(response.lookup_assessment)))
        throw new Error("LOOKUP_COMPONENT_RESPONSE_CHANGED");
      const gapFacts = gap && task.scope==="LOCAL_NATIVE_REPLAY_OBSERVATION" ? projectReplayJobGap(result,task) : undefined;
      const serviceFacts=serviceReview && task.scope==="LOCAL_NATIVE_REPLAY_OBSERVATION" ? projectJobFollowup(result,task) : undefined;
      if (serviceFacts && response) {
        const expected=jobFollowupAssessment(serviceFacts), assessment=response.job_followup_assessment;
        if (new Set(reads.map(r=>r.material_ref)).size!==2 || !assessment || Object.keys(assessment).length!==4 ||
            !Object.entries(expected.fields).every(([k,v])=>assessment[k]===v) || !expected.allowed_next.some(step=>step===assessment.next_step))
          throw new Error("JOB_FOLLOWUP_RESPONSE_CHANGED");
      }
      if (gap && (!gapFacts || response && (reads.length !== 1 || evidenceReviewDigest(response.job_gap_assessment) !== evidenceReviewDigest(jobGapAssessment(gapFacts)))))
        throw new Error("NATIVE_JOB_GAP_RESPONSE_CHANGED");
      const sum = (field: string) => calls.reduce((total,call) => total + (Number(call.usage?.[field]) || 0),0);
      return {status:"NATIVE_REPLAY_RESULT_REVIEW_SNAPSHOT",run_id:id,parent_run_id:task.historical_run_id,candidate_sha:task.candidate_sha,
        readback_sha256:settings.expected_readback_sha256,run_status:row.state.status,stop_reason:row.state.stop_reason,event_seq:row.state.event_seq,
        ...(followup ? {predecessor_review_run_id:settings.predecessor_review_run_id,predecessor_model_calls:limits.model_calls} : {}),
        ...(lookup ? {trial_id:result.trial_id,original_result_sha256:result.original_result_sha256,lookup_readback_sha256:result.readback_sha256,
          verified_model_assessment:response?.lookup_assessment??null} : serviceReview ? {service_observations:serviceFacts,probe_id:result.probe_id,probe_readback_sha256:result.readback_sha256,
          verified_model_assessment:response?.job_followup_assessment??null} :
          gap ? {diagnostic_original:gapFacts,witness_sha256:result.witness_sha256,verified_model_assessment:response?.job_gap_assessment ?? null} :
          result.scope === replayCaseScope ? {repair_subject_sha256:result.repair_subject_sha256,case_verdicts:result.case_verdicts} :
          recheck ? {repair_recheck:result.repair_recheck} : {}),
        exact_mcp_read_refs:reads.map(receipt=>receipt.receipt_ref),
        ...(recoverReads?{recovered_mcp_read_refs:reads.filter(r=>r.reconciliation).map(r=>r.receipt_ref)}:{}),
        model_calls:calls.length,known_prompt_tokens:sum("prompt_tokens"),
        known_output_tokens:sum("output_tokens"),model_decisions:modelDecisions,
        evidence_response_proposed:!!response,
        graph_started:graphStarted,graph_interrupted:graphInterrupted,native_business_executed:false,
        current_candidate_coverage:[],qa_acceptance:"NOT_EVALUATED",final_eligible:false,release_authorized:false};
    };
    if (mode === "status") return await snapshot(false,false);
    if (await lease.exists()) {
      // 已结算结果可由升级后的只读程序复核。活跃 Run 仍走同一 Worker 与预算的原凭据校验。
      const settled = await snapshot(false,false);
      if (settled.run_status === "STOPPED" || settled.run_status === "PLANNED" && settled.stop_reason === "EVIDENCE_RESPONSE_PROPOSED" &&
          settled.evidence_response_proposed && settled.exact_mcp_read_refs.length === task.materials.length) return settled;
    }

    await assertCurrent();
    await verifyLocalModelIdentity(settings.model,signal);
    const archive = new RegisteredArchive();
    archive.register(id,task.materials);
    const bearer = randomBytes(32).toString("hex");
    // 授权在读取前重验，即使本地快照曾被缓存。模型只选择已登记的精确材料窗口。
    const source:BoundedReadRegistry={
      async list(runId) { await assertCurrent(); return archive.list(runId); },
      // v9 的持久回执在来源读取前、封存前各自检查授权；旧协议在读取前检查。
      async read(input) { if(!recoverReads)await assertCurrent(); return archive.read(input); },
    };
    if(recoverReads) {
      // 每个真实试验的 Run 对应一份跨 Worker 重启的 SQLite 回执。启动配置沿用原试验身份和读取额度。
      const journalDir=join(root,"artifacts/native-replay-read-receipts");
      await mkdir(journalDir,{mode:0o700,recursive:true});
      journal=new McpReadJournal(journalDir,id,inputSha256,task.materials,limits.reads,assertCurrent);
    }
    mcp = createBoundedReadMcpServer(journal?journal.wrap(source):source,bearer,
      lookup ? "component_result" : serviceReview ? "job_followup" : gap ? "native_job_gap" : "native_replay_result");
    const origin = await mcp.listen({host:"127.0.0.1",port:0});
    runtime = new Runtime({databaseUrl,model:settings.model,plannerPrompt:profile,
      ...(lookup ? {componentEvidenceReview:{runId:id,inputSha256}} : {nativeReplayEvidenceReview:{runId:id,inputSha256}}),
      ...(recoverReads ? {componentReadReceiptRecovery:"MCP_READ_RECEIPT_V1" as const} : {}),
      evidenceReadPort:new McpArchiveReader(origin+"/mcp",bearer,comparison.timeoutMs+3_000,lookup ? "component.results.read" : serviceReview ? "native.job.followup.read" : gap ? "native.replay.job_gap.read" : "native.replay.results.read"),
      async assertEvidenceDispatchAllowed(runId) {
        if (runId !== id) throw new Error("NATIVE_REPLAY_EVIDENCE_SCOPE_DENIED");
        await assertCurrent();
      }});
    const sources = [new URL(import.meta.url),new URL("evidence-mcp.js",import.meta.url),new URL("evidence-worker.js",import.meta.url),
      new URL("phase-result-launch-store.js",import.meta.url),new URL("native-replay-comparison-source.js",import.meta.url),new URL("native-replay-run-id.js",import.meta.url),
      ...(gap ? [new URL("native-replay-job-gap-source.js",import.meta.url)] : []),
      ...(serviceReview ? [new URL("native-job-followup-source.js",import.meta.url)] : []),
      ...(lookup ? [new URL("lookup-component-source.js",import.meta.url),join(root,"packages/verify-runtime/dist/business-packs/saas-lookup-component.js")] : []),
      ...(recoverReads ? [new URL("mcp-read-journal.js",import.meta.url)] : []),
      ...comparison.dependencies,join(root,"tools/platform-boundary/saas_r6_post_reevaluation_originals.py"),
      join(root,"tools/platform-boundary/saas_r6_guarded_replay_readback.py"),
      join(root,"services/verify-agent/src/verify_agent/graph.py"),join(root,"services/verify-agent/src/verify_agent/runtime_port.py")];
    const worker = evidenceReviewDigest(await Promise.all(sources.map(async path => sha(await readFile(path)))));
    const directory = join(root,"artifacts/native-replay-result-reviews",id);
    const credential = await phaseLaunchCredential(directory,id,
      {worker,inputSha256,limits,configuration_sha256:sha(config),runtime_config_digest:runtime.configDigest},true);
    await runtime.store.migrate();
    await runtime.acceptRun(task,credential.identity.token,limits,id);
    let projection=await runtime.reconcileProjection(id);
    if(recoverReads && projection.status==="BLOCKED") {
      await runtime.recoverUnknownComponentRead(id);
      projection=await runtime.reconcileProjection(id);
    }
    if (projection.status !== "ACTIVE") return await snapshot(false,false);
    api = createVerifyServer(runtime);
    const address = await api.listen({host:"127.0.0.1",port:0});
    let interrupted = false;
    const runGraph=async()=>{
      try { await launchGraph({runtime_origin:address,run_id:id,token_file:credential.tokenFile,
        output_file:join(directory,"graph."+randomUUID()+".private.json"),signal}); }
      catch { interrupted=true; }
    };
    await runGraph();
    projection=await runtime.reconcileProjection(id);
    // 来源已确认、HTTP 丢包时可在当前 Worker 内继续。额外这一轮沿用原预算；
    // 新查询未确认或中断信号已到时，留给重启后的有界对账。
    if(recoverReads && !signal.aborted && projection.status==="BLOCKED" &&
        await runtime.recoverUnknownComponentRead(id)==="CONFIRMED") {
      await runGraph();
      await runtime.reconcileProjection(id);
    }
    return await snapshot(true,interrupted);
  } finally {
    try { await api?.close(); } finally { try { await mcp?.close(); } finally {
      try { journal?.close(); } finally { try { await runtime?.close(); } finally { await lease.close(); } }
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
