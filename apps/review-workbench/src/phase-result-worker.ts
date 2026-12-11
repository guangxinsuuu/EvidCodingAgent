import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {ProjectReviewAdmission,Runtime,type RegisteredReviewProject,type RuntimeConfig,type Limits} from "@egap/verify-runtime";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {assessPhaseFinding,digest,isSaasAdmissionFollowupProfile,isSaasAdmissionProfile,isSaasPhaseResultReviewProfile,mlInvalidImageResultProfile,
  mlQueueCapacityResultProfile,mlQueueCapacityFindingPolicyDigest,mlSettlementFindingReviewProfile,phaseFindingPolicyDigest,
  phaseResultReadStatus,saasAdmissionRecoveryProfile,saasAdmissionReviewProfile,saasWordingReviewProfile,
  saasReevaluationAdmissionPolicyDigest,validateBundle,validateSaasAdmissionFollowupPredecessor,verifyLocalModelIdentity,type Json,
  type PhaseResultReviewProfile,type PlanningConfirmation,type SourceReader,type PhaseResultSourcePort,type PhaseResultReviewBundle,type RunState} from "@egap/verify-runtime/review-inputs";
import {PhaseResultLease,phaseLaunchCredential,publishPrivateOnce} from "./phase-result-launch-store.js";
import {auditNativePhaseOutcome,auditWordingReview} from "./phase-outcome-audit.js";
import {assemblePhaseResultTask,continueLocalPlanning,phaseResultRunId} from "./phase-result-task.js";
import {LocalPhaseResultPort,RegisteredPhaseResults,createPhaseResultMcpServer,McpPhaseResultReader,isMlPhaseResultProtocol,type PhaseResultBootstrapPort,
  type NativePhaseResultProtocol} from "./phase-result-mcp.js";
import {McpPhaseResultSource} from "./phase-result-source.js";
import {launchGraph,type GraphRunner} from "./evidence-worker.js";

export const PHASE_WORKER_ROOT=fileURLToPath(new URL("../../../",import.meta.url));
export interface PhaseResultWorkerInput {
  databaseUrl:string;phaseConfigFile:string;parentRunId:string;permitId:string;baselineSha:string;candidateSha:string;
  installationDigest:string;assertInstallation:()=>Promise<void>;
  permitReaderDsnFile?:string;
  recoveryCallId?:string;
  nativeResultProtocol?:NativePhaseResultProtocol;registeredProject?:RegisteredReviewProject;
  reviewProfile?:PhaseResultReviewProfile;
  intakePolicy?:RuntimeConfig["phaseResultIntake"];
  closurePolicy?:RuntimeConfig["phaseResultClosure"];
  sourceReader?:SourceReader;model:RuntimeConfig["model"];limits:Limits;
}
const requireThat=(ok:unknown,code:string):void=>{if(!ok)throw new Error(code);};

/** 安装身份包含启动器、锁和实际 Python Graph；端口/PID/token 不影响恢复身份。 */
function workerBuild(protocol:NativePhaseResultProtocol):string {
  const paths=["phase-result-worker.js","phase-result-config.js","phase-result-launch-store.js","phase-result-cli.js","evidence-worker.js",
    "../../../services/verify-agent/src/verify_agent/__main__.py","../../../services/verify-agent/src/verify_agent/graph.py",
    "../../../services/verify-agent/src/verify_agent/runtime_port.py","../../../services/verify-agent/src/verify_agent/protocol.py",
    "phase-result-mcp.js","phase-result-task.js","phase-result-source.js"];
  if(protocol==="ml-lease-v1"||protocol==="ml-lease-settlement-v1")paths.push("../../../tools/ml-inference/lease_result_handoff.py");
  if(protocol==="ml-lease-settlement-v1")paths.push("../../../tools/ml-inference/lease_settlement_witness.py",
    "../../../protocols/verify-agent/assertions/ml-lease-settlement-review.v1.json");
  if(protocol===mlInvalidImageResultProfile)paths.push("../../../tools/ml-inference/invalid_image_result_handoff.py",
    "../../../tools/ml-inference/registered_invalid_image_trial.py","../../../tools/ml-inference/invalid_image_oracle.py");
  if(protocol===mlQueueCapacityResultProfile)paths.push("../../../tools/ml-inference/queue_capacity_result_handoff.py",
    "../../../tools/ml-inference/registered_queue_capacity_trial.py","../../../tools/ml-inference/queue_capacity_trial.py",
    "../../../tools/ml-inference/queue_capacity_oracle.py","../../../tools/ml-inference/lease_result_handoff.py",
    "../../../protocols/verify-agent/assertions/ml-queue-capacity.v1.json");
  if(protocol==="saas-qa-approved-v1"||isSaasPhaseResultReviewProfile(protocol))paths.push("../../../tools/platform-boundary/qa_approved_phase.py",
    "../../../tools/platform-boundary/saas_transition_witness.py","../../../tools/platform-boundary/phase_approval_history.py",
    "../../../tools/platform-boundary/phase_result_reader.py",
    "phase-plan-admission-cli.js","phase-plan-source.js","phase-plan-reviews.js");
  if(isSaasAdmissionProfile(protocol))paths.push("../../../tools/platform-boundary/saas_reevaluation_admission.py",
    "../../../protocols/verify-agent/assertions/saas-reevaluation-admission.v1.json");
  if(protocol===saasWordingReviewProfile)paths.push("../../../tools/platform-boundary/saas_wording_originals.py");
  return digest(Object.fromEntries(paths.map(name=>[name,createHash("sha256").update(readFileSync(new URL(name,import.meta.url))).digest("hex")])));
}

/** 可打印的受限摘要；原正文/证据/连接串/凭据只保留在私有账本和报告中。 */
export function phaseWorkerSummary(runId:string,projection:Json,graphStarted:boolean,graphInterrupted:boolean):Json {
  const uncertain=[...(projection.model_calls as Json[]??[]),...(projection.operations as Json[]??[])].some(row=>
    ["UNKNOWN","DISPATCHED","RESERVED"].includes(String(row.status)));
  // 只投影权威登记状态，不打印模型注解或原业务材料。STOPPED 也可能是预算耗尽，
  // 必须再比终止原因，不能把所有正常退出当作成功发现问题。
  const findingRegistered=projection.status==="STOPPED"&&projection.stop_reason==="SCOPED_FINDING_REGISTERED";
  const assessment=projection.phase_evidence_assessment as Json|undefined;
  return {status:"PHASE_RESULT_REVIEW_SNAPSHOT",run_id:runId,run_status:projection.status,event_seq:projection.event_seq,
    model_calls_used:projection.model_calls_used,reads_used:projection.reads_used,graph_started:graphStarted,
    graph_interrupted:graphInterrupted,pending_reconciliation:uncertain,scoped_finding_registered:findingRegistered,
    ...(assessment?{independent_evidence_status:assessment.status,basis_ref:assessment.basis_ref??null}:{}),
    ...(projection.scoped_phase_preservation?{scoped_preservation:projection.scoped_phase_preservation}:{}),
    business_executed:false,current_candidate_coverage_updated:false,final_eligible:false,release_authorized:false};
}

/** 旧审查可跨 Runner 构建读取。程序重验原件和已消费的回执，当前规则不同时保留历史状态。 */
async function auditPhaseResult(lease:PhaseResultLease,task:PhaseResultReviewBundle,registeredTask:unknown,protocol:NativePhaseResultProtocol) {
  const {row,calls,planningCalls,operations,modelDecisions}=await lease.auditSnapshot(task.phase_result_source.parent_run_id),
    state=row.state as unknown as RunState;
  requireThat(state.run_id===lease.runId&&digest(row.bundle)===row.bundle_digest&&row.bundle_digest===digest(task)&&
    digest(state.review_task??null)===digest(registeredTask??null),"PHASE_WORKER_AUDIT_SUBJECT_CHANGED");
  const policyMatches=state.identities?.phase_finding_policy_sha256===phaseFindingPolicyDigest&&
    (!isSaasAdmissionProfile(task.phase_result_source.review_profile)||
      state.identities?.saas_reevaluation_admission_policy_sha256===saasReevaluationAdmissionPolicyDigest)&&
    (protocol!==mlQueueCapacityResultProfile||state.identities?.ml_queue_capacity_finding_policy_sha256===mlQueueCapacityFindingPolicyDigest);
  const assessment=policyMatches?assessPhaseFinding(task,state):undefined;
  const finding=state.review_cycle?.registered_finding_ref;
  const preservation=state.scoped_phase_preservation;
  const preserved=assessment?.preservation;
  const wordingAudit=auditWordingReview(task);
  const recorded=operations.find(op=>op.status==="COMPLETED"&&op.action_kind==="REPORT_FINDING"&&op.finding_ref&&op.finding_ref===finding);
  const usage=(rows:typeof calls)=>{
    const tokenCount=(key:string)=>rows.reduce((sum,{usage})=>{
      const value=usage?.[key];
      return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0?sum+value:sum;
    },0);
    return {model_calls:rows.length,unknown_calls:rows.filter(call=>call.status==="UNKNOWN").length,
      known_input_tokens:tokenCount("prompt_tokens"),known_output_tokens:tokenCount("output_tokens")};
  };
  return {status:"HISTORICAL_PHASE_RESULT_AUDITED",run_id:lease.runId,run_status:state.status,stop_reason:state.stop_reason,candidate_sha:task.candidate_sha,
    baseline_sha:task.baseline_sha,permit_id:task.phase_result_source.permit_id,
    ...(task.phase_result_source.recovery_call_id?{recovery_call_id:task.phase_result_source.recovery_call_id}:{}),
    evidence_digest:task.phase_result_source.evidence_digest,original_read_status:phaseResultReadStatus(task,state).status,
    native_outcome:auditNativePhaseOutcome(task),planning_model_usage:usage(planningCalls),
    ...(wordingAudit?{wording_review:wordingAudit}:{}),
    independent_evidence_status:assessment?.status??"RECORDED_POLICY_UNAVAILABLE",reason:assessment?.reason??null,
    basis_ref:assessment?.basis?.ref??null,
    evidence_material_refs:assessment?.basis?.evidence_material_refs??[],recorded_finding_ref:recorded?.finding_ref??null,
    finding_basis_revalidated:!!recorded&&recorded.basis_ref===assessment?.basis?.ref,
    ...(preservation?{scoped_preservation:preservation,scoped_preservation_revalidated:!!preserved&&
      preservation.candidate_sha===task.candidate_sha&&preservation.permit_id===task.phase_result_source.permit_id&&
      preservation.evidence_digest===task.phase_result_source.evidence_digest&&
      digest(preserved)===digest({requirement_ref:preservation.requirement_ref,obligation_ref:preservation.obligation_ref,
        observation_field:preservation.observation_field,verdict:preservation.verdict,evidence_material_refs:preservation.evidence_material_refs,
        read_receipt_refs:preservation.read_receipt_refs})}:{}),
    pending_reconciliation:[...calls,...operations].some(record=>["UNKNOWN","DISPATCHED","RESERVED","QUEUED"].includes(record.status)),
    model_usage:usage(calls),model_decisions:modelDecisions,
    graph_started:false,business_executed:false,final_eligible:false,release_authorized:false};
}

/**
 * CLI → 原父 Run → 固定 results 端口 → 新任务 → 私有凭据 → 同一 LangGraph。
 * 先拿 PG session 锁，对新任务探测模型身份，再冻结启动规格；恢复沿用原 Run/预算。
 * 默认依赖只读真实账本；测试注入端口与 Graph 仅验证协议，不能构成业务通过证据。
 */
export async function runPhaseResultWorker(input:PhaseResultWorkerInput,mode:"run"|"status"|"audit",options:{
  port?:PhaseResultBootstrapPort;graph?:GraphRunner;privateRoot?:string;signal?:AbortSignal;
}={}):Promise<Json> {
  const protocol=input.nativeResultProtocol??"saas-phase-v1";
  const reviewProfile=input.reviewProfile;
  const scopedSaas=isSaasPhaseResultReviewProfile(protocol);
  requireThat((!scopedSaas&&!isSaasPhaseResultReviewProfile(reviewProfile)||protocol===reviewProfile)&&
    (reviewProfile!==mlSettlementFindingReviewProfile||protocol==="ml-lease-settlement-v1"),
    "PHASE_WORKER_REVIEW_PROFILE_MISMATCH");
  const runId=phaseResultRunId(input.parentRunId,input.permitId,reviewProfile);
  const lease=await PhaseResultLease.acquire(input.databaseUrl,runId);
  const signal=options.signal ? AbortSignal.any([lease.signal,options.signal]) : lease.signal;
  const fence=async()=>{
    requireThat(!signal.aborted,"PHASE_WORKER_STOPPED");
    await lease.assertHeld();await input.assertInstallation();
    requireThat(!signal.aborted,"PHASE_WORKER_STOPPED");
  };
  let runtime:Runtime|undefined;
  let api:ReturnType<typeof createVerifyServer>|undefined,mcp:ReturnType<typeof createPhaseResultMcpServer>|undefined;
  // 探活仅检测原连接。失败停止 Graph，不能通过自动重新连接把旧进程重新变成持有者。
  const monitor=setInterval(()=>{void lease.assertHeld().catch(()=>{});},1000);
  try {
    await fence();
    const started=await lease.exists();
    if(mode!=="run")requireThat(started,"PHASE_WORKER_RUN_NOT_STARTED");
    const saved=await lease.parent(input.parentRunId),parent=validateBundle(saved.bundle);
    requireThat(digest(parent)===saved.bundle_digest&&parent.baseline_sha===input.baselineSha&&
      parent.candidate_sha===input.candidateSha,"PHASE_WORKER_PARENT_CHANGED");
    const nativeMl=isMlPhaseResultProtocol(protocol);
    const approvedSaas=protocol==="saas-qa-approved-v1"||scopedSaas;
    const pack=input.registeredProject?.business_pack.pack_id;
    requireThat(nativeMl?pack==="ml-inference":pack===undefined||approvedSaas&&pack==="saas-support",
      "PHASE_WORKER_RESULT_PROFILE_MISMATCH");
    if(approvedSaas)requireThat(saved.state.status==="STOPPED"||saved.state.status==="PLANNED"&&
      saved.state.stop_reason==="SCOPED_PLAN_ACCEPTED","PHASE_WORKER_QA_APPROVED_PARENT_REQUIRED");
    // 只有已登记的原生结果通道可自动读取；两类通道继续由各自的控制器逐次复核来源。
    requireThat(input.intakePolicy===undefined||approvedSaas||nativeMl,
      "PHASE_WORKER_INTAKE_PROFILE_MISMATCH");
    requireThat(input.closurePolicy===undefined||input.intakePolicy==="BOUND_ORIGINALS_AND_RULE_V1"&&
      (protocol==="ml-lease-v1"&&input.closurePolicy==="NATIVE_LEASE_PRESERVATION_V1"||
        protocol===mlQueueCapacityResultProfile&&input.closurePolicy==="NATIVE_QUEUE_CAPACITY_PRESERVATION_V1"&&
        input.registeredProject?.business_pack.revision==="local-queue-capacity.v1"),
      "PHASE_WORKER_CLOSURE_PROFILE_MISMATCH");
    const project=input.registeredProject?new ProjectReviewAdmission(input.registeredProject):undefined;
    const originalTask=project?.admit(parent,saved.state.review_task);
    requireThat(Boolean(originalTask)===Boolean(saved.state.review_task)&&
      (!project||originalTask?.source.kind==="LOCAL_REGISTERED_GIT"&&saved.state.project_scope_sha256===project.scopeDigest),
      "PHASE_WORKER_PARENT_PROJECT_MISMATCH");
    // 先核验已接受计划和登记版本，再向原件端口读取。Runtime 在登记子 Run 时复查。
    const savedState=saved.state as unknown as RunState;
    if(project)requireThat(savedState.identities?.registered_review_profile_sha256===project.profileDigest&&
      savedState.status==="PLANNED"&&savedState.stop_reason==="SCOPED_PLAN_ACCEPTED",
      "REGISTERED_PHASE_RESULT_PARENT_NOT_ACCEPTED");
    const port=options.port??new LocalPhaseResultPort(protocol,input.permitReaderDsnFile);
    const grant=await port.bindCurrent({review_run_id:runId,parent_run_id:input.parentRunId,permit_id:input.permitId,
      config_file:input.phaseConfigFile,baseline_sha:input.baselineSha,candidate_sha:input.candidateSha,parent_bundle_digest:saved.bundle_digest,
      ...(input.recoveryCallId?{recovery_call_id:input.recoveryCallId}:{}),
      ...(reviewProfile?{review_profile:reviewProfile}:{})});
    requireThat(grant.review_run_id===runId&&grant.parent_run_id===input.parentRunId&&grant.permit_id===input.permitId&&
      grant.config_file===input.phaseConfigFile&&grant.review_profile===reviewProfile&&grant.recovery_call_id===input.recoveryCallId,"PHASE_WORKER_BOOTSTRAP_CHANGED");
    const registry=new RegisteredPhaseResults(port);registry.register(grant);
    const task=await assemblePhaseResultTask(parent,grant,registry);
    if(isSaasAdmissionFollowupProfile(reviewProfile)) {
      requireThat(input.limits.model_calls===2&&(input.limits.plan_repairs??0)===0&&input.intakePolicy==="BOUND_ORIGINALS_AND_RULE_V1",
        "PHASE_WORKER_ADMISSION_CLOSURE_BUDGET_INVALID");
      // 安装凭据之前核验前一 Run 的终止状态、项目和原件，登记事务还会复核完整依据。
      const previousId=phaseResultRunId(input.parentRunId,input.permitId,saasAdmissionReviewProfile);
      const previous=await lease.parent(previousId);
      const original=validateBundle(previous.bundle),state=previous.state as unknown as RunState;
      requireThat(digest(original)===previous.bundle_digest,"PHASE_WORKER_ADMISSION_CLOSURE_SOURCE_CHANGED");
      requireThat(state.project_scope_sha256===project?.scopeDigest&&(!project||
        state.identities?.registered_review_profile_sha256===project.profileDigest&&
        digest(project.admit(original,state.review_task).source)===digest(originalTask?.source)),
        "PHASE_WORKER_ADMISSION_CLOSURE_PROJECT_CHANGED");
      validateSaasAdmissionFollowupPredecessor(original,state,task);
      if(reviewProfile===saasAdmissionRecoveryProfile) {
        requireThat(input.permitReaderDsnFile&&input.recoveryCallId,"PHASE_WORKER_ADMISSION_RECOVERY_SOURCE_REQUIRED");
        if(mode==="run"&&!started)await lease.verifyRecoveryCall(previousId,input.recoveryCallId!);
      }
    }
    if(reviewProfile===mlSettlementFindingReviewProfile) {
      // 定向补评只针对旧模型已经选定准确依据、却遗漏外层原件引用的已停止任务。
      // 同一许可、四份原件和版本逐字复用。审计仍能检查原拒绝，旧预算没有回填。
      const prior=await lease.parent(phaseResultRunId(input.parentRunId,input.permitId));
      const bundle=validateBundle(prior.bundle);
      const feedback=prior.state.latest_feedback as Json|undefined;
      const {review_run_id:_correctedRun,review_profile:_profile,...evidenceIdentity}=task.phase_result_source;
      requireThat(digest(bundle)===prior.bundle_digest&&bundle.phase_result_source&&prior.state.status==="STOPPED"&&
        feedback?.error_code==="FINDING_ORIGINAL_REFERENCES_REQUIRED","PHASE_WORKER_ML_FINDING_CORRECTION_NOT_APPLICABLE");
      const {review_run_id:_priorRun,...priorIdentity}=bundle.phase_result_source!;
      requireThat(digest(priorIdentity)===digest(evidenceIdentity),"PHASE_WORKER_ML_FINDING_CORRECTION_SOURCE_CHANGED");
    }
    const registeredTask=originalTask?project!.freezeTask(task,originalTask.source):undefined;
    if(mode==="audit") {
      await fence();
      if(task.external_sources) {
        requireThat(input.sourceReader,"PHASE_WORKER_AUDIT_SOURCE_READER_REQUIRED");
        await input.sourceReader!.authorize(task);
      }
      const audit=await auditPhaseResult(lease,task,registeredTask,protocol);
      await fence();
      // 在提交审计视图前复核当前可读权限。仅使用现有账本和原许可，历史 UNKNOWN 原样保留。
      if(task.external_sources)await input.sourceReader!.authorize(task);
      await fence();
      return audit;
    }
    if(mode==="run"&&!started){
      // 旧端口或不同权重属于启动问题。此时尚未冻结凭据、创建 Run 或预留模型额度，
      // 操作员可修复配置后用同一原生许可启动。已存在 Run 继续遵循原有对账语义。
      await fence();
      try {await verifyLocalModelIdentity(input.model,signal);}
      catch {await fence();throw new Error("PHASE_WORKER_MODEL_IDENTITY_UNAVAILABLE");}
      await fence();
    }
    const confirmation=saved.state.planning_confirmation ?
      continueLocalPlanning(parent,task,saved.state.planning_confirmation as PlanningConfirmation) : undefined;
    const mcpToken=randomBytes(32).toString("hex");
    mcp=createPhaseResultMcpServer(registry,mcpToken);await mcp.listen({host:"127.0.0.1",port:0});
    const address=mcp.server.address();requireThat(address&&typeof address!=="string","PHASE_WORKER_MCP_UNAVAILABLE");
    const source=new McpPhaseResultSource(registry,new McpPhaseResultReader(
      `http://127.0.0.1:${(address as {port:number}).port}/mcp`,mcpToken),task);
    const build=workerBuild(protocol);
    // 同一来源在模型/工具前后都过 fence。检查与外部请求非原子；已发出的请求
    // 无法撤回，迟到模型响应仍由 Runtime 保留原文与消耗并标 UNKNOWN。
    const fenced:PhaseResultSourcePort={identity:{...source.identity,worker_build:build,fence:"PG_SESSION_V1"},
      async authorize(bundle){await fence();const receipt=await source.authorize(bundle);await fence();return receipt;},
      async read(request){await fence();const result=await source.read(request);await fence();return result;}};
    runtime=new Runtime({databaseUrl:input.databaseUrl,model:input.model,plannerPrompt:"PHASE_RESULT_REVIEW_V1",
      reviewPlanningMode:"CAPABILITY_FIRST",phaseResultSource:fenced,
      ...(input.intakePolicy?{phaseResultIntake:input.intakePolicy}:{}),
      ...(input.closurePolicy?{phaseResultClosure:input.closurePolicy}:{}),
      ...(project?{registeredProject:project.profile}:{}),
      ...(input.sourceReader?{sourceReader:input.sourceReader}:{}),...(confirmation?{planningConfirmation:confirmation}:{})});
    // build/config 发生变化须显式迁移，不能拿新实现继续解释旧 Run 的预算和结果。
    const directory=path.join(options.privateRoot??path.join(PHASE_WORKER_ROOT,"artifacts/phase-result-workers"),runId);
    const spec={schema_version:1,run_id:runId,task_digest:digest(task),installation_digest:input.installationDigest,
      runtime_config_digest:runtime.configDigest,limits:input.limits,worker_build:build};
    const credential=await phaseLaunchCredential(directory,runId,spec,mode==="run");
    await fence();
    // status 只允许检查已存在的 Run；acceptRun 在相同身份上是无预算重置的幂等核对。
    await runtime.acceptRun(task,credential.identity.token,input.limits,runId,registeredTask);
    let projection=await runtime.reconcileProjection(runId),graphStarted=false,graphInterrupted=false;
    let intake:Json|undefined;
    const runnable=()=>projection.status==="ACTIVE"&&!phaseWorkerSummary(runId,projection,false,false).pending_reconciliation;
    if(mode==="run"&&input.intakePolicy&&runnable()&&projection.model_calls_used===0){
      await fence();
      intake=await runtime.intakePhaseResultOriginals(runId);
      projection=await runtime.reconcileProjection(runId);
    }
    if(mode==="run"&&runnable()) {
      await fence();api=createVerifyServer(runtime);await api.listen({host:"127.0.0.1",port:0});
      const runtimeAddress=api.server.address();requireThat(runtimeAddress&&typeof runtimeAddress!=="string","PHASE_WORKER_RUNTIME_UNAVAILABLE");
      graphStarted=true;
      try {await (options.graph??launchGraph)({runtime_origin:`http://127.0.0.1:${(runtimeAddress as {port:number}).port}`,
        run_id:runId,token_file:credential.tokenFile,output_file:path.join(directory,`graph.${randomUUID()}.private.json`),signal});}
      catch {graphInterrupted=true;}
      // 先停止入口并等待在途 Runtime handler 结算，然后读权威投影；Graph 退出码无裁决权。
      await api.close();api=undefined;
      await fence();projection=await runtime.reconcileProjection(runId);
    }
    await publishPrivateOnce(path.join(directory,`projection.${digest(projection)}.private.json`),Buffer.from(JSON.stringify(projection)));
    return {...phaseWorkerSummary(runId,projection,graphStarted,graphInterrupted),...(intake?{original_intake_status:intake.status}:{})};
  } finally {
    clearInterval(monitor);
    // 先关 HTTP/等待 Runtime 结算，再释放 session 锁，避免新启动器与旧 handler 并行消费。
    try {await api?.close();}finally{
      try{await mcp?.close();}finally{try{await runtime?.close();}finally{await lease.close();}}
    }
  }
}
