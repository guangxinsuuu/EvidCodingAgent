import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {realpath} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {mlInvalidImageRecheckVerdict,saasR6RecheckVerdict,isRepairRecheckDiagnostic,isSaasRepairRecheck,isSaasRepairRecheckResult,
  type RepairRecheckProtocol} from "@egap/verify-runtime/review-inputs";
import {createBoundedReadMcpServer,McpArchiveReader,type ArchiveRead,type ArchiveReadResult,type BoundedReadRegistry} from "./evidence-mcp.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

type Json=Record<string,unknown>;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const gitId=/^[a-f0-9]{40}$/;
const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
const runNative=promisify(execFile);
const rootPath=fileURLToPath(new URL("../../../",import.meta.url));
const sides=["baseline","candidate"] as const;
const supportedProtocol=(protocol:RepairRecheckProtocol)=>[1,2,3,4].includes(protocol)||isSaasRepairRecheck(protocol);
function record(value:unknown):value is Json {return value!==null&&typeof value==="object"&&!Array.isArray(value);}
function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}

interface CommitIdentity {readonly commit:string;readonly tree:string}
/** 受信启动器按已核验的 C1、实验许可和独立 QA 原件登记一个读取对象。 */
export interface RepairRecheckEvidenceBinding {
  review_run_id:string;
  experiment_run_id:string;
  permit_id:string;
  subject_digest:string;
  evidence_digest:string;
  /** v1 脚本校准，v2 租约诊断，v3 租约 QA，v4 坏图 QA，v5 客服 QA，v6 客服诊断，v7 客服后续 QA。 */
  protocol:RepairRecheckProtocol;
  baseline:CommitIdentity;
  repair_input:CommitIdentity;
  candidate:CommitIdentity;
}
export interface RepairRecheckOriginalPort {
  readFresh(binding:Readonly<RepairRecheckEvidenceBinding>):Promise<unknown>;
}

/**
 * 固定本机工具重新读 PostgreSQL 和两侧 QA 原件。argv 仅来自安装配置，子进程
 * 不继承数据库变量或模型凭据。超时和不完整原件由调用方记账，没有派发业务的入口。
 */
export class LocalRepairRecheckOriginalPort implements RepairRecheckOriginalPort {
  constructor(private readonly ticketFile:string,private readonly protocol:RepairRecheckProtocol,private readonly runnerDigest?:string,
    private readonly saasResultConfig?:string) {
    requireThat(path.isAbsolute(ticketFile)&&supportedProtocol(protocol)&&
      (protocol===1?typeof runnerDigest==="string"&&hash.test(runnerDigest):runnerDigest===undefined)&&
      (isSaasRepairRecheck(protocol)?typeof saasResultConfig==="string"&&path.isAbsolute(saasResultConfig):saasResultConfig===undefined),
      "REPAIR_RECHECK_INSTALLATION_INVALID");
  }
  /** 供可信操作员导出后续草案；原件与业务执行的调用端口保持分离。 */
  async loadFollowUpSource(permitId:string):Promise<unknown> {
    const saas=isSaasRepairRecheckResult(this.protocol);
    requireThat((this.protocol===3||saas)&&uuid.test(permitId),"REPAIR_RECHECK_FOLLOWUP_LIVE_PERMIT_REQUIRED");
    const script=saas?"saas_r6_followup_source.py":"lease_followup_source.py";
    return this.readNative([script],permitId,"follow-up");
  }
  /** 启动时从独立 QA 账本发现确切范围。HTTP/MCP 调用者没有这个入口。 */
  async loadOriginal(permitId:string):Promise<unknown> {
    requireThat(uuid.test(permitId),"REPAIR_RECHECK_PERMIT_INVALID");
    const command=isSaasRepairRecheck(this.protocol)?["saas_r6_recheck_originals.py",...(this.protocol===6?["--diagnostic"]:[])]:
      this.protocol===1 ? ["lease_recheck_result.py","--runner-sha256",this.runnerDigest!] :
      this.protocol===4?["invalid_image_recheck_handoff.py"]:
      ["lease_codex_recheck_status.py",this.protocol===2?"--review-originals":"--completed-originals"];
    return this.readNative(command,permitId);
  }
  private async readNative(command:string[],permitId:string,mode:"review"|"follow-up"="review"):Promise<unknown> {
    const root=await realpath(rootPath);
    await readPhasePrivateFile(this.ticketFile,65_536);
    const source=this.saasResultConfig?["--config",this.saasResultConfig]:["--ticket",this.ticketFile];
    const saas=isSaasRepairRecheck(this.protocol);
    try {
      const {stdout}=await runNative(path.join(root,"tools/product-boundary/.venv/bin/python"),
        [path.join(root,saas?"tools/platform-boundary":"tools/ml-inference",command[0]!),
          ...command.slice(1),...source,"--permit-id",permitId],
        {cwd:root,encoding:"utf8",timeout:saas?22_000:18_000,maxBuffer:256*1024,env:{PATH:process.env.PATH,
          LANG:"en_US.UTF-8",PYTHONNOUSERSITE:"1",PYTHONDONTWRITEBYTECODE:"1"}});
      const original:unknown=JSON.parse(stdout);
      // 后续草案证明只传 Git 文件摘要；创建草案时再核对原件摘要、同一许可及受限路径。
      if(!saas||mode==="follow-up")return original;
      // Python 已绑定 PostgreSQL 中的原件。按收到的规范字节核对摘要，避免跨语言重算差异。
      requireThat(record(original)&&original.status===(isRepairRecheckDiagnostic(this.protocol)?
        "LOCAL_RECHECK_DIAGNOSTIC_ORIGINALS_READY":"LOCAL_RECHECK_RESULT_ORIGINALS_READY")&&
        typeof original.evidence_json==="string"&&typeof original.evidence_digest==="string"&&
        sha(original.evidence_json)===original.evidence_digest,"REPAIR_RECHECK_ORIGINAL_DIGEST_MISMATCH");
      return {status:original.status,evidence_digest:original.evidence_digest,evidence:JSON.parse(original.evidence_json)};
    } catch {throw new Error("REPAIR_RECHECK_REVALIDATION_FAILED");}
  }
  async readFresh(binding:Readonly<RepairRecheckEvidenceBinding>):Promise<unknown> {
    requireThat(binding.protocol===this.protocol,"REPAIR_RECHECK_PROTOCOL_MISMATCH");
    return this.loadOriginal(binding.permit_id);
  }
}

interface RepairRecheckMaterial {
  material_ref:string;
  title:string;
  sha256:string;
  content:string;
  provenance:{candidate_sha:string;experiment_run_id:string;permit_id:string;evidence_digest:string};
}
function matchesCommit(value:unknown,expected:CommitIdentity) {
  return record(value)&&value.commit===expected.commit&&value.tree===expected.tree;
}
type MaterialPart=[key:string,title:string,value:unknown];
const actionEvidenceNeeded:Readonly<Record<string,string>>=Object.freeze({
  product_requests:"ORIGINAL_PRODUCT_RESPONSE_AND_JOB_READBACK",
  source_steps:"ORIGINAL_BILLING_SOURCE_RECEIPT",
  observations:"ORIGINAL_OBSERVER_READ_RESULT",
  qa_checks:"ORIGINAL_INDEPENDENT_QA_COMPLETION",
  reconciliation:"ORIGINAL_READ_ONLY_RECONCILIATION_RECEIPT",
});

/** 真实 C1 即使与 B 树一致，也必须保留修复输入到 C1 的原始差异。 */
function diffScope(evidence:Json,binding:Readonly<RepairRecheckEvidenceBinding>) {
  const deltas=evidence.deltas;
  const filename=isSaasRepairRecheck(binding.protocol)?"src/genai_support/integrations/persistence.py":
    binding.protocol===4?"src/inference_service/worker/main.py":"src/inference_service/worker/queue.py";
  requireThat(evidence.file===filename&&record(deltas)&&Object.keys(deltas).length===2&&
    typeof deltas.baseline==="string"&&Boolean(deltas.baseline)===(binding.baseline.tree!==binding.candidate.tree)&&
    typeof deltas.repair_input==="string"&&deltas.repair_input.length>0&&[deltas.baseline,deltas.repair_input]
      .every(text=>Buffer.byteLength(text)<=16_384&&!text.includes("\0")),"REPAIR_RECHECK_GIT_DIFF_SCOPE_INVALID");
  return {source_path:evidence.file,deltas};
}

/** QA 缺失或动作未知时，只出执行状态。原 QA 的格式与此诊断输出分别验证。 */
function diagnosticParts(evidence:Json,binding:Readonly<RepairRecheckEvidenceBinding>):MaterialPart[] {
  const execution=evidence.execution;
  const saas=binding.protocol===6;
  requireThat(evidence.kind===(saas?"SAAS_R6_RECHECK_DIAGNOSTIC":"ML_LOCAL_REPAIR_RECHECK_DIAGNOSTIC")&&
    evidence.authority===(saas?"ORIGINAL_EXECUTION_LEDGER_FROM_LOCAL_CODEX_SAAS_R6_RECHECK":"ORIGINAL_EXECUTION_LEDGER_FROM_LOCAL_CODEX_RECHECK")&&
    record(execution)&&execution.status==="RECHECK_EXECUTION_SNAPSHOT"&&
    execution.recheck_subject_digest===binding.subject_digest&&execution.run_id===binding.experiment_run_id&&
    execution.permit_id===binding.permit_id&&execution.business_verdict==="NOT_EVALUATED_IN_STATUS"&&
    ["ACTIVE","REVOKED"].includes(String(execution.permit_state))&&Array.isArray(execution.unsettled_actions)&&
    execution.unsettled_actions.every(id=>typeof id==="string"&&uuid.test(id))&&
    execution.independent_pair_qa_available===false&&execution.final_eligible===false&&execution.release_authorized===false&&
    record(execution.sides),"REPAIR_RECHECK_DIAGNOSTIC_ORIGINAL_REQUIRED");
  const baseline=execution.sides.baseline,candidate=execution.sides.candidate;
  requireThat(record(baseline)&&baseline.candidate_sha===binding.baseline.commit&&record(candidate)&&
    candidate.candidate_sha===binding.candidate.commit,"REPAIR_RECHECK_DIAGNOSTIC_SIDE_MISMATCH");
  let nativeFocus:Json|undefined;
  if(saas){
    requireThat(record(evidence.original_obligation)&&evidence.original_obligation.requirement_ref==="R6"&&
      evidence.original_obligation.obligation_ref==="R6:NEW_FACTS_NEW_ASSESSMENT"&&[baseline,candidate].every(side=>
        record(side.scenarios)&&Object.keys(side.scenarios).length===2&&Array.isArray(side.scenarios.late_usage)&&
        Array.isArray(side.scenarios.post_claim_usage)&&record(side.qa)&&Array.isArray(side.unsettled)),
      "REPAIR_RECHECK_DIAGNOSTIC_SAAS_SCOPE_MISMATCH");
    const unsettled=[...(baseline.unsettled as unknown[]),...(candidate.unsettled as unknown[])];
    requireThat(unsettled.every(row=>record(row)&&["DISPATCHED","UNKNOWN"].includes(String(row.status)))&&
      JSON.stringify(unsettled.map(row=>(row as Json).action_id))===JSON.stringify(execution.unsettled_actions),
      "REPAIR_RECHECK_DIAGNOSTIC_ACTIONS_CHANGED");
    // 同一原始快照生成精简导航。模型拿到准确动作和需要的原件类型，不必在所有成功尝试中猜测。
    const bySide={baseline,candidate};
    const openActions=sides.flatMap(side=>(bySide[side].unsettled as Json[]).map(row=>{
      const needed=typeof row.pool==="string"&&Object.hasOwn(actionEvidenceNeeded,row.pool)&&actionEvidenceNeeded[row.pool];
      requireThat(needed&&typeof row.operation==="string"&&/^[A-Za-z0-9_.:-]{1,160}$/.test(row.operation),
        "REPAIR_RECHECK_DIAGNOSTIC_ACTION_TYPE_INVALID");
      if(row.pool==="reconciliation"){
        // 原生快照已验证该 GET/HEAD/SELECT 的目标。保留查找和被查操作的两个身份，避免把一次读回当成业务已结算。
        const receipts=bySide[side].reconciliations;
        const matches=Array.isArray(receipts)?receipts.filter(item=>record(item)&&item.action_id===row.action_id):[];
        const original=matches[0];
        requireThat(matches.length===1&&record(original)&&original.status===row.status&&original.operation===row.operation&&
          original.pool===row.pool&&typeof original.target_action_id==="string"&&uuid.test(original.target_action_id)&&
          original.target_action_id!==row.action_id,"REPAIR_RECHECK_DIAGNOSTIC_RECONCILIATION_TARGET_INVALID");
        return {side,action_id:row.action_id,operation:row.operation,status:row.status,evidence_needed:needed,
          target_action_id:original.target_action_id};
      }
      return {side,action_id:row.action_id,operation:row.operation,status:row.status,evidence_needed:needed};
    }));
    const qa=sides.map(side=>{
      const row=bySide[side].qa as Json;
      return {side,status:row.status,original:row.original};
    });
    nativeFocus={open_actions:openActions,qa};
  }
  return [
    ["scope","当前 C1 复验诊断范围及实际差异",{baseline:binding.baseline,repair_input:binding.repair_input,candidate:binding.candidate,
      subject_digest:binding.subject_digest,obligation:evidence.original_obligation,...diffScope(evidence,binding),
      permit_state:execution.permit_state,unsettled_actions:execution.unsettled_actions,
      ...(nativeFocus?{native_execution_focus:nativeFocus}:{}),
      business_verdict:"NOT_EVALUATED",final_eligible:false,release_authorized:false}],
    ["baseline-status","基线复验动作和 QA 确认状态",baseline],
    ["candidate-status","当前 C1 复验动作和 QA 确认状态",candidate],
  ];
}

/**
 * Run 授权 → 原生只读重验 → 分片发布。Run、C1 和 QA 摘要确认后才返回材料。
 * 每次请求都重新核对调用域的读取许可。晚到、换候选和换源都不能复用先前的成功。
 */
export class RegisteredRepairRecheckEvidence implements BoundedReadRegistry {
  private readonly binding:Readonly<RepairRecheckEvidenceBinding>;
  constructor(binding:RepairRecheckEvidenceBinding,private readonly port:RepairRecheckOriginalPort,
    private readonly assertReadAllowed:(binding:Readonly<RepairRecheckEvidenceBinding>)=>Promise<void>) {
    requireThat([binding.review_run_id,binding.experiment_run_id,binding.permit_id].every(id=>uuid.test(id))&&
      supportedProtocol(binding.protocol)&&
      binding.review_run_id!==binding.experiment_run_id&&[binding.subject_digest,binding.evidence_digest].every(value=>hash.test(value))&&
      [binding.baseline,binding.repair_input,binding.candidate].every(commit=>gitId.test(commit.commit)&&gitId.test(commit.tree))&&
      new Set([binding.baseline.commit,binding.repair_input.commit,binding.candidate.commit]).size===3,"REPAIR_RECHECK_BINDING_INVALID");
    this.binding=Object.freeze({...binding,baseline:Object.freeze({...binding.baseline}),
      repair_input:Object.freeze({...binding.repair_input}),candidate:Object.freeze({...binding.candidate})});
  }
  /** 装配可消费刚由同一受信端口读取的原件。MCP 请求和最终复核仍各自重新取原件。 */
  async snapshot(runId:string,discovered?:unknown):Promise<RepairRecheckMaterial[]> {
    const binding=this.binding;
    requireThat(runId===binding.review_run_id,"REPAIR_RECHECK_SCOPE_DENIED");
    await this.assertReadAllowed(binding);
    const original=discovered??await this.port.readFresh(binding);
    // 原生重验可能耗时。期间撤权也必须有效，不能把刚读完的回执交给失权会话。
    await this.assertReadAllowed(binding);
    const diagnostic=isRepairRecheckDiagnostic(binding.protocol);
    const expectedStatus=diagnostic?"LOCAL_RECHECK_DIAGNOSTIC_ORIGINALS_READY":"LOCAL_RECHECK_RESULT_ORIGINALS_READY";
    requireThat(record(original)&&original.status===expectedStatus&&
      original.evidence_digest===binding.evidence_digest&&record(original.evidence),"REPAIR_RECHECK_ORIGINAL_REQUIRED");
    const evidence=original.evidence;
    requireThat(evidence.schema_version===(binding.protocol>=3?2:1)&&
      evidence.run_id===binding.experiment_run_id&&evidence.permit_id===binding.permit_id&&
      evidence.recheck_subject_digest===binding.subject_digest&&matchesCommit(evidence.candidate,binding.candidate)&&
      matchesCommit(evidence.repair_input,binding.repair_input)&&matchesCommit(evidence.comparison_baseline,binding.baseline)&&
      record(evidence.original_obligation)&&
      Array.isArray(evidence.current_candidate_coverage)&&evidence.current_candidate_coverage.length===0&&
      evidence.business_execution_authorized===false&&evidence.final_eligible===false&&evidence.release_authorized===false,
      "REPAIR_RECHECK_ORIGINAL_SCOPE_MISMATCH");
    const provenance={candidate_sha:binding.candidate.commit,experiment_run_id:binding.experiment_run_id,
      permit_id:binding.permit_id,evidence_digest:binding.evidence_digest};
    const parts=diagnostic?diagnosticParts(evidence,binding):completedQaParts(evidence,binding);
    return parts.map(([key,title,value])=>{
      const content=JSON.stringify(value,null,2);
      requireThat(Buffer.byteLength(content)<=131_072,"REPAIR_RECHECK_MATERIAL_LIMIT");
      return {material_ref:`repair-recheck:${binding.evidence_digest}:${key}`,title,sha256:sha(content),content,provenance};
    });
  }
  async list(runId:string) {
    return (await this.snapshot(runId)).map(({content,...material})=>({...material,line_count:content.split("\n").length}));
  }
  async read(input:ArchiveRead):Promise<ArchiveReadResult> {
    const keys=["run_id","operation_id","material_ref","sha256","start_line","end_line"];
    requireThat(record(input)&&Object.keys(input).length===keys.length&&keys.every(key=>Object.hasOwn(input,key))&&
      typeof input.run_id==="string"&&uuid.test(input.run_id)&&typeof input.operation_id==="string"&&uuid.test(input.operation_id)&&
      typeof input.material_ref==="string"&&typeof input.sha256==="string"&&hash.test(input.sha256)&&
      Number.isSafeInteger(input.start_line)&&Number.isSafeInteger(input.end_line)&&input.start_line>=1&&
      input.end_line>=input.start_line&&input.end_line-input.start_line<200,"REPAIR_RECHECK_READ_ARGUMENTS_INVALID");
    const selected=(await this.snapshot(input.run_id)).find(material=>material.material_ref===input.material_ref&&material.sha256===input.sha256);
    requireThat(selected,"REPAIR_RECHECK_MATERIAL_DENIED");
    const lines=selected.content.split("\n");
    requireThat(input.end_line<=lines.length,"REPAIR_RECHECK_RANGE_INVALID");
    const content=lines.slice(input.start_line-1,input.end_line).join("\n");
    requireThat(Buffer.byteLength(content)<=16_384,"REPAIR_RECHECK_RANGE_LIMIT");
    return {material_ref:selected.material_ref,sha256:selected.sha256,start_line:input.start_line,end_line:input.end_line,
      content,segment_sha256:sha(content)};
  }
}

function completedQaParts(evidence:Json,binding:Readonly<RepairRecheckEvidenceBinding>):MaterialPart[] {
  const live=binding.protocol>=3,invalidImage=binding.protocol===4,saas=isSaasRepairRecheckResult(binding.protocol);
  const authority=saas?saasR6RecheckVerdict.authority:invalidImage?mlInvalidImageRecheckVerdict.authority:
    live?"ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_REPAIR_CALIBRATION":"ORIGINAL_COMPLETIONS_FROM_LOCAL_SCRIPTED_REPAIR_CALIBRATION";
  const outcomes=saas?[saasR6RecheckVerdict.preserved,saasR6RecheckVerdict.needsReview]:invalidImage?mlInvalidImageRecheckVerdict.outcomes:
    ["SCOPED_RECOVERY_PRESERVED","SCOPED_RECOVERY_REGRESSION"];
  requireThat(evidence.kind===(saas?"SAAS_R6_RECHECK_OBSERVATIONS":invalidImage?
    "ML_INVALID_IMAGE_RECHECK_OBSERVATIONS":"ML_LOCAL_REPAIR_RECHECK_OBSERVATIONS")&&
    evidence.authority===authority&&record(evidence.independent_qa)&&[...outcomes,"INCONCLUSIVE"].includes(String(evidence.verdict)),
    "REPAIR_RECHECK_ORIGINAL_SCOPE_MISMATCH");
  for(const side of sides){
    const qa=evidence.independent_qa[side];
    requireThat(record(qa)&&typeof qa.action_id==="string"&&uuid.test(qa.action_id)&&record(qa.observation)&&
      (saas?qa.candidate_sha===binding[side].commit&&typeof qa.original_ref==="string"&&/^qa:[a-f0-9]{32}$/.test(qa.original_ref)&&
        typeof qa.output_sha256==="string"&&hash.test(qa.output_sha256)&&Array.isArray(qa.failed_checks)&&Array.isArray(qa.incomplete_cases):
        record(qa.source_operations)),"REPAIR_RECHECK_QA_ORIGINAL_REQUIRED");
    if(saas&&evidence.verdict===saasR6RecheckVerdict.preserved) {
      const actual=qa.observation.actual;
      requireThat(qa.scoped_result==="PASS_SCOPED_DETERMINISTIC_CHECKS"&&record(actual)&&actual.main===true&&actual.control===true&&
        (qa.failed_checks as unknown[]).length===0&&(qa.incomplete_cases as unknown[]).length===0,
        "REPAIR_RECHECK_QA_VERDICT_MISMATCH");
    }
  }
  return [
    ["scope","修复前后候选和待复验义务",{baseline:binding.baseline,repair_input:binding.repair_input,candidate:binding.candidate,
      subject_digest:binding.subject_digest,obligation:evidence.original_obligation,...(live?diffScope(evidence,binding):{})}],
    ["verdict","独立 QA 的限定结论",{verdict:evidence.verdict,authority:evidence.authority,coverage:[],
      final_eligible:false,release_authorized:false}],
    ["baseline-qa","基线原始观察与 QA",evidence.independent_qa.baseline],
    ["candidate-qa",binding.protocol===7?"当前修复候选原始观察与 QA":"C1 原始观察与 QA",evidence.independent_qa.candidate],
  ];
}

export function createRepairRecheckMcpServer(registry:RegisteredRepairRecheckEvidence,token:string) {
  return createBoundedReadMcpServer(registry,token,"repair_recheck");
}

/** 可信运行端的固定读取适配器，读取参数只引用已登记的原件。 */
export class McpRepairRecheckReader extends McpArchiveReader {
  constructor(endpoint:string,token:string){super(endpoint,token,25_000,"repair.recheck.read");}
}
