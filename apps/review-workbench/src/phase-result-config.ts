import path from "node:path";
import {createHash} from "node:crypto";
import {digest,isSaasAdmissionFollowupProfile,mlInvalidImageResultProfile,mlQueueCapacityResultProfile,mlSettlementFindingReviewProfile,
  ProjectReviewAdmission,saasAdmissionClosureProfile,saasAdmissionRecoveryProfile,saasAdmissionReviewProfile,saasWordingReviewProfile,SourceReaderSet,validateModelConfig,
  type Json,type RegisteredReviewProject} from "@egap/verify-runtime/review-inputs";
import type {RuntimeConfig,Limits} from "@egap/verify-runtime";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {phaseResultRunId} from "./phase-result-task.js";
import {PHASE_WORKER_ROOT,type PhaseResultWorkerInput} from "./phase-result-worker.js";

const requireThat=(ok:unknown,code:string):void=>{if(!ok)throw new Error(code);};
const record=(value:unknown):value is Json=>!!value&&typeof value==="object"&&!Array.isArray(value);
const exact=(v:unknown,keys:string[])=>record(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));

/**
 * 私有启动 JSON 只含既有 phase 配置引用、许可、模型和有界预算。
 * 不支持自报原件、替换父包、任意 prompt、shell、输出路径或新业务执行开关。
 * DB/来源凭据只在本进程使用；所有依赖文件按实际字节冻结并在每次派发前重验。
 */
export async function loadPhaseResultWorker(filename:string):Promise<PhaseResultWorkerInput> {
  const frozen=new Map<string,{limit:number;sha256:string}>();
  const read=async(name:unknown,limit:number)=>{
    requireThat(typeof name==="string"&&name.length>0,"PHASE_WORKER_CONFIG_PATH_INVALID");
    const absolute=path.resolve(PHASE_WORKER_ROOT,String(name));
    const bytes=await readPhasePrivateFile(absolute,limit);
    frozen.set(absolute,{limit,sha256:createHash("sha256").update(bytes).digest("hex")});return {absolute,bytes};
  };
  const file=await read(filename,16384),config:unknown=JSON.parse(file.bytes.toString("utf8"));
  const hasSaasReader=record(config)&&Object.hasOwn(config,"permit_reader_dsn_file");
  if(hasSaasReader)requireThat(
    ["saas-qa-approved-v1",saasAdmissionReviewProfile,saasAdmissionClosureProfile,saasAdmissionRecoveryProfile,saasWordingReviewProfile]
      .some(profile=>profile===config.native_result_protocol)&&typeof config.permit_reader_dsn_file==="string"&&
    path.isAbsolute(config.permit_reader_dsn_file),"PHASE_WORKER_SAAS_READER_CONFIG_INVALID");
  const common=["schema_version","phase_config_file","permit_id","model","limits",...(hasSaasReader?["permit_reader_dsn_file"]:[])];
  // v4 核对完整配对结果。v5 再核对已绑定的规则，二者独立冻结以保证旧 Run 的读预算可追查。
  const intake=record(config)&&(config.native_result_protocol==="ml-lease-v1"||config.native_result_protocol==="saas-qa-approved-v1")&&
    exact(config,[...common,"native_result_protocol","intake_policy"])&&
    (config.schema_version===4&&config.intake_policy==="BOUND_ORIGINALS_V1"||
      config.schema_version===5&&config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1");
  const leaseClosure=record(config)&&config.schema_version===11&&config.native_result_protocol==="ml-lease-v1"&&
    config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"&&config.closure_policy==="NATIVE_LEASE_PRESERVATION_V1"&&
    exact(config,[...common,"native_result_protocol","intake_policy","closure_policy"]);
  const capacity=record(config)&&config.schema_version===13&&config.native_result_protocol===mlQueueCapacityResultProfile&&
    config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"&&config.closure_policy==="NATIVE_QUEUE_CAPACITY_PRESERVATION_V1"&&
    exact(config,[...common,"native_result_protocol","intake_policy","closure_policy"]);
  const legacyNative=record(config)&&exact(config,[...common,"native_result_protocol"]);
  const settlement=record(config)&&config.native_result_protocol==="ml-lease-settlement-v1"&&config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1";
  const revisedMl=settlement&&record(config)&&config.schema_version===8&&config.review_profile===mlSettlementFindingReviewProfile&&
    exact(config,[...common,"native_result_protocol","intake_policy","review_profile"]);
  const settlementSource=revisedMl||settlement&&record(config)&&config.schema_version===6&&
    exact(config,[...common,"native_result_protocol","intake_policy"]);
  const invalidImage=record(config)&&config.native_result_protocol===mlInvalidImageResultProfile&&config.schema_version===10&&
    config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"&&exact(config,[...common,"native_result_protocol","intake_policy"]);
  // 限定操作员选择原调用 ID，独立取证连接是恢复审查的前置条件。
  const recovery=hasSaasReader&&record(config)&&config.schema_version===14&&config.native_result_protocol===saasAdmissionRecoveryProfile&&
    config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"&&exact(config,[...common,"native_result_protocol","intake_policy","recovery_call_id"])&&
    typeof config.recovery_call_id==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(config.recovery_call_id);
  // 文案原件只用于诊断。历史 R6 规则的读取回执不能充作文案的语义验收标准。
  const scopedSaas=recovery?saasAdmissionRecoveryProfile:
    record(config)&&exact(config,[...common,"native_result_protocol","intake_policy"])?
    config.schema_version===7&&config.native_result_protocol===saasAdmissionReviewProfile&&
      config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"?saasAdmissionReviewProfile:
    config.schema_version===12&&config.native_result_protocol===saasAdmissionClosureProfile&&
      config.intake_policy==="BOUND_ORIGINALS_AND_RULE_V1"?saasAdmissionClosureProfile:
    config.schema_version===9&&config.native_result_protocol===saasWordingReviewProfile&&
      config.intake_policy==="BOUND_ORIGINALS_V1"?saasWordingReviewProfile:undefined:undefined;
  const ml=invalidImage||settlementSource||leaseClosure||capacity||
    record(config)&&config.native_result_protocol==="ml-lease-v1"&&(intake||legacyNative&&config.schema_version===2);
  const approved=Boolean(scopedSaas)||record(config)&&config.native_result_protocol==="saas-qa-approved-v1"&&
    (intake||legacyNative&&config.schema_version===3);
  requireThat(ml||approved||exact(config,common)&&(config as Json).schema_version===1,"PHASE_WORKER_CONFIG_INVALID");
  const c=config as Json,model=c.model as RuntimeConfig["model"],limits=c.limits as Limits;
  requireThat(exact(model,["endpoint","name","digest","timeoutMs","maxOutputTokens",...(record(model)&&Object.hasOwn(model,"seed")?["seed"]:[])]),"PHASE_WORKER_MODEL_INVALID");
  validateModelConfig(model);
  requireThat(model.seed===undefined||Number.isSafeInteger(model.seed)&&model.seed>=0&&model.seed<=2147483647,"PHASE_WORKER_MODEL_INVALID");
  requireThat(exact(limits,["model_calls","reads","no_progress","plan_repairs"])&&
    Number.isInteger(limits.model_calls)&&limits.model_calls>=2&&limits.model_calls<=12&&
    Number.isInteger(limits.reads)&&limits.reads>=1&&limits.reads<=8&&Number.isInteger(limits.no_progress)&&limits.no_progress>=1&&limits.no_progress<=3&&
    Number.isInteger(limits.plan_repairs)&&limits.plan_repairs!>=0&&limits.plan_repairs!<=2&&limits.plan_repairs!<limits.model_calls-1,
    "PHASE_WORKER_BUDGET_INVALID");
  requireThat(!isSaasAdmissionFollowupProfile(scopedSaas)||limits.model_calls===2&&limits.plan_repairs===0,
    "PHASE_WORKER_ADMISSION_CLOSURE_BUDGET_INVALID");
  const phaseFile=await read(c.phase_config_file,65536);
  let phase:unknown=JSON.parse(phaseFile.bytes.toString("utf8"));
  if(capacity){
    // 只读见证与原派发配置分离。冻结引用和只读连接，工作进程无需读取写库连接文件。
    requireThat(exact(phase,["schema_version","registered_trial_config_file","permit_reader_dsn_file"])&&
      (phase as Json).schema_version===1,"PHASE_WORKER_CAPACITY_READ_CONFIG_INVALID");
    const reader=phase as Json;
    const registered=JSON.parse((await read(reader.registered_trial_config_file,16384)).bytes.toString("utf8")) as Json;
    requireThat(exact(registered,["schema_version","trial_config_file","runtime_dsn_file","registered_project_file","plan_binding_digest"])&&
      registered.schema_version===1,"PHASE_WORKER_CAPACITY_REGISTRATION_INVALID");
    const trial=JSON.parse((await read(registered.trial_config_file,16384)).bytes.toString("utf8")) as Json;
    requireThat(record(trial)&&trial.permit_dsn_file!==reader.permit_reader_dsn_file,"PHASE_WORKER_CAPACITY_READER_REQUIRED");
    phase={...trial,registered_project_file:registered.registered_project_file,runtime_dsn_file:registered.runtime_dsn_file,
      permit_dsn_file:reader.permit_reader_dsn_file};
  }
  let registeredProject:RegisteredReviewProject|undefined;
  if(approved) {
    requireThat(exact(phase,["schema_version","phase_config_file","review_config_file","workbench_dsn_file","review_id","expected_draft_digest"])&&
      (phase as Json).schema_version===1,"PHASE_WORKER_APPROVED_PHASE_CONFIG_INVALID");
    const installation=phase as Json;
    // 与准入复用同一份 QA 安装记录。带项目登记的新 SaaS Run 必须以该身份返回 Runtime，
    // 不能用结果配置自选租户。历史安装的 null 保留原身份。
    const review=JSON.parse((await read(installation.review_config_file,16384)).bytes.toString("utf8")) as unknown;
    const workbench=await read(installation.workbench_dsn_file,16384);
    assertLocalDatabase(workbench.bytes.toString("utf8").trim());
    phase=JSON.parse((await read(installation.phase_config_file,65536)).bytes.toString("utf8"));
    if(record(review)&&typeof review.registered_project_file==="string") {
      requireThat(record(phase)&&review.run_id===phase.run_id&&review.baseline_sha===phase.baseline_sha&&
        review.candidate_sha===phase.candidate_sha,
        "PHASE_WORKER_APPROVED_PROJECT_SCOPE_MISMATCH");
      const project=JSON.parse((await read(review.registered_project_file,32768)).bytes.toString("utf8")) as RegisteredReviewProject;
      requireThat(project?.repository?.kind==="LOCAL_REGISTERED_GIT"&&project.business_pack?.pack_id==="saas-support"&&
        project.tenant_id===review.tenant_id,"PHASE_WORKER_REGISTERED_SAAS_PROJECT_REQUIRED");
      registeredProject=new ProjectReviewAdmission(project).profile;
    }
  }
  requireThat(record(phase)&&phase.schema_version===1&&typeof phase.run_id==="string"&&typeof c.permit_id==="string"&&
    [phase.baseline_sha,phase.candidate_sha].every(v=>typeof v==="string"&&/^[a-f0-9]{40}$/.test(v))&&
    (ml?typeof phase.registered_project_file==="string"&&typeof phase.permit_dsn_file==="string":
      Array.isArray(phase.source_reader_configs)&&phase.source_reader_configs.length<=4),"PHASE_WORKER_PHASE_CONFIG_INVALID");
  const p=phase as Json;
  phaseResultRunId(String(p.run_id),String(c.permit_id));
  const dsn=await read(p.runtime_dsn_file,16384),databaseUrl=dsn.bytes.toString("utf8").trim();assertLocalDatabase(databaseUrl);
  let permitReaderDsnFile:string|undefined;
  if(hasSaasReader) {
    // 原许可仍按原配置核对。取证角色不读取实验写连接，也不能借用 Runtime 的写连接。
    const reader=String(c.permit_reader_dsn_file);
    requireThat(typeof p.experiment_dsn_file==="string"&&reader!==path.resolve(p.experiment_dsn_file)&&reader!==dsn.absolute,
      "PHASE_WORKER_SAAS_DISTINCT_READER_REQUIRED");
    const file=await read(reader,16384);
    assertLocalDatabase(file.bytes.toString("utf8").trim());
    permitReaderDsnFile=file.absolute;
  }
  const sourcePaths:string[]=[];
  if(ml) {
    const permitDsn=await read(p.permit_dsn_file,16384);assertLocalDatabase(permitDsn.bytes.toString("utf8").trim());
    const project=JSON.parse((await read(p.registered_project_file,32768)).bytes.toString("utf8")) as RegisteredReviewProject;
    // 本机 ML 许可只消费已登记本地项目；GitHub PR 必须另经安装身份和当前修订的准入。
    requireThat(project?.repository?.kind==="LOCAL_REGISTERED_GIT"&&project.business_pack?.pack_id==="ml-inference"&&
      (!invalidImage||project.business_pack.revision==="local-advisory.v2")&&
      (!capacity||project.business_pack.revision==="local-queue-capacity.v1"),
      "PHASE_WORKER_REGISTERED_ML_PROJECT_REQUIRED");
    registeredProject=new ProjectReviewAdmission(project).profile;
  } else {
    for(const name of p.source_reader_configs as unknown[])sourcePaths.push((await read(name,65536)).absolute);
  }
  const installationDigest=digest([...frozen].map(([filename,meta])=>({filename,...meta})).sort((a,b)=>a.filename.localeCompare(b.filename)));
  return {databaseUrl,phaseConfigFile:phaseFile.absolute,parentRunId:String(p.run_id),permitId:String(c.permit_id),
    baselineSha:String(p.baseline_sha),candidateSha:String(p.candidate_sha),model,limits,installationDigest,
    ...(permitReaderDsnFile?{permitReaderDsnFile}:{}),
    ...(recovery?{recoveryCallId:String(c.recovery_call_id)}:{}),
    ...(sourcePaths.length?{sourceReader:SourceReaderSet.fromFiles(sourcePaths)}:{}),
    ...(approved?{nativeResultProtocol:scopedSaas??"saas-qa-approved-v1" as const}:{}),
    ...(intake||settlementSource||scopedSaas||invalidImage||leaseClosure||capacity?{intakePolicy:c.intake_policy as RuntimeConfig["phaseResultIntake"]}:{}),
    ...(leaseClosure||capacity?{closurePolicy:capacity?"NATIVE_QUEUE_CAPACITY_PRESERVATION_V1" as const:"NATIVE_LEASE_PRESERVATION_V1" as const}:{}),
    ...(revisedMl?{reviewProfile:mlSettlementFindingReviewProfile}:scopedSaas?{reviewProfile:scopedSaas}:{}),
    ...(registeredProject?{registeredProject}:{}),
    ...(ml?{nativeResultProtocol:invalidImage?mlInvalidImageResultProfile:
      capacity?mlQueueCapacityResultProfile:settlementSource?"ml-lease-settlement-v1" as const:"ml-lease-v1" as const}:{}),
    async assertInstallation(){
      for(const [name,meta] of frozen){
        const bytes=await readPhasePrivateFile(name,meta.limit);
        requireThat(createHash("sha256").update(bytes).digest("hex")===meta.sha256,"PHASE_WORKER_INSTALLATION_CHANGED");
      }
    }};
}
