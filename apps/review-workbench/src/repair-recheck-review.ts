import {createHash} from "node:crypto";
import {digest,validateBundle,repairRecheckDiagnosticRequestId,isRepairRecheckDiagnostic,isSaasRepairRecheckResult,
  type RepairRecheckPredecessor,type RepairRecheckReviewBundle,type RepairRecheckSourcePort} from "@egap/verify-runtime/review-inputs";
import type {ArchiveRead} from "./evidence-mcp.js";
import type {PhaseRepairBrief} from "./repair-brief.js";
import {McpRepairRecheckReader,RegisteredRepairRecheckEvidence,type RepairRecheckEvidenceBinding} from "./repair-recheck-mcp.js";

function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}

/** 相同 C0 Finding 和 C1 许可只对应一次结果审查，预算或模型变化不会生成第二个身份。 */
export function repairRecheckReviewRunId(originalRun:string,permitId:string,diagnostic=false) {
  const bytes=createHash("sha1").update(Buffer.from("a2179fb1b9c949dca2187e99a20bf503","hex"))
    .update(`repair-recheck-${diagnostic?"diagnostic":"review"}/v1/${originalRun}/${permitId}`).digest().subarray(0,16);
  bytes[6]=(bytes[6]!&0x0f)|0x50;
  bytes[8]=(bytes[8]!&0x3f)|0x80;
  const hex=bytes.toString("hex");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

/**
 * 从原 Finding 建立当前 C1 任务。真实 C1 带 B→C1 / C0→C1 差异，以及独立 QA
 * 或尚未结算的原动作。新 Run 从空覆盖和自己的原件回执开始。
 */
export async function assembleRepairRecheckReview(parentOriginal:unknown,
  brief:Pick<PhaseRepairBrief,"review_run_id"|"review_bundle_digest"|"source"|"finding"|"recheck">,
  binding:RepairRecheckEvidenceBinding,registry:RegisteredRepairRecheckEvidence,
  previous?:RepairRecheckReviewBundle,discovered?:unknown):Promise<RepairRecheckReviewBundle> {
  const original=validateBundle(parentOriginal);
  const parent=previous?.review_request??original.review_request,product=original.product_binding;
  const prior=previous?.repair_recheck_source;
  // 后续请求沿用直接前驱的修订序列。规则、许可依据和原 Finding 仍回到最初任务中查证。
  if(previous)requireThat(binding.protocol===7&&prior&&isSaasRepairRecheckResult(prior.schema_version)&&previous.review_request&&
    prior.original_finding_run_id===brief.review_run_id&&prior.original_bundle_digest===brief.review_bundle_digest&&
    prior.finding_ref===brief.finding.ref&&prior.requirement_ref===brief.finding.requirement_ref&&
    prior.obligation_ref===brief.finding.obligation_ref&&digest(prior.candidate)===digest(binding.repair_input)&&
    (prior.follow_up||digest(prior.repair_input)===digest(brief.source.candidate)),"REPAIR_RECHECK_ASSEMBLY_FOLLOWUP_CONFLICT");
  const followed:RepairRecheckPredecessor|undefined=prior&&previous&&{review_run_id:prior.review_run_id,
    bundle_digest:digest(previous),permit_id:prior.permit_id,subject_digest:prior.subject_digest,
    evidence_digest:prior.evidence_digest,previous_repair_input:prior.repair_input};
  const predecessor=followed?.review_run_id??brief.review_run_id,current=binding.protocol===7?"修复候选":"C1";
  const diagnostic=isRepairRecheckDiagnostic(binding.protocol),hasNativeDiff=binding.protocol!==1;
  requireThat(parent&&product&&original.phase_result_source&&!original.external_sources&&
    digest(original)===brief.review_bundle_digest&&original.phase_result_source.review_run_id===brief.review_run_id&&
    (binding.protocol===7)===Boolean(followed)&&binding.review_run_id===repairRecheckReviewRunId(predecessor,binding.permit_id,diagnostic)&&
    digest(product.baseline)===digest(binding.baseline)&&digest(product.candidate)===digest(brief.source.candidate)&&
    (followed||digest(product.candidate)===digest(binding.repair_input))&&
    (hasNativeDiff||binding.candidate.tree===binding.baseline.tree),"REPAIR_RECHECK_ASSEMBLY_SOURCE_CONFLICT");
  const originals=await registry.snapshot(binding.review_run_id,discovered);
  requireThat(originals.length===(diagnostic?3:4)&&originals.every(item=>item.provenance.candidate_sha===binding.candidate.commit&&
    item.provenance.experiment_run_id===binding.experiment_run_id&&item.provenance.permit_id===binding.permit_id&&
    item.provenance.evidence_digest===binding.evidence_digest),"REPAIR_RECHECK_ASSEMBLY_ORIGINAL_CONFLICT");
  const scope=JSON.parse(originals[0]!.content);
  requireThat(scope.subject_digest===binding.subject_digest&&scope.obligation?.finding_ref===brief.finding.ref&&
    scope.obligation?.requirement_ref===brief.finding.requirement_ref&&scope.obligation?.obligation_ref===brief.finding.obligation_ref&&
    scope.obligation?.original_plan_binding_digest===brief.recheck.original_plan_binding_digest&&
    scope.obligation?.original_evidence_digest===brief.recheck.evidence_digest&&
    scope.obligation?.source_result_protocol===brief.recheck.source_result_protocol&&
    scope.obligation?.settlement_witness_digest===brief.recheck.settlement_witness_digest&&
    scope.obligation?.admission_witness_digest===brief.recheck.admission_witness_digest,
    "REPAIR_RECHECK_ASSEMBLY_OBLIGATION_CONFLICT");
  const {phase_result_source:_parentSource,...retained}=original;
  const goal=diagnostic?"定位当前 C1 复验待对账的动作及原件缺口。":
    `读取当前 ${current} 的独立复验原件，核对原失败义务与仍未解决的范围。`;
  const deltas=hasNativeDiff?scope.deltas:undefined;
  if(hasNativeDiff)requireThat(typeof scope.source_path==="string"&&typeof deltas?.baseline==="string"&&
    Boolean(deltas.baseline)===(binding.candidate.tree!==binding.baseline.tree),"REPAIR_RECHECK_ASSEMBLY_DIFF_CONFLICT");
  const diffSha=deltas?.baseline?createHash("sha256").update(deltas.baseline).digest("hex"):undefined;
  const diff=diffSha?{
    material_ref:"diff:recheck:"+diffSha,kind:"UNTRUSTED_DIFF",title:`比较基线到当前 ${current} 的差异`,
    content:String(deltas.baseline),sha256:diffSha,git_commit:binding.candidate.commit,
    repository_id:product.product_id,source_path:String(scope.source_path),path:product.logical_prefix+scope.source_path,
  }:undefined;
  const next:RepairRecheckReviewBundle={...retained,goal,candidate_sha:binding.candidate.commit,
    changes:diff?[{path:diff.path,source_path:diff.source_path,status:"M",diff_material_ref:diff.material_ref}]:[],
    product_binding:{...product,candidate:binding.candidate},
    review_request:{...parent,revision:parent.revision+1,predecessor_run_id:predecessor,goal,
      ...(diagnostic?{request_id:repairRecheckDiagnosticRequestId(parent.request_id,binding.permit_id)}:{}),
      candidate:{...parent.candidate,commit:binding.candidate.commit}},
    materials:[...original.materials.filter(item=>item.kind==="REGISTERED_RULE_EXCERPT"),
      ...(diff?[diff]:[]),
      ...originals.map(item=>({...item,kind:"CURRENT_REPAIR_RECHECK",git_commit:binding.candidate.commit,
        path:`repair-evidence/${binding.evidence_digest}/${item.material_ref.split(":").at(-1)}.json`}))],
    repair_recheck_source:{schema_version:binding.protocol,
      kind:diagnostic?"LOCAL_CURRENT_REPAIR_RECHECK_DIAGNOSTIC":"LOCAL_CURRENT_REPAIR_RECHECK",review_run_id:binding.review_run_id,
      original_finding_run_id:brief.review_run_id,original_bundle_digest:brief.review_bundle_digest,finding_ref:brief.finding.ref,
      experiment_run_id:binding.experiment_run_id,permit_id:binding.permit_id,subject_digest:binding.subject_digest,
      evidence_digest:binding.evidence_digest,baseline:binding.baseline,repair_input:binding.repair_input,candidate:binding.candidate,
      requirement_ref:brief.finding.requirement_ref,obligation_ref:brief.finding.obligation_ref,
      materials:originals.map(item=>({material_ref:item.material_ref,sha256:item.sha256})),
      business_execution_authorized:false,release_authorized:false,...(followed?{follow_up:followed}:{})},current_candidate_coverage:[],evaluation_status:"NOT_RUN"};
  return validateBundle(next) as RepairRecheckReviewBundle;
}

/** Runtime 的来源身份固定到这一份 C1 审查包，实际片段通过本机 MCP HTTP 读取。 */
export class McpRepairRecheckSource implements RepairRecheckSourcePort {
  readonly identity;
  private readonly taskDigest:string;
  constructor(private readonly registry:RegisteredRepairRecheckEvidence,private readonly reader:McpRepairRecheckReader,
    task:RepairRecheckReviewBundle) {
    this.taskDigest=digest(task);
    this.identity={kind:"LOCAL_REPAIR_RECHECK_MCP",binding_digest:digest(task.repair_recheck_source),task_digest:this.taskDigest,
      ...(task.repair_recheck_source.schema_version>=6?{protocol:task.repair_recheck_source.schema_version}:{})};
  }
  async authorize(bundle:RepairRecheckReviewBundle) {
    requireThat(digest(bundle)===this.taskDigest,"REPAIR_RECHECK_AUTHORIZATION_TASK_MISMATCH");
    const source=bundle.repair_recheck_source;
    const originals=await this.registry.snapshot(source.review_run_id);
    requireThat(digest(originals.map(row=>({material_ref:row.material_ref,sha256:row.sha256})))===digest(source.materials),
      "REPAIR_RECHECK_AUTHORIZATION_ORIGINAL_CHANGED");
    return {kind:"REPAIR_RECHECK_SOURCE_READ_AUTHORIZED",binding_digest:this.identity.binding_digest,
      evidence_digest:source.evidence_digest,release_authorized:false};
  }
  async read(input:ArchiveRead) {return this.reader.read(input);}
}
