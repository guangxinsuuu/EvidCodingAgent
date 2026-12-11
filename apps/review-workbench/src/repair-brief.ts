import pg from "pg";
import {assessPhaseFinding,digest,isSaasAdmissionProfile,ProjectReviewAdmission,validateBundle,
  type Json,type PhaseResultReviewBundle,type RegisteredReviewProject,type RunState} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import type {PhaseResultWorkerInput} from "./phase-result-worker.js";
import {assemblePhaseResultTask,phaseResultRunId} from "./phase-result-task.js";
import {LocalPhaseResultPort,readPhasePrivateFile,RegisteredPhaseResults} from "./phase-result-mcp.js";
import {loadLocalPhasePlanReviewSource} from "./phase-plan-source.js";
import {PhasePlanReviewStore} from "./phase-plan-reviews.js";
import {buildInvalidImageRepairContext,buildSaasAdmissionRepairContext,usesVerifiedRepairBehavior,type ScopedRepairBehavior} from "./repair-behavior-context.js";

interface SavedRun {id:string;bundle:unknown;bundle_digest:string;state:RunState}
interface FindingOperation {id:string;status:string;proposal:Json;result:Json}
function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}
const findingId=/^finding:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;

/** 私有修复安装配置指定项目。exportPhaseRepairBrief 每次重建时核对业务包、Git 范围和原 QA 租户。 */
export async function readLocalRepairProject(filename:string):Promise<RegisteredReviewProject> {
  return JSON.parse((await readPhasePrivateFile(filename,32768)).toString("utf8")) as RegisteredReviewProject;
}

/** 以原 QA 决定约束 SaaS 修复范围。历史 Run 还依赖它确认租户。旧 QA 不充当修复批准。 */
async function checkSaasRepairAuthority(input:PhaseResultWorkerInput,project:ProjectReviewAdmission) {
  const settings=JSON.parse((await readPhasePrivateFile(input.phaseConfigFile,65536)).toString("utf8")) as {
    schema_version:number;review_config_file:string;workbench_dsn_file:string;review_id:string;expected_draft_digest:string};
  requireThat(settings?.schema_version===1&&[settings.review_config_file,settings.workbench_dsn_file,
    settings.review_id,settings.expected_draft_digest].every(value=>typeof value==="string"&&value.length>0),"REPAIR_BRIEF_SAAS_AUTHORITY_REQUIRED");
  const source=await loadLocalPhasePlanReviewSource(settings.review_config_file);
  requireThat(project.profile.tenant_id===source.tenant_id,"REPAIR_BRIEF_SAAS_TENANT_MISMATCH");
  const url=(await readPhasePrivateFile(settings.workbench_dsn_file,16_384)).toString("utf8").trim();
  assertLocalDatabase(url);
  const pool=new pg.Pool({connectionString:url,max:2,connectionTimeoutMillis:3500,statement_timeout:5000});
  try {
    const history=await new PhasePlanReviewStore(pool).readApprovalHistory(source,settings.review_id,settings.expected_draft_digest);
    const plan=history.binding.draft as {run_id:string;baseline_sha:string;candidate_sha:string;plan?:Json}|undefined;
    requireThat(history.handoff_scope==="HISTORICAL_OWNED_RESULTS_ONLY"&&plan?.run_id===input.parentRunId&&
      plan.baseline_sha===input.baselineSha&&plan.candidate_sha===input.candidateSha&&plan.plan?.requirement_ref==="R6",
      "REPAIR_BRIEF_SAAS_APPROVAL_SCOPE_CHANGED");
  } finally {await pool.end();}
}

/** 同一只读 PG 截面固定原审查、原始 Finding 动作及已消费提案。 */
async function readRepairBasis(input:PhaseResultWorkerInput) {
  const runId=phaseResultRunId(input.parentRunId,input.permitId,input.reviewProfile);
  const client=new pg.Client({connectionString:input.databaseUrl,connectionTimeoutMillis:3500,
    statement_timeout:4000,query_timeout:4500,application_name:"egap_repair_brief_readonly"});
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const rows=(await client.query<SavedRun>("SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=ANY($1::uuid[])",
      [[input.parentRunId,runId]])).rows;
    const run=rows.find(row=>row.id===runId),parent=rows.find(row=>row.id===input.parentRunId);
    requireThat(run&&parent,"REPAIR_BRIEF_REVIEW_NOT_FOUND");
    const operationId=findingId.exec(run.state.review_cycle?.registered_finding_ref??"")?.[1];
    requireThat(operationId&&run.state.run_id===runId&&run.state.status==="STOPPED"&&
      run.state.stop_reason==="SCOPED_FINDING_REGISTERED","REPAIR_BRIEF_REGISTERED_FINDING_REQUIRED");
    const operation=(await client.query<FindingOperation>("SELECT id,status,proposal,result FROM verify_runtime.operations "+
      "WHERE run_id=$1 AND id=$2",[runId,operationId])).rows[0];
    requireThat(operation?.status==="COMPLETED"&&operation.proposal.action_kind==="REPORT_FINDING"&&
      operation.result?.status==="SCOPED_FINDING_REGISTERED_FOR_REVIEW"&&operation.result.repair_authorized===false&&
      operation.result.release_authorized===false,"REPAIR_BRIEF_FINDING_OPERATION_MISMATCH");
    const call=(await client.query<{proposal:Json}>("SELECT proposal FROM verify_runtime.calls WHERE run_id=$1 "+
      "AND status='COMPLETED' AND applied AND proposal->>'proposal_id'=$2 LIMIT 2",
      [runId,operation.proposal.proposal_id])).rows;
    requireThat(call.length===1&&digest(call[0]?.proposal)===digest(operation.proposal),"REPAIR_BRIEF_ORIGINAL_PROPOSAL_REQUIRED");
    await client.query("COMMIT");
    return {run,parent,operation};
  } finally {
    await client.end();
  }
}

/**
 * 本机操作员 → 原 Finding 账本 → 原许可和 QA 读取授权 → 修复任务草案。
 * 原受信包若不能逐字义重建就停止。文件范围来自本次已验证差异，授权者仍须另行
 * 裁定实际可写路径与预算。此入口只读 PG 和原件，不启动 Codex、创建分支或推进发布。
 */
export async function exportPhaseRepairBrief(input:PhaseResultWorkerInput,approvedAdapter?:string,saasRepairProject?:RegisteredReviewProject) {
  const protocol=input.nativeResultProtocol;
  const settlement=protocol==="ml-lease-settlement-v1",invalidImage=protocol==="ml-invalid-image-v1";
  // 首次审查和有界补评都能登记同一类型的独立 R6 Finding。修复读取实际登记的那一个 Run。
  const saas=isSaasAdmissionProfile(protocol)&&input.reviewProfile===protocol;
  const profile=input.registeredProject??(saas?saasRepairProject:undefined);
  requireThat((protocol==="ml-lease-v1"||settlement||invalidImage||saas)&&profile&&(!saasRepairProject||saas),
    "REPAIR_BRIEF_REGISTERED_LOCAL_PROJECT_REQUIRED");
  requireThat(!saasRepairProject||digest(profile)===digest(saasRepairProject),"REPAIR_BRIEF_REVIEW_SCOPE_CHANGED");
  await input.assertInstallation();
  const project=new ProjectReviewAdmission(profile);
  const {run,parent,operation}=await readRepairBasis(input);
  const parentBundle=validateBundle(parent.bundle),bundle=validateBundle(run.bundle) as PhaseResultReviewBundle;
  const source=project.profile.repository;
  requireThat(source.kind==="LOCAL_REGISTERED_GIT"&&digest(parentBundle)===parent.bundle_digest&&
    digest(bundle)===run.bundle_digest&&bundle.phase_result_source?.parent_run_id===parent.id,"REPAIR_BRIEF_REVIEW_SCOPE_CHANGED");
  const historicalSaas=saas&&!input.registeredProject;
  if(saas) {
    requireThat(project.profile.product_id==="evid-support"&&(parent.state.status==="STOPPED"||
      parent.state.status==="PLANNED"&&parent.state.stop_reason==="SCOPED_PLAN_ACCEPTED"),"REPAIR_BRIEF_REVIEW_SCOPE_CHANGED");
    await checkSaasRepairAuthority(input,project);
  } else requireThat(parent.state.status==="PLANNED"&&parent.state.stop_reason==="SCOPED_PLAN_ACCEPTED",
    "REPAIR_BRIEF_REVIEW_SCOPE_CHANGED");
  // 旧归档经原 QA 绑定恢复；当前 Run 及结果各自已有项目身份时须验证两个原绑定。
  for(const saved of [parent,run]) {
    requireThat(historicalSaas?!saved.state.project_scope_sha256&&!saved.state.review_task:
      saved.state.project_scope_sha256===project.scopeDigest&&
      saved.state.identities?.registered_review_profile_sha256===project.profileDigest,"REPAIR_BRIEF_REVIEW_SCOPE_CHANGED");
  }
  const prior=historicalSaas?project.freezeTask(parentBundle,source):project.admit(parentBundle,parent.state.review_task);
  const followUp=historicalSaas?project.freezeTask(bundle,source):project.admit(bundle,run.state.review_task);
  requireThat(digest(prior.source)===digest(followUp.source),"REPAIR_BRIEF_REVIEW_SOURCE_CHANGED");
  const port=new LocalPhaseResultPort(input.nativeResultProtocol,input.permitReaderDsnFile);
  const grant=await port.bindCurrent({review_run_id:run.id,parent_run_id:parent.id,permit_id:input.permitId,config_file:input.phaseConfigFile,
    baseline_sha:input.baselineSha,candidate_sha:input.candidateSha,parent_bundle_digest:parent.bundle_digest,
    // 恢复审查的原模型调用是任务身份的一部分，修复交接必须逐字重建后才信任 Finding。
    ...(input.recoveryCallId?{recovery_call_id:input.recoveryCallId}:{}),
    ...(input.reviewProfile?{review_profile:input.reviewProfile}:{})});
  const registry=new RegisteredPhaseResults(port);
  registry.register(grant);
  const reconstructed=await assemblePhaseResultTask(parentBundle,grant,registry);
  requireThat(digest(reconstructed)===run.bundle_digest,"REPAIR_BRIEF_ORIGINALS_CHANGED");

  const assessment=assessPhaseFinding(reconstructed,run.state);
  const finding=operation.result.finding as Json|undefined;
  const payload=operation.proposal.payload as Json|undefined;
  requireThat(assessment.status==="SCOPED_FAILURE_SUPPORTED"&&assessment.basis&&
    finding?.ref==="finding:"+operation.id&&finding.ref===run.state.review_cycle?.registered_finding_ref&&
    payload?.basis_ref===assessment.basis.ref&&digest(finding.basis)===digest(assessment.basis),
    "REPAIR_BRIEF_FINDING_BASIS_CHANGED");
  const basis=assessment.basis,product=bundle.product_binding;
  const witness=basis.independent_settlement_witness as Json|undefined;
  const admission=basis.independent_admission_witness as Json|undefined;
  // 各复验器按原结果协议选择反例和对照。缺席的历史字段继续保留原序列化身份。
  requireThat(settlement===Boolean(witness)&&(!witness||typeof witness.witness_digest==="string")&&
    saas===Boolean(admission)&&(!admission||typeof admission.witness_digest==="string")&&
    basis.requirement_ref===(saas?"R6":invalidImage?"ML.INVALID_IMAGE":"ML.JOB_RECOVERY"),"REPAIR_BRIEF_FINDING_PROTOCOL_CHANGED");
  const diff=bundle.materials.filter(item=>item.kind==="UNTRUSTED_DIFF"&&basis.evidence_material_refs.includes(item.material_ref));
  requireThat(product&&diff.length===1,"REPAIR_BRIEF_EXACT_DIFF_REQUIRED");
  const changed=bundle.changes.find(row=>row.diff_material_ref===diff[0]!.material_ref);
  const candidate=bundle.materials.find(item=>item.kind==="CANDIDATE_SOURCE"&&item.material_ref===changed?.candidate_material_ref);
  requireThat(candidate?.git_commit===bundle.candidate_sha&&typeof candidate.source_path==="string"&&
    candidate.source_path===diff[0]!.source_path&&candidate.path===changed?.path,"REPAIR_BRIEF_SOURCE_SCOPE_CHANGED");
  await input.assertInstallation();
  const origin:{source_result_protocol?:"ml-lease-settlement-v1"|"ml-invalid-image-v1"|"saas-reevaluation-admission-v1"|"saas-post-reevaluation-replay-v1";
    settlement_witness_digest?:string;admission_witness_digest?:string}=
    settlement?{source_result_protocol:protocol,settlement_witness_digest:String(witness!.witness_digest)}:
      invalidImage?{source_result_protocol:protocol}:saas?{source_result_protocol:"saas-reevaluation-admission-v1",
        admission_witness_digest:String(admission!.witness_digest)}:{};
  const context:{behavior_context?:ScopedRepairBehavior}={};
  if(usesVerifiedRepairBehavior(approvedAdapter)) {
    requireThat(invalidImage||saas,"REPAIR_BRIEF_BEHAVIOR_PROFILE_UNSUPPORTED");
    context.behavior_context=admission?buildSaasAdmissionRepairContext(reconstructed,basis.evidence_material_refs,admission):
      buildInvalidImageRepairContext(reconstructed,basis.evidence_material_refs,grant.evidence_digest);
  }
  const body={
    schema_version:1,kind:"PROPOSED_REPAIR_BRIEF",authority:"LOCAL_SCOPED_VERIFICATION",
    review_run_id:run.id,original_plan_run_id:parent.id,review_bundle_digest:run.bundle_digest,
    project:{tenant_id:project.profile.tenant_id,project_id:project.profile.project_id,
      profile_digest:project.profileDigest,business_pack:prior.business_pack},
    source:{product_id:product.product_id,repository:product.repository_url,baseline:product.baseline,candidate:product.candidate},
    finding:{ref:finding.ref,basis_ref:basis.ref,basis_digest:basis.digest,requirement_ref:basis.requirement_ref,
      obligation_ref:basis.obligation_ref,observed:basis.actual,root_cause:"NOT_ESTABLISHED"},
    proposed_source_paths:[{path:candidate.source_path,candidate_sha256:candidate.sha256,
      diff_material_ref:diff[0]!.material_ref,diff_sha256:diff[0]!.sha256}],
    recheck:{original_plan_binding_digest:grant.plan_binding_digest,observation_field:basis.observation_field,
      expected_value:basis.expected_value,main_case:basis.main_case,control_case:basis.control_case,
      acceptance_assertion:basis.assertion,evidence_digest:grant.evidence_digest,
      ...origin,
      ...context,
      materials:bundle.materials.filter(item=>basis.evidence_material_refs.includes(item.material_ref))
        .map(item=>({material_ref:item.material_ref,sha256:item.sha256})),
      requires_new_candidate_and_independent_run:true},
    authorization_status:"PENDING_REVIEW",repair_authorized:false,release_authorized:false,
  } as const;
  const fingerprint=digest(body);
  return {...body,brief_ref:"repair-brief:"+fingerprint,brief_digest:fingerprint};
}

export type PhaseRepairBrief=Awaited<ReturnType<typeof exportPhaseRepairBrief>>;
