import {createHash} from "node:crypto";
import {digest,validateBundle,type RepairRecheckReviewBundle,type RepairRecheckSourcePort} from "@egap/verify-runtime/review-inputs";
import type {ArchiveRead} from "./evidence-mcp.js";
import type {PhaseRepairBrief} from "./repair-brief.js";
import {McpRepairRecheckReader,RegisteredRepairRecheckEvidence,type RepairRecheckEvidenceBinding} from "./repair-recheck-mcp.js";

function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}

/** 相同 C0 Finding 和 C1 许可只对应一次结果审查，预算或模型变化不会生成第二个身份。 */
export function repairRecheckReviewRunId(originalRun:string,permitId:string) {
  const bytes=createHash("sha1").update(Buffer.from("a2179fb1b9c949dca2187e99a20bf503","hex"))
    .update(`repair-recheck-review/v1/${originalRun}/${permitId}`).digest().subarray(0,16);
  bytes[6]=(bytes[6]!&0x0f)|0x50;
  bytes[8]=(bytes[8]!&0x3f)|0x80;
  const hex=bytes.toString("hex");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

/**
 * 装配 B→C1 源码树相等的当前候选复验。原 C0 证据包仍供历史审查，新包只带
 * 同版本规则和 C1 的物理 QA。旧源码、旧读回执、旧通过结论均不会进入新 Run。
 */
export async function assembleNoDiffRepairRecheckReview(parentOriginal:unknown,brief:PhaseRepairBrief,
  binding:RepairRecheckEvidenceBinding,registry:RegisteredRepairRecheckEvidence):Promise<RepairRecheckReviewBundle> {
  const original=validateBundle(parentOriginal);
  const parent=original.review_request,product=original.product_binding;
  requireThat(parent&&product&&original.phase_result_source&&!original.external_sources&&
    digest(original)===brief.review_bundle_digest&&original.phase_result_source.review_run_id===brief.review_run_id&&
    binding.review_run_id===repairRecheckReviewRunId(brief.review_run_id,binding.permit_id)&&
    digest(product.baseline)===digest(binding.baseline)&&digest(product.candidate)===digest(binding.repair_input)&&
    binding.candidate.tree===binding.baseline.tree,"REPAIR_RECHECK_ASSEMBLY_SOURCE_CONFLICT");
  const originals=await registry.snapshot(binding.review_run_id);
  requireThat(originals.length===4&&originals.every(item=>item.provenance.candidate_sha===binding.candidate.commit&&
    item.provenance.experiment_run_id===binding.experiment_run_id&&item.provenance.permit_id===binding.permit_id&&
    item.provenance.evidence_digest===binding.evidence_digest),"REPAIR_RECHECK_ASSEMBLY_ORIGINAL_CONFLICT");
  const scope=JSON.parse(originals[0]!.content);
  requireThat(scope.subject_digest===binding.subject_digest&&scope.obligation?.finding_ref===brief.finding.ref&&
    scope.obligation?.requirement_ref===brief.finding.requirement_ref&&scope.obligation?.obligation_ref===brief.finding.obligation_ref&&
    scope.obligation?.original_plan_binding_digest===brief.recheck.original_plan_binding_digest&&
    scope.obligation?.original_evidence_digest===brief.recheck.evidence_digest,
    "REPAIR_RECHECK_ASSEMBLY_OBLIGATION_CONFLICT");
  const {phase_result_source:_parentSource,...retained}=original;
  const goal="读取当前 C1 的独立复验原件，核对原失败义务与仍未解决的范围。";
  const next:RepairRecheckReviewBundle={...retained,goal,candidate_sha:binding.candidate.commit,changes:[],
    product_binding:{...product,candidate:binding.candidate},
    review_request:{...parent,revision:parent.revision+1,predecessor_run_id:brief.review_run_id,goal,
      candidate:{...parent.candidate,commit:binding.candidate.commit}},
    materials:[...original.materials.filter(item=>item.kind==="REGISTERED_RULE_EXCERPT"),
      ...originals.map(item=>({...item,kind:"CURRENT_REPAIR_RECHECK",git_commit:binding.candidate.commit,
        path:`repair-evidence/${binding.evidence_digest}/${item.material_ref.split(":").at(-1)}.json`}))],
    repair_recheck_source:{schema_version:1,kind:"LOCAL_CURRENT_REPAIR_RECHECK",review_run_id:binding.review_run_id,
      original_finding_run_id:brief.review_run_id,original_bundle_digest:brief.review_bundle_digest,finding_ref:brief.finding.ref,
      experiment_run_id:binding.experiment_run_id,permit_id:binding.permit_id,subject_digest:binding.subject_digest,
      evidence_digest:binding.evidence_digest,baseline:binding.baseline,repair_input:binding.repair_input,candidate:binding.candidate,
      requirement_ref:brief.finding.requirement_ref,obligation_ref:brief.finding.obligation_ref,
      materials:originals.map(item=>({material_ref:item.material_ref,sha256:item.sha256})),
      business_execution_authorized:false,release_authorized:false},current_candidate_coverage:[],evaluation_status:"NOT_RUN"};
  return validateBundle(next) as RepairRecheckReviewBundle;
}

/** Runtime 的来源身份固定到这一份 C1 审查包，实际片段通过本机 MCP HTTP 读取。 */
export class McpRepairRecheckSource implements RepairRecheckSourcePort {
  readonly identity;
  private readonly taskDigest:string;
  constructor(private readonly registry:RegisteredRepairRecheckEvidence,private readonly reader:McpRepairRecheckReader,
    task:RepairRecheckReviewBundle) {
    this.taskDigest=digest(task);
    this.identity={kind:"LOCAL_REPAIR_RECHECK_MCP",binding_digest:digest(task.repair_recheck_source),task_digest:this.taskDigest};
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
