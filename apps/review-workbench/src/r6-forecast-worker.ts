import {randomBytes,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {isAbsolute,join} from "node:path";
import {pathToFileURL} from "node:url";
import type {ForecastFollowup,HttpReplayChoice} from "@egap/contracts";
import {Runtime,type RuntimeConfig} from "@egap/verify-runtime";
import {assessForecastFollowup,baselineHistoryProfile,buildBaselineHistoryTask,buildForecastTask,digest,forecastCatalogProfile,forecastProfile,
  assessHttpChoice,buildHttpReplayTask,buildKeyProbeTask,httpReplayProfile,keyProbeProfile,observedHttpReplay,observedBaselineHistory,observedKeyProbe,verifyLocalModelIdentity,type Json,type RunState} from "@egap/verify-runtime/review-inputs";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {assertLocalDatabase} from "./config.js";
import {createBoundedReadMcpServer,McpArchiveReader,RegisteredArchive} from "./evidence-mcp.js";
import {launchGraph} from "./evidence-worker.js";
import {McpReadJournal} from "./mcp-read-journal.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {PhaseResultLease,phaseLaunchCredential,phasePrivateDirectory} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import {reviewR6Forecast} from "./r6-forecast-review.js";
import {readR6BaselineHistory} from "./r6-baseline-history.js";
import {readKeyProbeSource} from "./r6-key-probe-source.js";
import {readHttpReplaySource} from "./r6-http-replay-source.js";

function check(v:unknown,code:string):asserts v {if(!v)throw new Error(code);}

/**
 * 规划与观察各自完成后，工作台将核实的对照经 MCP 交还同一个 Python Graph。
 * 子任务在原规划库领取唯一身份与有限预算。状态读取只核对账本，不启动模型。
 */
export async function runForecastFollowup(filename:string,mode:"run"|"status"|"collect",abort:AbortSignal) {
  const config=await readPhasePrivateFile(filename,16_384),v=JSON.parse(config.toString("utf8")) as {
    schema_version:number;forecast_config_file:string;expected_review_sha256:string;model:RuntimeConfig["model"];
    baseline_history_config_file?:string;expected_history_sha256?:string;probe_source_file?:string;expected_probe_result_sha256?:string;
    http_source_file?:string;expected_http_result_sha256?:string};
  const history=v?.schema_version===3,keyProbe=v?.schema_version===4,http=v?.schema_version===5,readOnly=history||keyProbe;
  check(v&&Object.keys(v).length===(readOnly||http?6:4)&&[1,2,3,4,5].includes(v.schema_version)&&isAbsolute(v.forecast_config_file)&&
    (!http||typeof v.http_source_file==="string"&&isAbsolute(v.http_source_file)&&/^[0-9a-f]{64}$/.test(v.expected_http_result_sha256??""))&&
    (!keyProbe||typeof v.probe_source_file==="string"&&isAbsolute(v.probe_source_file)&&/^[a-f0-9]{64}$/.test(v.expected_probe_result_sha256??""))&&
    (!history||typeof v.baseline_history_config_file==="string"&&isAbsolute(v.baseline_history_config_file)&&/^[a-f0-9]{64}$/.test(v.expected_history_sha256??""))&&
    /^[a-f0-9]{64}$/.test(v.expected_review_sha256)&&v.model,"FORECAST_WORKER_CONFIG_INVALID");
  check(mode!=="collect"||http,"HTTP_REPLAY_COLLECTION_REQUIRES_HTTP_SOURCE");
  const limits=readOnly?{model_calls:0,reads:1,no_progress:1}:{model_calls:http?2:3,reads:1,no_progress:2};
  const installed=await readPhasePrivateFile(v.forecast_config_file,16_384),ledgerFile=JSON.parse(installed.toString("utf8")).ledger_dsn_file;
  check(typeof ledgerFile==="string"&&isAbsolute(ledgerFile),"FORECAST_WORKER_LEDGER_REQUIRED");
  const credential=await readPhasePrivateFile(ledgerFile,16_384),databaseUrl=credential.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  async function current():Promise<Json>{
    for(const [path,original] of [[filename,config],[v.forecast_config_file,installed],[ledgerFile,credential]] as const)
      check(original.equals(await readPhasePrivateFile(path,16_384)),"FORECAST_WORKER_INSTALLATION_CHANGED");
    const raw=await reviewR6Forecast(v.forecast_config_file);
    check(raw.review_sha256===v.expected_review_sha256,"FORECAST_WORKER_SOURCE_CHANGED");
    if(http){
      const extra=await readHttpReplaySource(v.http_source_file!);
      check(raw.comparison_scope==="SAME_CANDIDATE_ONLY"&&extra.plan_run_id===raw.plan_run_id&&extra.plan_binding_sha256===raw.plan_binding_sha256&&
        extra.baseline_sha===raw.plan_baseline_sha&&extra.candidate_sha===raw.candidate_sha&&extra.result_sha256===v.expected_http_result_sha256,"HTTP_REPLAY_WORKER_SCOPE_CHANGED");
      return extra;
    }
    if(keyProbe){
      const extra=await readKeyProbeSource(v.probe_source_file!);
      check(raw.comparison_scope==="SAME_CANDIDATE_ONLY"&&extra.prior_plan_run===raw.plan_run_id&&
        extra.accepted_binding_sha256===raw.plan_binding_sha256&&extra.baseline.commit===raw.plan_baseline_sha&&
        extra.candidate.commit===raw.candidate_sha&&extra.result_sha256===v.expected_probe_result_sha256,"FORECAST_WORKER_PROBE_CHANGED");
      return extra;
    }
    if(history){
      const extra=await readR6BaselineHistory(v.baseline_history_config_file!);
      check(extra.forecast_review_sha256===raw.review_sha256&&extra.history_sha256===v.expected_history_sha256,"FORECAST_WORKER_HISTORY_CHANGED");
      return extra;
    }
    return raw;
  }
  const profile=http?httpReplayProfile:keyProbe?keyProbeProfile:history?baselineHistoryProfile:v.schema_version===2?forecastCatalogProfile:forecastProfile;
  const raw=await current(),task=http?buildHttpReplayTask(raw):keyProbe?buildKeyProbeTask(raw):history?buildBaselineHistoryTask(raw):buildForecastTask(raw,profile),inputSha256=digest(task);
  const transport=http?"MCP_HTTP_REPLAY":keyProbe?"MCP_KEY_PROBE":history?"MCP_BASELINE_HISTORY":"MCP_PLAN_FORECAST";
  // 提示协议升级不能给相同来源和父调查补发模型预算，旧账本只接受原任务摘要。
  const id=reviewRunId(profile,task.historical_run_id,task.source_bundle_sha256);
  const lease=await PhaseResultLease.acquire(databaseUrl,id),signal=AbortSignal.any([abort,lease.signal]);
  const authorize=async()=>{signal.throwIfAborted();await lease.assertHeld();await current();signal.throwIfAborted();};
  let journal:McpReadJournal|undefined,mcp:ReturnType<typeof createBoundedReadMcpServer>|undefined;
  let runtime:Runtime|undefined,api:ReturnType<typeof createVerifyServer>|undefined;
  async function snapshot(graphStarted:boolean,interrupted:boolean){
    const {row,calls,operations,modelDecisions,forecastOrigins}=await lease.auditSnapshot(task.historical_run_id,!readOnly&&!http);
    await authorize();
    check(row.bundle_digest===inputSha256&&digest(row.bundle)===inputSha256,"FORECAST_WORKER_RUN_CHANGED");
    const state=row.state as unknown as RunState,material=task.materials[0]!;
    const reads=state.read_receipts.filter(r=>r.transport===transport&&r.status==="COMPLETED"&&r.material_ref===material.material_ref&&
      r.source_sha256===material.sha256&&r.fragment_sha256===material.sha256&&r.content===material.content&&r.candidate_epoch===1&&
      r.start_line===1&&r.end_line===1&&r.proves_scoped_execution_observations===(http||keyProbe));
    const approved=operations.filter(o=>o.status==="COMPLETED"&&o.action_kind==="PROPOSE_FOLLOWUP");
    check(approved.length<=1&&reads.length===state.read_receipts.length&&reads.length<=1,"FORECAST_WORKER_RECEIPTS_CHANGED");
    const origin=http?"MATCHED_HTTP_ORIGINAL":keyProbe?"MATCHED_KEY_PROBE_INTAKE":"BASELINE_HISTORY_INTAKE";
    const received=http||readOnly?operations.filter(o=>o.action_kind==="READ"&&o.origin===origin&&o.status==="COMPLETED").map(o=>o.id):
      forecastOrigins?.turns.filter(t=>t.action_kind==="READ"&&t.operation_status==="COMPLETED").map(t=>t.operation_id);
    check(received&&received.length===reads.length&&reads.every(r=>received.includes(String(r.receipt_ref).slice(5))),
      "FORECAST_WORKER_MODEL_READ_CHANGED");
    const observation=task.scope==="LOCAL_COMPONENT_OBSERVATION"?observedKeyProbe(task,state):history?observedBaselineHistory(task,state):undefined;
    if(readOnly)check(!calls.length&&!state.model_calls_used&&state.limits.model_calls===0&&operations.length<=1&&
      (!observation||reads[0]!.receipt_ref===observation.receipt_ref)&&
      (state.stop_reason!==(keyProbe?"MATCHED_KEY_PROBE_OBSERVED":"HISTORICAL_BASELINE_OBSERVED")||observation&&digest(state.latest_feedback?.observation)===digest(observation)),
      "FORECAST_WORKER_INTAKE_RECEIPT_CHANGED");
    const httpFacts=http&&task.scope==="LOCAL_COMPONENT_OBSERVATION"?observedHttpReplay(task,state):undefined;
    const httpOps=operations.filter(o=>o.action_kind==="PROPOSE_EVIDENCE_RESPONSE"&&o.status==="COMPLETED");
    if(http){
      check(httpOps.length<=1&&Boolean(httpOps.length)===(state.stop_reason==="EVIDENCE_RESPONSE_PROPOSED")&&
        reads.length===Number(Boolean(httpFacts)),"HTTP_REPLAY_WORKER_RESPONSE_CHANGED");
      for(const o of httpOps){
        const result=httpFacts&&assessHttpChoice(httpFacts,o.http_choice as unknown as HttpReplayChoice);
        check(result?.proposal&&o.http_followup&&digest(result.proposal)===digest(o.http_followup)&&
          calls.filter(c=>c.applied&&c.status==="COMPLETED"&&c.proposal_id===o.proposal_id).length===1,"HTTP_REPLAY_WORKER_RESPONSE_CHANGED");
      }
    }
    const op=approved[0];
    if(op){
      check(!readOnly&&task.scope==="LOCAL_PLAN_FORECAST_REVIEW","FORECAST_WORKER_UNEXPECTED_PROPOSAL");
      const checked=assessForecastFollowup(task,state,op.forecast_payload as unknown as ForecastFollowup);
      check(reads.length===1&&checked.proposal&&op.followup&&digest(checked.proposal)===digest(op.followup)&&
        state.status==="PLANNED"&&state.stop_reason==="INVESTIGATION_FOLLOWUP_PROPOSED"&&
        calls.filter(c=>c.applied&&c.status==="COMPLETED"&&c.proposal_id===op.proposal_id).length===1,"FORECAST_WORKER_FOLLOWUP_CHANGED");
    } else check(state.stop_reason!=="INVESTIGATION_FOLLOWUP_PROPOSED","FORECAST_WORKER_FOLLOWUP_CHANGED");
    const sum=(k:string)=>calls.reduce((n,c)=>n+(Number(c.usage?.[k])||0),0);
    return {status:"PLAN_FORECAST_FOLLOWUP_SNAPSHOT",run_id:id,plan_run_id:task.historical_run_id,candidate_sha:task.candidate_sha,
      source_mode:http?"MATCHED_HTTP_REPLAY":keyProbe?"MATCHED_PRODUCT_METHOD_EXPERIMENT":history?"SEPARATE_NATIVE_RUNS":raw.source_mode,review_sha256:v.expected_review_sha256,source_readback_sha256:task.source_bundle_sha256,
      ...(history?{baseline_history:observation??null}:{}),...(keyProbe?{key_probe_observation:observation??null}:{}),
      ...(http?{http_observation:httpFacts??null,http_followup:httpOps[0]?.http_followup??null}:{}),
      run_status:state.status,stop_reason:state.stop_reason,event_seq:state.event_seq,model_calls:state.model_calls_used,reads_used:state.reads_used,
      exact_read_refs:reads.map(r=>r.receipt_ref),known_prompt_tokens:sum("prompt_tokens"),known_output_tokens:sum("output_tokens"),
      model_decisions:modelDecisions,model_origin:forecastOrigins,followup:op?.followup??null,graph_started:graphStarted,graph_interrupted:interrupted,
      business_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  }
  try {
    if(mode==="status")return await snapshot(false,false);
    if(await lease.exists()) {
      const previous=await snapshot(false,false);
      if(["STOPPED","PLANNED","CANCELLED"].includes(previous.run_status))return previous;
    }
    if(!readOnly&&mode==="run")await verifyLocalModelIdentity(v.model,signal);
    const directory=join(PHASE_WORKER_ROOT,"artifacts/forecast-followups",id);
    await phasePrivateDirectory(directory);
    journal=new McpReadJournal(directory,id,inputSha256,task.materials,limits.reads,authorize);
    const archive=new RegisteredArchive(),bearer=randomBytes(32).toString("hex");
    archive.register(id,task.materials);
    mcp=createBoundedReadMcpServer(journal.wrap({async list(run){await authorize();return archive.list(run);},read:query=>archive.read(query)}),bearer,http?"http_replay":keyProbe?"key_probe":history?"baseline_history":"forecast");
    const origin=await mcp.listen({host:"127.0.0.1",port:0});
    const binding={runId:id,inputSha256};
    runtime=new Runtime({databaseUrl,model:v.model,plannerPrompt:profile,...(keyProbe||http?
      {componentEvidenceReview:binding,componentReadReceiptRecovery:"MCP_READ_RECEIPT_V1" as const}:{forecastEvidenceReview:binding}),
      assertEvidenceDispatchAllowed:async run=>{check(run===id,"FORECAST_WORKER_RUN_CHANGED");await authorize();},
      evidenceReadPort:new McpArchiveReader(origin+"/mcp",bearer,20_000,http?"component.read_http_replay":keyProbe?"component.read_key_probe":history?"forecast.read_baseline_history":"forecast.read_comparison")});
    const sources=[new URL(import.meta.url),new URL("r6-forecast-review.js",import.meta.url),new URL("evidence-mcp.js",import.meta.url),
      new URL("mcp-read-journal.js",import.meta.url),new URL("native-replay-result-review.js",import.meta.url),new URL("forecast-origin-audit.js",import.meta.url),
      new URL("evidence-worker.js",import.meta.url),new URL("phase-result-launch-store.js",import.meta.url),
      join(PHASE_WORKER_ROOT,"services/verify-agent/src/verify_agent/graph.py"),join(PHASE_WORKER_ROOT,"services/verify-agent/src/verify_agent/runtime_port.py")];
    if(history)sources.push(new URL("r6-baseline-history.js",import.meta.url));
    if(keyProbe)sources.push(new URL("r6-key-probe-source.js",import.meta.url),new URL("r6-history-handoff.js",import.meta.url));
    if(http)sources.push(new URL("r6-http-replay-source.js",import.meta.url),new URL("r6-key-probe-handoff.js",import.meta.url));
    const code=digest(await Promise.all(sources.map(async f=>digest((await readFile(f)).toString("utf8")))));
    const launch=await phaseLaunchCredential(directory,id,{worker:code,config_sha256:digest(v),inputSha256,limits,runtime_digest:runtime.configDigest},true);
    await runtime.store.migrate();await runtime.acceptRun(task,launch.identity.token,limits,id);
    let projection=await runtime.reconcileProjection(id);
    if(projection.status==="BLOCKED"&&await runtime.recoverUnknownEvidenceRead(id)==="CONFIRMED")projection=await runtime.reconcileProjection(id);
    // collect 只推进本 Run 的唯一原件读取。已有回执或排队动作时只对账，不进入模型决策。
    if(projection.status!=="ACTIVE"||mode==="collect"&&Number(projection.reads_used)>0)return await snapshot(false,false);
    api=createVerifyServer(runtime);const address=await api.listen({host:"127.0.0.1",port:0});
    let interrupted=false;
    const invoke=async()=>{
      try {await launchGraph({runtime_origin:address,run_id:id,token_file:launch.tokenFile,output_file:join(directory,"graph."+randomUUID()+".private.json"),signal,singleStep:mode==="collect"});}
      catch {interrupted=true;}
    };
    await invoke();projection=await runtime.reconcileProjection(id);
    if(projection.status==="BLOCKED"&&!signal.aborted&&await runtime.recoverUnknownEvidenceRead(id)==="CONFIRMED"){
      if(mode!=="collect")await invoke();await runtime.reconcileProjection(id);
    }
    return await snapshot(true,interrupted);
  } finally {
    try {await api?.close();} finally {try {await mcp?.close();} finally {
      try {journal?.close();} finally {try {await runtime?.close();} finally {await lease.close();}}
    }}
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const controller=new AbortController(),stop=()=>controller.abort();process.once("SIGTERM",stop);process.once("SIGINT",stop);
  void (async()=>{
    const [mode,file]=process.argv.slice(2);check((mode==="run"||mode==="status"||mode==="collect")&&file&&isAbsolute(file)&&process.argv.length===4,"FORECAST_WORKER_ARGUMENTS_INVALID");
    process.stdout.write(JSON.stringify(await runForecastFollowup(file,mode,controller.signal))+"\n");
  })().catch(error=>{
    const code=error instanceof Error&&/^[A-Z][A-Z0-9_]{2,100}$/.test(error.message)?error.message:"FORECAST_WORKER_UNAVAILABLE";
    process.stderr.write(code+"\n");process.exitCode=2;
  }).finally(()=>{process.off("SIGTERM",stop);process.off("SIGINT",stop);});
}
