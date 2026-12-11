import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {ProjectReviewAdmission,Runtime} from "@egap/verify-runtime";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {digest,isSaasAdmissionProfile,isRepairRecheckDiagnostic,isSaasRepairRecheck,isSaasRepairRecheckResult,mlInvalidImageRecheckVerdict,
  saasR6RecheckVerdict,repairRecheckReadStatus,validateBundle,type Json,type RepairRecheckReviewBundle,
  type RepairRecheckPredecessor,type RepairRecheckSourcePort,type RepairRecheckProtocol,type RunState} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {launchGraph} from "./evidence-worker.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {PhaseResultLease,phaseLaunchCredential,publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {phaseResultRunId} from "./phase-result-task.js";
import {PHASE_WORKER_ROOT,phaseWorkerSummary} from "./phase-result-worker.js";
import {exportPhaseRepairBrief} from "./repair-brief.js";
import {buildRepairFollowUpDraft,followUpApprovalBrief,type LocalRepairBrief} from "./repair-follow-up.js";
import {saasFollowUpTicket} from "./repair-follow-up-custody.js";
import {createRepairRecheckMcpServer,LocalRepairRecheckOriginalPort,McpRepairRecheckReader,
  RegisteredRepairRecheckEvidence,type RepairRecheckEvidenceBinding} from "./repair-recheck-mcp.js";
import {assembleRepairRecheckReview,McpRepairRecheckSource,repairRecheckReviewRunId} from "./repair-recheck-review.js";
import {projectRepairQaEvidence} from "./repair-recheck-evidence.js";

const hash=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}
function object(value:unknown):value is Json {return value!==null&&typeof value==="object"&&!Array.isArray(value);}
const absoluteName=(value:unknown):value is string=>typeof value==="string"&&path.isAbsolute(value);
function gitIdentity(value:unknown) {
  requireThat(object(value)&&typeof value.commit==="string"&&/^[a-f0-9]{40}$/.test(value.commit)&&
    typeof value.tree==="string"&&/^[a-f0-9]{40}$/.test(value.tree),"REPAIR_RECHECK_WORKER_GIT_IDENTITY_INVALID");
  return {commit:value.commit,tree:value.tree};
}

/**
 * 固定 C1 和原 C0 的结果连接。启动器沿着配置核对原 Finding 与 ticket 的关系，
 * 按原字节冻结读取身份，但无需打开原业务执行者的连接文件。
 */
async function loadSaasResultConfig(filename:string,ticketFile:string,ticket:Buffer,
  prior:Awaited<ReturnType<typeof loadPhaseResultWorker>>,read:(name:string,limit:number)=>Promise<Buffer>,followUp:boolean) {
  const resultPath=path.resolve(PHASE_WORKER_ROOT,filename);
  const result=JSON.parse((await read(resultPath,16384)).toString("utf8")) as Json;
  const {recheck_config_file:config,permit_reader_dsn_file:currentReader,
    original_permit_reader_dsn_file:originalReader}=result;
  requireThat(result.schema_version===1&&Object.keys(result).length===4&&
    absoluteName(config)&&absoluteName(currentReader)&&absoluteName(originalReader),"REPAIR_RECHECK_WORKER_SAAS_RESULT_CONFIG_INVALID");
  const recheck=JSON.parse((await read(config,65536)).toString("utf8")) as Json;
  const reviewed=JSON.parse(ticket.toString("utf8")) as Json,subject=reviewed.subject;
  requireThat(recheck.schema_version===1&&Object.keys(recheck).length===3&&recheck.repair_ticket_file===ticketFile&&
    absoluteName(recheck.phase_config_file)&&reviewed.original_phase_file===prior.phaseConfigFile&&
    reviewed.original_permit_id===prior.permitId&&absoluteName(reviewed.workbench_dsn_file)&&object(subject)&&
    typeof subject.reviewed_object_digest==="string"&&hash.test(subject.reviewed_object_digest)&&
    typeof subject.attempt_id==="string"&&uuid.test(subject.attempt_id)&&typeof subject.dispatch_id==="string"&&uuid.test(subject.dispatch_id),
    "REPAIR_RECHECK_WORKER_SAAS_SOURCE_CHANGED");
  await read(recheck.phase_config_file,65536);
  for(const file of new Set([currentReader,originalReader,reviewed.workbench_dsn_file])) {
    assertLocalDatabase((await read(file,16384)).toString("utf8").trim());
  }
  requireThat(followUp?reviewed.classification===saasFollowUpTicket&&subject.schema_version===2:
    reviewed.classification==="LOCAL_LIVE_CODEX_SAAS_R6_RECHECK"&&subject.schema_version===1,"REPAIR_RECHECK_WORKER_SAAS_SOURCE_CHANGED");
  let predecessor:RepairRecheckPredecessor|undefined;
  if(followUp) {
    const priorWorker=reviewed.prior_recheck_worker_config_file;
    requireThat(absoluteName(priorWorker)&&absoluteName(reviewed.prior_recheck_result_config_file)&&
      absoluteName(reviewed.prior_recheck_ticket_file),"REPAIR_RECHECK_WORKER_FOLLOWUP_SOURCE_CHANGED");
    const previous=JSON.parse((await read(priorWorker,16384)).toString("utf8")) as Json,basis=subject.prior_recheck;
    // 后续轮次读取实际完成的正式结果。执行诊断只记录缺项，无法充当前驱独立 QA。
    requireThat(isSaasRepairRecheckResult(previous.schema_version)&&previous.ticket_file===reviewed.prior_recheck_ticket_file&&previous.ticket_file!==ticketFile&&
      previous.permit_id===reviewed.prior_recheck_permit_id&&previous.permit_id!==reviewed.original_permit_id&&
      previous.saas_result_config_file===reviewed.prior_recheck_result_config_file&&object(basis)&&
      typeof subject.original_review_run_id==="string"&&uuid.test(subject.original_review_run_id)&&
      typeof basis.permit_id==="string"&&uuid.test(basis.permit_id)&&basis.permit_id===previous.permit_id&&
      typeof basis.review_bundle_digest==="string"&&hash.test(basis.review_bundle_digest)&&
      typeof basis.subject_digest==="string"&&hash.test(basis.subject_digest)&&typeof basis.evidence_digest==="string"&&hash.test(basis.evidence_digest),
      "REPAIR_RECHECK_WORKER_FOLLOWUP_SOURCE_CHANGED");
    await read(reviewed.prior_recheck_result_config_file,16384);
    await read(reviewed.prior_recheck_ticket_file,65536);
    predecessor={review_run_id:subject.original_review_run_id,bundle_digest:basis.review_bundle_digest,permit_id:basis.permit_id,
      subject_digest:basis.subject_digest,evidence_digest:basis.evidence_digest,previous_repair_input:gitIdentity(basis.previous_repair_input)};
  }
  return {filename:resultPath,dispatch:{reviewed_object_digest:subject.reviewed_object_digest,
    attempt_id:subject.attempt_id,dispatch_id:subject.dispatch_id},predecessor};
}

/** 可信操作员的配置只引用旧审查、真实 C1 许可和实验原件位置。冻结后每次派发都重查。 */
async function loadInstallation(filename:string) {
  const configPath=path.resolve(PHASE_WORKER_ROOT,filename);
  const config=await readPhasePrivateFile(configPath,16384);
  const c:unknown=JSON.parse(config.toString("utf8"));
  const protocol=object(c)?c.schema_version:undefined;
  const saas=isSaasRepairRecheck(protocol);
  const keys=["schema_version","phase_result_config_file","ticket_file","permit_id",...(protocol===1?["runner_sha256"]:[]),
    ...(saas?["saas_result_config_file"]:[])];
  requireThat(object(c)&&Object.keys(c).length===keys.length&&keys.every(key=>Object.hasOwn(c,key))&&
    (protocol===1||protocol===2||protocol===3||protocol===4||saas)&&typeof c.phase_result_config_file==="string"&&c.phase_result_config_file.length>0&&
    typeof c.ticket_file==="string"&&c.ticket_file.length>0&&typeof c.permit_id==="string"&&uuid.test(c.permit_id)&&
    (!saas||typeof c.saas_result_config_file==="string"&&c.saas_result_config_file.length>0)&&
    (protocol!==1||typeof c.runner_sha256==="string"&&hash.test(c.runner_sha256)),"REPAIR_RECHECK_WORKER_CONFIG_INVALID");
  const prior=await loadPhaseResultWorker(c.phase_result_config_file);
  const matchingProtocol=saas?isSaasAdmissionProfile(prior.nativeResultProtocol)&&prior.reviewProfile===prior.nativeResultProtocol&&
    prior.registeredProject?.business_pack.pack_id==="saas-support"&&prior.limits.reads>=4:
    protocol===4?prior.nativeResultProtocol==="ml-invalid-image-v1":
    prior.nativeResultProtocol==="ml-lease-v1"||prior.nativeResultProtocol==="ml-lease-settlement-v1";
  requireThat(prior.registeredProject&&matchingProtocol&&prior.permitId!==c.permit_id,
    "REPAIR_RECHECK_WORKER_PRIOR_PHASE_INVALID");
  const ticketFile=path.resolve(PHASE_WORKER_ROOT,c.ticket_file),ticket=await readPhasePrivateFile(ticketFile,65536);
  const frozen=new Map<string,{limit:number;sha256:string}>([
    [configPath,{limit:16384,sha256:sha(config)}],[ticketFile,{limit:65536,sha256:sha(ticket)}]]);
  const read=async(name:string,limit:number)=>{
    const bytes=await readPhasePrivateFile(name,limit);
    frozen.set(name,{limit,sha256:sha(bytes)});
    return bytes;
  };
  const saasConfig=saas?await loadSaasResultConfig(String(c.saas_result_config_file),ticketFile,ticket,prior,read,protocol===7):undefined;
  const installationDigest=digest({prior:prior.installationDigest,config_sha256:sha(config),ticket_sha256:sha(ticket),
    ...(saasConfig?{read_scope:Object.fromEntries(frozen)}:{})});
  return {prior,permitId:c.permit_id,ticketFile,installationDigest,protocol,saasDispatch:saasConfig?.dispatch,
    saasResultConfigFile:saasConfig?.filename,predecessor:saasConfig?.predecessor,
    port:new LocalRepairRecheckOriginalPort(ticketFile,protocol,protocol===1?c.runner_sha256 as string:undefined,saasConfig?.filename),
    async assertCurrent() {
      await prior.assertInstallation();
      for(const [name,meta] of frozen) {
        requireThat(sha(await readPhasePrivateFile(name,meta.limit))===meta.sha256,"REPAIR_RECHECK_WORKER_INSTALLATION_CHANGED");
      }
    }} as const;
}

function sha(bytes:Buffer) {return createHash("sha256").update(bytes).digest("hex");}

function workerBuild(protocol:RepairRecheckProtocol) {
  const names=["repair-recheck-worker.js","repair-recheck-review.js","repair-recheck-mcp.js","repair-brief.js",
    "phase-result-config.js","phase-result-task.js","phase-result-mcp.js","phase-result-launch-store.js",
    "evidence-mcp.js","evidence-worker.js",...(isSaasRepairRecheck(protocol)?["repair-saas-custody.js",
      "../../../tools/platform-boundary/saas_r6_recheck_originals.py","../../../tools/platform-boundary/phase_result_reader.py",
      "../../../tools/platform-boundary/saas_r6_recheck_diagnostic.py",
      "../../../tools/platform-boundary/saas_r6_repair_recheck.py","../../../tools/platform-boundary/saas_reevaluation_admission.py",
      "../../../tools/platform-boundary/saas_transition_witness.py","../../../tools/platform-boundary/phase_approval_history.py",
      ...(protocol===7?["repair-follow-up-custody.js","../../../tools/platform-boundary/saas_r6_followup_source.py",
        "../../../tools/platform-boundary/saas_r6_followup_recheck.py"]:[]),
      "../../../tools/platform-boundary/qa_approved_phase.py"]:protocol===4?["repair-invalid-image-custody.js",
      "../../../tools/ml-inference/invalid_image_recheck_handoff.py","../../../tools/ml-inference/invalid_image_codex_recheck.py"]:
      protocol!==1?["../../../tools/ml-inference/lease_codex_recheck_status.py",
      "../../../tools/ml-inference/lease_codex_recheck.py","../../../tools/ml-inference/lease_settlement_witness.py",
      "../../../protocols/verify-agent/assertions/ml-lease-settlement-review.v1.json"]:["../../../tools/ml-inference/lease_recheck_result.py"]),
    "../../../services/verify-agent/src/verify_agent/__main__.py","../../../services/verify-agent/src/verify_agent/graph.py",
    "../../../services/verify-agent/src/verify_agent/runtime_port.py","../../../services/verify-agent/src/verify_agent/protocol.py"];
  return digest(Object.fromEntries(names.map(name=>[name,sha(readFileSync(new URL(name,import.meta.url)))])));
}

/** 启动材料由登记的原生只读工具从 Git 与独立 QA 动作重建。随后 Registry 重新核对原件。 */
function bindOriginal(original:unknown,runId:string,permitId:string,protocol:RepairRecheckProtocol):RepairRecheckEvidenceBinding {
  const expected=isRepairRecheckDiagnostic(protocol)?"LOCAL_RECHECK_DIAGNOSTIC_ORIGINALS_READY":"LOCAL_RECHECK_RESULT_ORIGINALS_READY";
  requireThat(object(original)&&original.status===expected&&object(original.evidence)&&
    typeof original.evidence_digest==="string"&&hash.test(original.evidence_digest),"REPAIR_RECHECK_WORKER_ORIGINAL_REQUIRED");
  const e=original.evidence;
  requireThat(e.permit_id===permitId&&typeof e.run_id==="string"&&uuid.test(e.run_id)&&
    typeof e.recheck_subject_digest==="string"&&hash.test(e.recheck_subject_digest),"REPAIR_RECHECK_WORKER_ORIGINAL_MISMATCH");
  return {review_run_id:runId,experiment_run_id:e.run_id,permit_id:permitId,subject_digest:e.recheck_subject_digest,
    evidence_digest:original.evidence_digest,baseline:gitIdentity(e.comparison_baseline),repair_input:gitIdentity(e.repair_input),candidate:gitIdentity(e.candidate),
    protocol};
}

/** 已读的当前 C1 回执是下一次人工审查的候选材料，原 C0 Finding 仍是此前那一次的历史事实。 */
function summarizeRepairRecheckAudit(task:RepairRecheckReviewBundle,state:RunState,unsettled:boolean):Json {
  const source=task.repair_recheck_source,proof=repairRecheckReadStatus(task,state);
  const remaining=(proof.unread_material_refs as string[]).length;
  const verdict=String(proof.business_verdict??"NOT_EVALUATED");
  const recorded=state.scoped_recheck_closure;
  if(recorded)requireThat((source.schema_version===4||isSaasRepairRecheckResult(source.schema_version))&&state.status==="STOPPED"&&!unsettled&&remaining===0&&
    recorded.candidate_sha===source.candidate.commit&&recorded.permit_id===source.permit_id&&
    recorded.evidence_digest===source.evidence_digest&&recorded.verdict_material_ref===proof.verdict_material_ref&&
    recorded.business_verdict===verdict&&recorded.release_authorized===false,"REPAIR_RECHECK_WORKER_CLOSURE_SCOPE_CHANGED");
  const imageVerdict=source.schema_version===4&&mlInvalidImageRecheckVerdict.outcomes.some(outcome=>outcome===verdict);
  const saasVerdict=isSaasRepairRecheckResult(source.schema_version)&&(verdict===saasR6RecheckVerdict.needsReview||
    verdict===saasR6RecheckVerdict.preserved&&recorded!==undefined);
  const status=unsettled?"OPERATION_RECONCILIATION_REQUIRED":remaining?"ORIGINAL_READ_REQUIRED":
    state.status!=="STOPPED"?"REVIEW_NOT_FINISHED":imageVerdict||saasVerdict?verdict:verdict==="SCOPED_RECOVERY_REGRESSION"?
      "RECURRENT_FAILURE_READY_FOR_REPAIR_REVIEW":verdict==="SCOPED_RECOVERY_PRESERVED"?verdict:"INDEPENDENT_VERDICT_INCOMPLETE";
  // 后续评审所需的义务与确切候选随摘要冻结。任何新派发仍依赖新的候选审查和独立批准。
  const scope={schema_version:1,status,review_run_id:source.review_run_id,experiment_run_id:source.experiment_run_id,
    permit_id:source.permit_id,source_finding_ref:source.finding_ref,baseline:source.baseline,
    previous_repair_input:source.repair_input,current_candidate:source.candidate,
    requirement_ref:source.requirement_ref,obligation_ref:source.obligation_ref,evidence_digest:source.evidence_digest,
    read_status:proof.status,verdict:proof.business_verdict??"NOT_EVALUATED",remaining_materials:remaining,
    ...(proof.purpose?{purpose:proof.purpose}:{}),
    materials:source.materials,...(recorded?{closure:recorded}:{}),full_coverage:false,repair_authorized:false,final_eligible:false,release_authorized:false};
  return {...scope,audit_scope_digest:digest(scope)};
}

/**
 * 操作员 CLI → 原 Finding → C1 原生 QA → MCP → 同一 LangGraph / Runtime。
 * PG 锁和私有启动规格组成恢复身份。run 可以启动 Graph，status 使用原运行身份对账，
 * audit 只重验已固定的原件和 PG 账本，能在 Worker 构建变化后审读历史复验。
 */
type ReviewMode="run"|"status"|"audit"|"draft-follow-up";
export interface LocalFollowUpReviewSource {
  readonly brief:LocalRepairBrief;
  readonly original_phase_file:string;readonly original_permit_id:string;
  readonly prior_recheck_ticket_file:string;readonly prior_recheck_permit_id:string;
  readonly prior_recheck_result_config_file?:string;
  readonly prior_recheck_worker_config_file?:string;
}
export function runLocalRepairRecheckReview(filename:string,mode:"load-follow-up",abort:AbortSignal):Promise<LocalFollowUpReviewSource>;
export function runLocalRepairRecheckReview(filename:string,mode:ReviewMode,abort:AbortSignal):Promise<Json>;
export async function runLocalRepairRecheckReview(filename:string,mode:ReviewMode|"load-follow-up",
  abort:AbortSignal):Promise<Json|LocalFollowUpReviewSource> {
  const installation=await loadInstallation(filename);
  const {prior,permitId,port,protocol,predecessor}=installation;
  const findingRun=phaseResultRunId(prior.parentRunId,prior.permitId,prior.reviewProfile);
  const diagnostic=isRepairRecheckDiagnostic(protocol);
  const predecessorRun=predecessor?.review_run_id??findingRun,runId=repairRecheckReviewRunId(predecessorRun,permitId,diagnostic);
  const lease=await PhaseResultLease.acquire(prior.databaseUrl,runId);
  const signal=AbortSignal.any([abort,lease.signal]);
  const fence=async()=>{
    requireThat(!signal.aborted,"REPAIR_RECHECK_WORKER_STOPPED");
    await lease.assertHeld();await installation.assertCurrent();
    requireThat(!signal.aborted,"REPAIR_RECHECK_WORKER_STOPPED");
  };
  let mcp:ReturnType<typeof createRepairRecheckMcpServer>|undefined,api:ReturnType<typeof createVerifyServer>|undefined,runtime:Runtime|undefined;
  const monitor=setInterval(()=>{void lease.assertHeld().catch(()=>{});},1000);
  try {
    await fence();
    if(mode!=="run")requireThat(await lease.exists(),"REPAIR_RECHECK_WORKER_NOT_STARTED");
    const brief=await exportPhaseRepairBrief(prior);
    const saved=await lease.parent(findingRun),parent=validateBundle(saved.bundle);
    requireThat(brief.review_run_id===findingRun&&digest(parent)===saved.bundle_digest&&
      saved.bundle_digest===brief.review_bundle_digest,"REPAIR_RECHECK_WORKER_ORIGINAL_FINDING_CHANGED");
    const project=new ProjectReviewAdmission(prior.registeredProject!);
    const originalTask=project.admit(parent,saved.state.review_task);
    let previousTask:RepairRecheckReviewBundle|undefined;
    if(predecessor) {
      // PG 已有读取回执和终止状态。身份来自当前票，原生端口仍核对整个许可链和两侧真实 QA。
      const previous=await lease.settledParent(predecessorRun),bundle=validateBundle(previous.bundle),source=bundle.repair_recheck_source;
      const proof=repairRecheckReadStatus(bundle,previous.state as unknown as RunState);
      requireThat(source&&isSaasRepairRecheckResult(source.schema_version)&&digest(bundle)===previous.bundle_digest&&
        previous.bundle_digest===predecessor.bundle_digest&&source.review_run_id===predecessorRun&&source.permit_id===predecessor.permit_id&&
        source.evidence_digest===predecessor.evidence_digest&&source.subject_digest===predecessor.subject_digest&&
        digest(source.repair_input)===digest(predecessor.previous_repair_input)&&proof.status==="REPAIR_RECHECK_READ_COMPLETE"&&
        proof.business_verdict===saasR6RecheckVerdict.needsReview&&
        digest(project.admit(bundle,previous.state.review_task).source)===digest(originalTask.source),
        "REPAIR_RECHECK_WORKER_FOLLOWUP_SOURCE_CHANGED");
      previousTask=bundle as RepairRecheckReviewBundle;
    }
    // 历史核对先固定 Runtime 的只读截面，再重新授权原生原件。装配会复核原件摘要，
    // 随后比较整份 Bundle 和派发身份；这条路径只需重建一次完整的原许可链。
    const auditSnapshot=mode==="audit"?await lease.auditSnapshot(predecessorRun):undefined;
    if(auditSnapshot)await fence();
    const original=await port.loadOriginal(permitId);
    const binding=bindOriginal(original,runId,permitId,protocol);
    const registry=new RegisteredRepairRecheckEvidence(binding,port,fence);
    const task=await assembleRepairRecheckReview(parent,brief,binding,registry,previousTask,original);
    // Graph/模型的在途记录与原生业务动作分开。快照变化会使同一诊断 Run 失去原件匹配。
    const scope=task.materials.find(m=>m.material_ref===task.repair_recheck_source.materials[0]?.material_ref)!;
    const nativeUnsettled=diagnostic?JSON.parse(scope.content).unsettled_actions as string[]:[];
    const registeredTask=project.freezeTask(task,originalTask.source);
    if(mode==="audit"||mode==="draft-follow-up"||mode==="load-follow-up") {
      const snapshot=auditSnapshot??await lease.auditSnapshot(predecessorRun),state=snapshot.row.state as unknown as RunState;
      requireThat(state.run_id===runId&&digest(snapshot.row.bundle)===snapshot.row.bundle_digest&&
        snapshot.row.bundle_digest===digest(task)&&digest(state.review_task??null)===digest(registeredTask),
        "REPAIR_RECHECK_WORKER_AUDIT_SCOPE_CHANGED");
      if(mode!=="audit") {
        // 后续批准需要一个重新授权的可执行交接，原结论的只读显示使用上面的已核验原件。
        await registry.snapshot(runId);
        const proof=await port.loadFollowUpSource(permitId);
        await fence();
        const draft=buildRepairFollowUpDraft(task,brief,state,snapshot,proof);
        if(mode==="load-follow-up")return {brief:followUpApprovalBrief(brief,draft),
          original_phase_file:prior.phaseConfigFile,original_permit_id:prior.permitId,
          prior_recheck_ticket_file:installation.ticketFile,prior_recheck_permit_id:permitId,
          // 第二次修复只追加原 C1 只读入口。正式执行者和 Runtime 将用它重验原许可与原 Run。
          ...(installation.saasResultConfigFile?{prior_recheck_result_config_file:installation.saasResultConfigFile,
            prior_recheck_worker_config_file:path.resolve(PHASE_WORKER_ROOT,filename)}:{})};
        const output=path.join("artifacts/repair-followups",String(draft.brief_digest),"brief.private.json");
        const outputFile=path.join(PHASE_WORKER_ROOT,output),bytes=Buffer.from(JSON.stringify(draft,null,2)+"\n");
        await publishPrivateOnce(outputFile,bytes);
        requireThat((await readPhasePrivateFile(outputFile,512_000)).equals(bytes),"REPAIR_RECHECK_FOLLOWUP_ARTIFACT_CONFLICT");
        return {status:"REPAIR_FOLLOWUP_DRAFT_AWAITING_REVIEW",brief_ref:draft.brief_ref,review_run_id:runId,
          candidate_sha:task.candidate_sha,output,model_reconciliation_required:draft.model_reconciliation_required,
          repair_authorized:false,final_eligible:false,release_authorized:false};
      }
      await fence();
      const unsettled=[...snapshot.calls,...snapshot.operations].some(row=>["DISPATCHED","QUEUED","RESERVED","UNKNOWN"].includes(row.status));
      const auditScope=summarizeRepairRecheckAudit(task,state,unsettled);
      const qaEvidence=auditScope.status===saasR6RecheckVerdict.preserved||auditScope.status===saasR6RecheckVerdict.needsReview?
        projectRepairQaEvidence(task):undefined;
      // 持有两个版本和证据摘要还不能跨项目引用。附上同一次受信原规则及业务包的身份，
      // 供 App 与实时 PR 装配逐项比较。这个投影没有原文、凭据或发布授权。
      const assertion=brief.recheck.acceptance_assertion;
      const rule=qaEvidence&&object(assertion)&&task.materials.find(item=>item.kind==="REGISTERED_RULE_EXCERPT"&&
        item.material_ref===assertion.source_material_ref);
      const nativeSubject=rule&&{schema_version:1,kind:"LOCAL_NATIVE_QA_READBACK",
        tenant_id:project.profile.tenant_id,project_id:project.profile.project_id,product_id:brief.source.product_id,
        repository_url:brief.source.repository,business_pack:project.profile.business_pack,
        rule_material_ref:rule.material_ref,rule_sha256:rule.sha256,observation_field:brief.recheck.observation_field};
      return {status:"HISTORICAL_REPAIR_RECHECK_AUDITED",run_status:state.status,
        pending_reconciliation:unsettled,model_decisions:snapshot.modelDecisions,
        ...(diagnostic?{native_unsettled_action_ids:nativeUnsettled}:{}),
        ...(installation.saasDispatch?{repair_dispatch:installation.saasDispatch}:{}),
        ...(qaEvidence?{qa_observations:qaEvidence}:{}),
        ...(nativeSubject?{native_qa_subject:nativeSubject}:{}),
        scope:auditScope,business_executed:false,final_eligible:false,release_authorized:false};
    }
    const mcpToken=randomBytes(32).toString("hex");
    mcp=createRepairRecheckMcpServer(registry,mcpToken);
    await mcp.listen({host:"127.0.0.1",port:0});
    const address=mcp.server.address();
    requireThat(address&&typeof address!=="string","REPAIR_RECHECK_WORKER_MCP_UNAVAILABLE");
    const source=new McpRepairRecheckSource(registry,new McpRepairRecheckReader(
      `http://127.0.0.1:${address.port}/mcp`,mcpToken),task);
    const build=workerBuild(protocol);
    // READ 与模型上下文使用同一个冻结来源。确认源或 session 锁在调用跨边界时仍有效。
    const fenced:RepairRecheckSourcePort={identity:{...source.identity,worker_build:build,fence:"PG_SESSION_V1"},
      async authorize(bundle){await fence();const result=await source.authorize(bundle);await fence();return result;},
      async read(request){await fence();const result=await source.read(request);await fence();return result;}};
    runtime=new Runtime({databaseUrl:prior.databaseUrl,model:prior.model,plannerPrompt:"REPAIR_RECHECK_REVIEW_V1",
      registeredProject:project.profile,repairRecheckSource:fenced,repairRecheckIntake:"BOUND_ORIGINALS_V1",
      ...(protocol===4||isSaasRepairRecheckResult(protocol)?{repairRecheckClosure:"SCOPED_NATIVE_QA_V1" as const}:{})});
    const directory=path.join(PHASE_WORKER_ROOT,"artifacts/repair-recheck-review",runId);
    const spec={schema_version:1,run_id:runId,installation_digest:installation.installationDigest,task_digest:digest(task),
      limits:prior.limits,runtime_config_digest:runtime.configDigest,worker_build:build};
    const credential=await phaseLaunchCredential(directory,runId,spec,mode==="run");
    await fence();
    await runtime.acceptRun(task,credential.identity.token,prior.limits,runId,registeredTask);
    let projection=await runtime.reconcileProjection(runId),graphStarted=false,graphInterrupted=false;
    const runnable=()=>projection.status==="ACTIVE"&&!phaseWorkerSummary(runId,projection,false,false).pending_reconciliation;
    let intake:Json|undefined;
    if(mode==="run"&&runnable()&&projection.model_calls_used===0) {
      await fence();
      intake=await runtime.intakeRepairRecheckOriginals(runId);
      projection=await runtime.reconcileProjection(runId);
    }
    if(mode==="run"&&runnable()) {
      await fence();
      api=createVerifyServer(runtime);await api.listen({host:"127.0.0.1",port:0});
      const runtimeAddress=api.server.address();
      requireThat(runtimeAddress&&typeof runtimeAddress!=="string","REPAIR_RECHECK_WORKER_RUNTIME_UNAVAILABLE");
      graphStarted=true;
      try {await launchGraph({runtime_origin:`http://127.0.0.1:${runtimeAddress.port}`,run_id:runId,
        token_file:credential.tokenFile,output_file:path.join(directory,`graph.${randomUUID()}.private.json`),signal});}
      catch {graphInterrupted=true;}
      // 先等待处理中的 READ/模型调用结算，之后读取 Runtime 状态并释放原 session 锁。
      await api.close();api=undefined;
      await fence();projection=await runtime.reconcileProjection(runId);
    }
    const proof=projection.repair_recheck_read_status as Json;
    await publishPrivateOnce(path.join(directory,`projection.${digest(projection)}.private.json`),Buffer.from(JSON.stringify(projection)));
    return {...phaseWorkerSummary(runId,projection,graphStarted,graphInterrupted),status:"REPAIR_RECHECK_REVIEW_SNAPSHOT",
      candidate_sha:binding.candidate.commit,experiment_run_id:binding.experiment_run_id,read_status:proof.status,
      ...(diagnostic?{native_unsettled_action_ids:nativeUnsettled}:{}),
      ...(intake?{original_intake_status:intake.status}:{}),
      ...(proof.purpose?{purpose:proof.purpose,business_verdict:proof.business_verdict}:{}),
      remaining_materials:(proof.unread_material_refs as unknown[]).length,current_candidate_coverage:[],final_eligible:false};
  } finally {
    clearInterval(monitor);
    try {await api?.close();}finally{try {await mcp?.close();}finally{try {await runtime?.close();}finally{await lease.close();}}}
  }
}

export async function repairRecheckMain(argv=process.argv.slice(2)):Promise<void> {
  if(argv.length!==3||!["run","status","audit","draft-follow-up"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("REPAIR_RECHECK_WORKER_USAGE_RUN_STATUS_AUDIT_OR_FOLLOWUP_CONFIG");
  process.chdir(PHASE_WORKER_ROOT);
  const stop=new AbortController(),onStop=()=>stop.abort();
  process.once("SIGINT",onStop);process.once("SIGTERM",onStop);
  try {
    const result=await runLocalRepairRecheckReview(argv[2]!,argv[0] as ReviewMode,stop.signal);
    process.stdout.write(JSON.stringify(result)+"\n");
  } finally {process.off("SIGINT",onStop);process.off("SIGTERM",onStop);}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  void repairRecheckMain().catch(error=>{
    const code=error instanceof Error&&/^(REPAIR_RECHECK_|REPAIR_BRIEF_|PHASE_WORKER_|PHASE_RESULT_|SOURCE_REPAIR_RECHECK_|RUN_IDENTITY_)[A-Z0-9_]+$/.test(error.message)
      ?error.message:"REPAIR_RECHECK_WORKER_FAILED";
    process.stderr.write(JSON.stringify({status:"REPAIR_RECHECK_REVIEW_FAILED",code})+"\n");
    process.exitCode=1;
  });
}
