import {createHash} from "node:crypto";
import {spawn} from "node:child_process";
import {constants} from "node:fs";
import {open,realpath} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {isSaasAdmissionProfile,isSaasPhaseResultReviewProfile,mlInvalidImageResultProfile,mlQueueCapacityResultProfile,mlSettlementFindingReviewProfile,
  saasAdmissionRecoveryProfile,saasWordingReviewProfile,type PhaseResultReviewProfile} from "@egap/verify-runtime/review-inputs";
import {createBoundedReadMcpServer,McpArchiveReader,type ArchiveRead,type ArchiveReadResult,type BoundedReadRegistry} from "./evidence-mcp.js";

type Json=Record<string,unknown>;
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
const hash=(value:unknown):value is string=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const uuid=(value:unknown):value is string=>typeof value==="string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const record=(value:unknown):value is Json=>value!==null && typeof value==="object" && !Array.isArray(value);
const requireThat=(condition:unknown,code:string):void=>{if(!condition)throw new Error(code);};

/**
 * 对已重验的原生四格观测计算明确维度的对照关系。旧 Runner 的原回执保留原值和摘要，
 * 新投影单独附在结果材料中。布尔观察缺失时保持不完整，不填成 false。
 */
function phaseControlComparison(plan:Json,comparison:Json) {
  const expected=plan.phase_control_forecast;
  if(expected===undefined)return;
  const relation=(value:unknown)=>value==="SAME"||value==="DIFFERENT";
  requireThat(record(expected)&&expected.schema_version===1&&plan.observation_field==="new_job_created"&&
    [expected.baseline,expected.candidate,expected.control_across_versions].every(relation)&&
    expected.candidate===plan.control_relation,"PHASE_RESULT_CONTROL_FORECAST_INVALID");
  const forecast=expected as Json;
  const paired=record(comparison.actual)?comparison.actual:{};
  const b=record(paired.baseline)?paired.baseline:{},c=record(paired.candidate)?paired.candidate:{};
  if(comparison.status!=="OBSERVED_PAIR"||![b.main,b.control,c.main,c.control].every(value=>typeof value==="boolean"))
    return {schema_version:1,status:"INCOMPLETE_PAIR",within_versions:null,control_across_versions:null};
  const measure=(left:unknown,right:unknown,prediction:unknown)=>{
    const actual=left===right?"SAME":"DIFFERENT";
    return {expected:prediction,actual,matches:actual===prediction};
  };
  return {schema_version:1,status:"OBSERVED_PAIR",
    within_versions:{baseline:measure(b.main,b.control,forecast.baseline),candidate:measure(c.main,c.control,forecast.candidate)},
    control_across_versions:measure(b.control,c.control,forecast.control_across_versions)};
}

/** 同一描述符检查类型/权限并有界读取，拒绝软链接与 FIFO；不打印私有路径。 */
export async function readPhasePrivateFile(filename:string,limit:number):Promise<Buffer> {
  requireThat(path.isAbsolute(filename) && await realpath(filename)===filename,"PHASE_RESULT_PRIVATE_PATH_INVALID");
  const file=await open(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const info=await file.stat();
    requireThat(info.isFile() && !(info.mode&0o077) && info.size<=limit,"PHASE_RESULT_PRIVATE_FILE_REQUIRED");
    const buffer=Buffer.alloc(limit+1);let size=0;
    while(size<buffer.length) {
      const part=await file.read(buffer,size,buffer.length-size,size);
      if(!part.bytesRead)break;
      size+=part.bytesRead;
    }
    requireThat(size<=limit,"PHASE_RESULT_PRIVATE_FILE_LIMIT");
    return buffer.subarray(0,size);
  } finally {await file.close();}
}

/** 只由受信 Worker 注册；HTTP/MCP 没有 register，也不接受路径、凭据或新候选。 */
export interface PhaseResultGrant {
  review_run_id:string; parent_run_id:string; permit_id:string; config_file:string;
  baseline_sha:string; candidate_sha:string; plan_binding_digest:string;
  permit_binding_digest:string; evidence_digest:string; parent_bundle_digest:string;
  review_profile?:PhaseResultReviewProfile;
  recovery_call_id?:string;
}
export interface FreshPhaseResultPort {readFresh(grant:Readonly<PhaseResultGrant>):Promise<unknown>}
export type PhaseResultParent = Omit<PhaseResultGrant,"plan_binding_digest"|"permit_binding_digest"|"evidence_digest">;
/** 仅供受信启动器发现已完成原件的摘要；MCP 不暴露此入口。 */
export interface PhaseResultBootstrapPort extends FreshPhaseResultPort {bindCurrent(parent:PhaseResultParent):Promise<PhaseResultGrant>}
type MlPhaseResultProtocol="ml-lease-v1"|"ml-lease-settlement-v1"|typeof mlInvalidImageResultProfile|typeof mlQueueCapacityResultProfile;
export type NativePhaseResultProtocol="saas-phase-v1"|"saas-qa-approved-v1"|MlPhaseResultProtocol|PhaseResultReviewProfile;
export const isMlPhaseResultProtocol=(protocol:unknown):protocol is MlPhaseResultProtocol=>
  protocol==="ml-lease-v1"||protocol==="ml-lease-settlement-v1"||protocol===mlInvalidImageResultProfile||protocol===mlQueueCapacityResultProfile;
export interface PhaseResultMaterial {material_ref:string;kind:"CURRENT_PHASE_RESULT";title:string;sha256:string;content:string;
  provenance:{parent_run_id:string;parent_bundle_digest:string;permit_id:string;permit_binding_digest:string;plan_binding_digest:string;
    baseline_sha:string;candidate_sha:string;evidence_digest:string}}

/**
 * 固定 CLI 是受信端口：重读实时账本、来源 ACL 和原 QA。它不能接受工具自报结果。
 * 私有配置只通过 argv 路径传入；无 shell，不把连接串/源码/模型正文送到日志。
 * 超时终止本次拥有的进程组，不自动重跑；调用者保留 UNKNOWN/失败语义。
 */
export class LocalPhaseResultPort implements PhaseResultBootstrapPort {
  private readonly root=fileURLToPath(new URL("../../../",import.meta.url));
  constructor(private readonly protocol:NativePhaseResultProtocol="saas-phase-v1",private readonly permitReaderDsnFile?:string) {
    requireThat(!permitReaderDsnFile||path.isAbsolute(permitReaderDsnFile)&&
      (protocol==="saas-qa-approved-v1"||isSaasPhaseResultReviewProfile(protocol)),"PHASE_RESULT_SAAS_READER_SCOPE_MISMATCH");
  }
  async bindCurrent(parent:PhaseResultParent):Promise<PhaseResultGrant> {
    const original=await this.readOriginal(parent),evidence=original.evidence;
    requireThat(record(evidence) && evidence.run_id===parent.parent_run_id && evidence.permit_id===parent.permit_id &&
      evidence.parent_bundle_digest===parent.parent_bundle_digest && evidence.baseline_sha===parent.baseline_sha &&
      evidence.candidate_sha===parent.candidate_sha && hash(evidence.plan_binding_digest) &&
      hash(evidence.permit_binding_digest),"PHASE_RESULT_BOOTSTRAP_BINDING_MISMATCH");
    return {...parent,plan_binding_digest:String((evidence as Json).plan_binding_digest),
      permit_binding_digest:String((evidence as Json).permit_binding_digest),evidence_digest:String(original.evidence_digest)};
  }
  async readFresh(grant:Readonly<PhaseResultGrant>):Promise<unknown> {
    const original=await this.readOriginal(grant);
    requireThat(original.evidence_digest===grant.evidence_digest,"PHASE_RESULT_READER_BINDING_MISMATCH");
    return original;
  }
  private async readOriginal(grant:Readonly<PhaseResultParent>):Promise<Json> {
    const root=await realpath(this.root), config=grant.config_file;
    await readPhasePrivateFile(config,65536);
    // 协议仅由可信 Worker 的安装配置选择。模型、MCP 和候选均不能注入命令或环境变量。
    const settlement=this.protocol==="ml-lease-settlement-v1";
    const invalidImage=this.protocol===mlInvalidImageResultProfile;
    const capacity=this.protocol===mlQueueCapacityResultProfile;
    const ml=isMlPhaseResultProtocol(this.protocol);
    const scopedSaas=isSaasPhaseResultReviewProfile(this.protocol);
    const wording=this.protocol===saasWordingReviewProfile;
    requireThat(!scopedSaas&&!isSaasPhaseResultReviewProfile(grant.review_profile)||this.protocol===grant.review_profile,
      "PHASE_RESULT_REVIEW_PROFILE_MISMATCH");
    requireThat(grant.review_profile!==mlSettlementFindingReviewProfile||settlement,"PHASE_RESULT_REVIEW_PROFILE_MISMATCH");
    const qaApproved=this.protocol==="saas-qa-approved-v1";
    const command=path.join(root,ml||this.permitReaderDsnFile?
      "tools/product-boundary/.venv/bin/python":"services/genai-support-sut/.venv/bin/python");
    const args=ml ? [path.join(root,"tools/ml-inference",invalidImage?"invalid_image_result_handoff.py":
      capacity?"queue_capacity_result_handoff.py":settlement?"lease_settlement_witness.py":"lease_result_handoff.py"),
      "--config",config,"--permit-id",grant.permit_id,...(settlement?["--phase-source"]:[])] :
      scopedSaas?[path.join(root,"tools/platform-boundary",wording?"saas_wording_originals.py":"saas_reevaluation_admission.py"),
        "--config",config,"--permit-id",grant.permit_id,"--phase-source"] :
        [path.join(root,"tools/platform-boundary",qaApproved?"saas_transition_witness.py":"phase_review.py"),
          qaApproved?"--paired-originals":"results","--config",config,"--permit-id",grant.permit_id];
    if(this.permitReaderDsnFile)args.push("--permit-reader-dsn-file",this.permitReaderDsnFile);
    const limit=ml||scopedSaas?512_000:16_384;
    const raw=await new Promise<string>((resolve,reject)=>{
      const child=spawn(command,args,{cwd:root,detached:true,stdio:["ignore","pipe","ignore"],env:{
        PATH:process.env.PATH,LANG:process.env.LANG ?? "en_US.UTF-8",PYTHONNOUSERSITE:"1",PYTHONDONTWRITEBYTECODE:"1"}});
      let bytes=0,finished=false;const chunks:Buffer[]=[];
      const kill=()=>{if(child.pid) {try{process.kill(-child.pid,"SIGKILL");}catch{/* 已退出的自有组无需再次清理。 */}}};
      const fail=(code:string)=>{if(finished)return;finished=true;clearTimeout(timer);kill();reject(new Error(code));};
      const timer=setTimeout(()=>fail("PHASE_RESULT_READ_TIMEOUT"),20_000);
      child.on("error",()=>fail("PHASE_RESULT_READER_UNAVAILABLE"));
      child.stdout.on("data",(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>limit)fail("PHASE_RESULT_READER_RESPONSE_LIMIT");else chunks.push(chunk);});
      child.on("close",code=>{if(finished)return;finished=true;clearTimeout(timer);
        if(code===0)resolve(Buffer.concat(chunks).toString("utf8"));else reject(new Error("PHASE_RESULT_REVALIDATION_FAILED"));});
    });
    let summary:Json;
    try {summary=JSON.parse(raw);}catch{throw new Error("PHASE_RESULT_READER_PROTOCOL_INVALID");}
    if(ml) {
      // ML 直接通过子进程私有管道交付原 PG/HTTP/Redis 重验结果，避免重复落盘。
      // 账本摘要来自原规范，JS 不重新定义数字序列化；后续每个投影按具体字节另建摘要。
      const expectedProfile=settlement?"ml-lease-v1":this.protocol;
      requireThat(record(summary)&&summary.status==="PHASE_RESULT_HANDOFF_READY"&&hash(summary.evidence_digest)&&
        record(summary.evidence)&&summary.evidence.result_profile===expectedProfile&&
        settlement===Object.hasOwn(summary.evidence,"settlement_review")&&
        summary.evidence.run_id===grant.parent_run_id,"PHASE_RESULT_READER_BINDING_MISMATCH");
      return summary;
    }
    if(scopedSaas) {
      requireThat(record(summary)&&summary.status==="PHASE_RESULT_HANDOFF_READY"&&hash(summary.evidence_digest)&&
        record(summary.evidence)&&record(summary.evidence[wording?"wording_review":"transition_review"])&&
        summary.evidence.run_id===grant.parent_run_id,
        "PHASE_RESULT_READER_BINDING_MISMATCH");
      this.assertQaApproval(summary);
      return summary;
    }
    requireThat(record(summary) && summary.status==="PHASE_RESULT_HANDOFF_READY" && summary.run_id===grant.parent_run_id &&
      hash(summary.evidence_digest) && hash(summary.output_sha256) && typeof summary.output==="string" &&
      /^artifacts\/phase-review-executions\/[a-f0-9]{32}\/paired-result\.private\.json$/.test(summary.output),"PHASE_RESULT_READER_BINDING_MISMATCH");
    const filename=path.join(root,String(summary.output));
    // Python 原规范摘要不能由 JS 的 locale 排序重新定义。CLI 已在原账本重验
    // result_digest；这里复核同一个导出身份，随后材料摘要覆盖实际 TS 投影字节。
    const bytes=await readPhasePrivateFile(filename,2_000_000);
    requireThat(createHash("sha256").update(bytes).digest("hex")===summary.output_sha256,"PHASE_RESULT_ORIGINAL_BYTES_CHANGED");
    const value:unknown=JSON.parse(bytes.toString("utf8"));
    requireThat(record(value) && value.evidence_digest===summary.evidence_digest,"PHASE_RESULT_READER_BINDING_MISMATCH");
    if(qaApproved)this.assertQaApproval(value as Json);
    return value as Json;
  }
  private assertQaApproval(doc:Json):void {
    const body=doc.evidence;
    requireThat(doc.plan_approval_authority==="LOCAL_QA_REVIEWED_SCOPED_PHASE"&&record(body)&&record(body.plan_approval)&&
      body.plan_approval.authority===doc.plan_approval_authority&&hash(body.plan_approval.review_id)&&
      uuid(body.plan_approval.decision_command_id)&&hash(body.plan_approval.draft_binding_digest),"PHASE_RESULT_QA_PLAN_APPROVAL_REQUIRED");
  }
}

/**
 * 先核准补充调查的授权和候选，再把双方已脱敏的阶段关系附到各自的 QA 材料。
 * 完整文本留在原件权限域。关联核对不能写入验收断言、语义裁决或候选覆盖。
 */
function checkedWordingReview(evidence:Json,grant:Readonly<PhaseResultGrant>) {
  const wording=evidence.wording_review;
  if(grant.review_profile!==saasWordingReviewProfile)return;
  if(!record(wording)||wording.schema_version!==1||wording.status!=="SAAS_WORDING_ORIGINALS_AUDITED"||
    wording.run_id!==grant.parent_run_id||wording.permit_id!==grant.permit_id||
    !hash(wording.paired_evidence_digest)||!hash(wording.wording_evidence_digest)||
    wording.semantic_verdict!=="NOT_EVALUATED"||!Array.isArray(wording.current_candidate_coverage)||
    wording.current_candidate_coverage.length||wording.business_reexecuted!==false||
    wording.final_eligible!==false||wording.release_authorized!==false||!record(wording.sides))
    throw new Error("PHASE_RESULT_WORDING_SCOPE_MISMATCH");
  const plan=evidence.plan as Json,qa=evidence.qa_follow_up as Record<string,Json>;
  const cases=[plan.main_case,plan.control_case];
  requireThat(cases.every(label=>typeof label==="string"&&label.length>0)&&cases[0]!==cases[1],"PHASE_RESULT_WORDING_SCOPE_MISMATCH");
  const sides=new Map<string,Json>();
  for(const side of ["baseline","candidate"] as const) {
    const summary=wording.sides[side];
    const trials=record(summary)&&Array.isArray(summary.cases)?summary.cases:[];
    if(!record(summary)||summary.candidate_sha!==grant[side==="baseline"?"baseline_sha":"candidate_sha"]||
      summary.independent_qa!==qa[side]?.original_ref||trials.length!==2||
      !cases.every(label=>trials.filter(row=>record(row)&&row.case===label).length===1))
      throw new Error("PHASE_RESULT_WORDING_SCOPE_MISMATCH");
    sides.set(side,summary);
  }
  return {comparison:{status:wording.status,paired_evidence_digest:wording.paired_evidence_digest,
    wording_evidence_digest:wording.wording_evidence_digest,semantic_verdict:wording.semantic_verdict},sides};
}

/** 来源身份与权限重新核验后才生成工具材料；不把上一次成功缓存当作当前授权。 */
export class RegisteredPhaseResults implements BoundedReadRegistry {
  private readonly grants=new Map<string,Readonly<PhaseResultGrant>>();
  constructor(private readonly port:FreshPhaseResultPort) {}
  register(grant:PhaseResultGrant):void {
    const keys=["review_run_id","parent_run_id","permit_id","config_file","baseline_sha","candidate_sha",
      "plan_binding_digest","permit_binding_digest","evidence_digest","parent_bundle_digest"];
    if(isSaasPhaseResultReviewProfile(grant.review_profile)||grant.review_profile===mlSettlementFindingReviewProfile)keys.push("review_profile");
    const recovery=grant.review_profile===saasAdmissionRecoveryProfile;
    if(recovery)keys.push("recovery_call_id");
    requireThat(record(grant) && Object.keys(grant).length===keys.length && keys.every(key=>Object.hasOwn(grant,key)) &&
      (!recovery||uuid(grant.recovery_call_id))&&
      [grant.review_run_id,grant.parent_run_id,grant.permit_id].every(uuid) && grant.review_run_id!==grant.parent_run_id &&
      [grant.baseline_sha,grant.candidate_sha].every(v=>/^[a-f0-9]{40}$/.test(v)) &&
      [grant.plan_binding_digest,grant.permit_binding_digest,grant.evidence_digest,grant.parent_bundle_digest].every(hash) &&
      typeof grant.config_file==="string" && path.isAbsolute(grant.config_file),"PHASE_RESULT_GRANT_INVALID");
    const prior=this.grants.get(grant.review_run_id);
    requireThat(!prior || Object.keys(grant).every(key=>grant[key as keyof PhaseResultGrant]===prior[key as keyof PhaseResultGrant]),"PHASE_RESULT_GRANT_CONFLICT");
    this.grants.set(grant.review_run_id,Object.freeze({...grant}));
  }
  /** 受信任务装配器取完整快照；MCP 仍只发布目录和有界 READ，没有导入接口。 */
  async snapshot(runId:string,binding?:{recoveryCallId:string|undefined}):Promise<PhaseResultMaterial[]> {
    const grant=this.grants.get(runId);
    requireThat(grant,"PHASE_RESULT_SCOPE_DENIED");
    // 任务装配与交接必须复用登记的原调用；MCP READ 仍从已经登记的 Run 取授权。
    requireThat(!binding||binding.recoveryCallId===grant!.recovery_call_id,"PHASE_RESULT_RECOVERY_GRANT_CHANGED");
    const original=await this.port.readFresh(grant!);
    requireThat(record(original) && original.status==="PHASE_RESULT_HANDOFF_READY" &&
      original.evidence_digest===grant!.evidence_digest && original.original_qa_receipts_revalidated===true &&
      original.source_access==="REAUTHORIZED_FOR_THIS_READ_ONLY" && original.fresh_business_execution===false &&
      record(original.evidence),"PHASE_RESULT_FRESH_ORIGINAL_REQUIRED");
    // 恢复审查只消费已经关闭派发权限的一对原件，保证旁路恢复不参与业务执行。
    requireThat(grant!.review_profile!==saasAdmissionRecoveryProfile||
      (original as Json).execution_permission_current_status==="REVOKED","PHASE_RESULT_RECOVERY_PERMIT_NOT_REVOKED");
    const evidence=(original as Json).evidence as Json;
    requireThat(Object.hasOwn(evidence,"transition_review")===isSaasAdmissionProfile(grant!.review_profile),
      "PHASE_RESULT_REVIEW_PROFILE_MISMATCH");
    requireThat(Object.hasOwn(evidence,"wording_review")===(grant!.review_profile===saasWordingReviewProfile),
      "PHASE_RESULT_REVIEW_PROFILE_MISMATCH");
    requireThat(grant!.review_profile!==mlSettlementFindingReviewProfile||record(evidence.settlement_review),
      "PHASE_RESULT_REVIEW_PROFILE_MISMATCH");
    requireThat(evidence.schema_version===1 && evidence.kind==="PAIRED_PHASE_OBSERVATIONS" &&
      evidence.authority==="LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS" && evidence.run_id===grant!.parent_run_id &&
      evidence.parent_bundle_digest===grant!.parent_bundle_digest &&
      evidence.permit_id===grant!.permit_id && evidence.baseline_sha===grant!.baseline_sha && evidence.candidate_sha===grant!.candidate_sha &&
      evidence.plan_binding_digest===grant!.plan_binding_digest && evidence.permit_binding_digest===grant!.permit_binding_digest &&
      hash(evidence.qa_binding_digest) && evidence.business_reexecuted===false &&
      evidence.final_eligible===false && evidence.release_authorized===false && evidence.agent_coverage_updated===false &&
      record(evidence.sides) && record(evidence.comparison) && record(evidence.plan) && record(evidence.qa_follow_up),"PHASE_RESULT_SCOPE_MISMATCH");
    for(const side of ["baseline","candidate"] as const) {
      const result=(evidence.sides as Json)[side];
      requireThat(record(result) && result.schema_version===1 && result.status==="INDEPENDENT_PHASE_RESULT" &&
        result.run_id===grant!.parent_run_id && result.permit_id===grant!.permit_id && result.side===side &&
        result.candidate_sha===grant![side==="baseline" ? "baseline_sha" : "candidate_sha"] &&
        result.plan_binding_digest===grant!.plan_binding_digest && result.qa_binding_digest===evidence.qa_binding_digest &&
        ["PASS_SCOPED_DETERMINISTIC_CHECKS","FAIL","INCOMPLETE"].includes(String(result.scoped_result)) &&
        result.semantic_quality_status==="NOT_FULLY_EVALUATED" && result.business_reexecuted===false && result.agent_coverage_updated===false &&
        result.final_eligible===false && result.release_authorized===false &&
        record((evidence.qa_follow_up as Json)[side]),"PHASE_RESULT_SIDE_MISMATCH");
      const receipt=(result as Json).qa_receipt, followUp=(evidence.qa_follow_up as Json)[side] as Json;
      requireThat(record(receipt) && typeof receipt.attempt_id==="string" && /^[a-f0-9]{32}$/.test(receipt.attempt_id) &&
        hash(receipt.output_sha256) && followUp.original_ref==="qa:"+receipt.attempt_id && followUp.output_sha256===receipt.output_sha256 &&
        [followUp.findings,followUp.failed_checks,followUp.incomplete_cases].every(Array.isArray),"PHASE_RESULT_QA_ORIGINAL_MISMATCH");
    }
    const provenance={parent_run_id:grant!.parent_run_id,parent_bundle_digest:grant!.parent_bundle_digest,permit_id:grant!.permit_id,
      permit_binding_digest:grant!.permit_binding_digest,plan_binding_digest:grant!.plan_binding_digest,
      baseline_sha:grant!.baseline_sha,candidate_sha:grant!.candidate_sha,evidence_digest:grant!.evidence_digest};
    const controlComparison=phaseControlComparison(evidence.plan as Json,evidence.comparison as Json);
    const wording=checkedWordingReview(evidence,grant!);
    const qaFor=(side:"baseline"|"candidate")=>{
      const original=(evidence.qa_follow_up as Json)[side] as Json;
      return wording?{...original,wording_review:wording.sides.get(side)}:original;
    };
    const values:[string,string,unknown][]=[
      ["comparison","B/C 实际观察、业务断言与预测比较",{comparison:evidence.comparison,sides:evidence.sides,
        ...(evidence.plan_approval?{plan_approval:evidence.plan_approval}:{}),
        ...(evidence.settlement_review?{settlement_review:evidence.settlement_review}:{}),
        ...(evidence.transition_review?{transition_review:evidence.transition_review}:{}),
        ...(wording?{wording_review:wording.comparison}:{}),
        ...(controlComparison?{versioned_control_comparisons:controlComparison}:{}),
        ...(isMlPhaseResultProtocol(evidence.result_profile)?
          {result_profile:evidence.result_profile}:{}),
        final_eligible:false,release_authorized:false,scope:"SCOPED_OBSERVATIONS_NOT_FULL_BUSINESS_PASS"}],
      ["plan","原 Agent 计划及不变的业务断言",evidence.plan],
      ["baseline-qa","基线独立 QA 的问题与未完成项",qaFor("baseline")],
      ["candidate-qa","候选独立 QA 的问题与未完成项",qaFor("candidate")]];
    return values.map(([suffix,title,value])=>{const content=JSON.stringify(value,null,2);
      requireThat(Buffer.byteLength(content)<=300_000,"PHASE_RESULT_MATERIAL_LIMIT");
      return {material_ref:"phase-result:"+grant!.evidence_digest+":"+suffix,kind:"CURRENT_PHASE_RESULT",title,
        content,sha256:sha(content),provenance};});
  }
  async list(runId:string):Promise<object[]> {
    return (await this.snapshot(runId)).map(({content,...material})=>({...material,line_count:content.split("\n").length}));
  }
  async read(input:ArchiveRead):Promise<ArchiveReadResult> {
    const keys=["run_id","operation_id","material_ref","sha256","start_line","end_line"];
    requireThat(record(input) && Object.keys(input).length===keys.length && keys.every(k=>Object.hasOwn(input,k)) && uuid(input.run_id) &&
      uuid(input.operation_id) && typeof input.material_ref==="string" && hash(input.sha256) &&
      Number.isSafeInteger(input.start_line) && Number.isSafeInteger(input.end_line) && input.start_line>=1 &&
      input.end_line>=input.start_line && input.end_line-input.start_line<200,"PHASE_RESULT_READ_ARGUMENTS_INVALID");
    const material=(await this.snapshot(input.run_id)).find(m=>m.material_ref===input.material_ref && m.sha256===input.sha256);
    requireThat(material,"PHASE_RESULT_MATERIAL_DENIED");
    const lines=material!.content.split("\n");requireThat(input.end_line<=lines.length,"PHASE_RESULT_RANGE_INVALID");
    const content=lines.slice(input.start_line-1,input.end_line).join("\n");
    requireThat(Buffer.byteLength(content)<=16384,"PHASE_RESULT_RANGE_LIMIT");
    return {material_ref:material!.material_ref,sha256:material!.sha256,start_line:input.start_line,end_line:input.end_line,
      content,segment_sha256:sha(content)};
  }
}

export function createPhaseResultMcpServer(registry:RegisteredPhaseResults,token:string) {
  return createBoundedReadMcpServer(registry,token,"phase_result");
}
/** Runtime 后续接入用的固定工具适配器；模型只提供已登记材料引用与行范围。 */
export class McpPhaseResultReader extends McpArchiveReader {
  constructor(endpoint:string,token:string){super(endpoint,token,25_000,"phase.results.read");}
}
