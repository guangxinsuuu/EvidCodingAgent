import {readFileSync} from "node:fs";
import type {PhaseResultTaskBinding} from "../phase-result-source.js";
import {digest,type Json} from "../types.js";

const object=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const hash=(value:unknown):boolean=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const policy=JSON.parse(readFileSync(new URL("../../../../protocols/verify-agent/assertions/saas-reevaluation-admission.v1.json",
  import.meta.url),"utf8")) as {id:string;assertion_policy_ref:string;obligation_ref:string;observation_field:string;
    required_profiles:string[];required_transition_failures:string[];retained_after_seal_failures:string[]};
export const saasReevaluationAdmissionPolicyDigest=digest(policy);

function observedCase(row:unknown,label:string,failed:boolean,qa:readonly Json[]):boolean {
  if(!object(row)||row.case!==label||row.new_fact_sequence_observed!==true||row.old_snapshot_preserved!==true||
    row.reevaluation_read_back_same_snapshot!==failed||!object(row.retry)||row.retry.returned_original_job!==true||
    !object(row.reevaluation)||row.reevaluation.returned_original_job!==failed||row.reevaluation.reused_marked!==failed||
    row.reevaluation.new_job_links_original===failed||typeof row.reevaluation.new_job_links_original!=="boolean"||
    !object(row.source_barrier)||row.source_barrier.status!=="SEALED_BEFORE_REQUEST"||
    !Number.isSafeInteger(row.source_barrier.expected_events)||Number(row.source_barrier.expected_events)<1||
    row.source_barrier.expected_events!==row.source_barrier.received_events||
    row.source_barrier.expected_events!==row.source_barrier.sent_events||row.source_barrier.seal_precedes_request!==true)return false;
  const sequence=[/^observe\.j1\.[1-3]$/,/^dispatch$/,/^seal$/,/^retry$/,/^reevaluate$/];
  if(!Array.isArray(row.sequence_receipts)||row.sequence_receipts.length!==sequence.length||
    !row.sequence_receipts.every((receipt,index)=>object(receipt)&&hash(receipt.operation_id)&&
      typeof receipt.operation_key==="string"&&receipt.operation_key.startsWith(label+".")&&
      sequence[index]!.test(receipt.operation_key.slice(label.length+1))&&hash(receipt.evidence_refs_digest)))return false;
  const retained=qa.filter(check=>check.label===label).map(({stage,name})=>({stage,name}));
  if(digest(retained)!==digest(row.qa_failed_checks??null))return false;
  if(!failed)return retained.length===0;
  const transition=retained.filter(check=>check.stage==="transition").map(check=>String(check.name)).sort();
  return digest(transition)===digest([...policy.required_transition_failures].sort())&&
    retained.every(check=>check.stage==="transition"||check.stage==="after_seal"&&
      policy.retained_after_seal_failures.includes(String(check.name)));
}

/**
 * MCP 的已读原 QA + 新事实受理见证 → 仅 R6 的受理反例。允许保留可识别的
 * 下游失败，完整保留 QA 清单；无法分类的前置条件、覆盖缺口或对照失败仍拒绝。
 */
export function bindSaasReevaluationAdmission(source:PhaseResultTaskBinding,plan:Json,witness:unknown,
  pair:Json,qa:readonly Json[]):Json|undefined {
  if(!object(witness)||!object(plan.normative_assertion)||qa.length!==2||!object(witness.sides)||
    pair.status!=="OBSERVED_PAIR"||witness.schema_version!==1||
    witness.status!=="SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED"||
    witness.policy_ref!==policy.id||witness.policy_digest!==saasReevaluationAdmissionPolicyDigest||
    witness.obligation_ref!==policy.obligation_ref||witness.obligation_ref!==plan.obligation_ref||
    witness.observation_field!==policy.observation_field||witness.observation_field!==plan.observation_field||
    plan.normative_assertion.policy_ref!==policy.assertion_policy_ref||
    witness.run_id!==source.parent_run_id||witness.permit_id!==source.permit_id||
    witness.baseline_sha!==source.baseline_sha||witness.candidate_sha!==source.candidate_sha||
    witness.plan_binding_digest!==source.plan_binding_digest||!hash(witness.original_result_digest)||
    witness.original_result_digest===source.evidence_digest||witness.full_requirement_verified!==false||
    witness.failure_attribution!=="NOT_ESTABLISHED"||witness.repair_authorized!==false||
    witness.final_eligible!==false||witness.release_authorized!==false)return;
  const {witness_digest:fingerprint,...body}=witness;
  const expected={baseline:{main:true,control:true},candidate:{main:false,control:true}};
  const [main,control]=[String(plan.main_case),String(plan.control_case)];
  if(fingerprint!==digest(body)||digest(witness.actual??null)!==digest(expected)||digest(pair.actual??null)!==digest(expected)||
    digest([main,control].sort())!==digest([...policy.required_profiles].sort()))return;
  for(const [index,side] of ["baseline","candidate"].entries()) {
    const row=witness.sides[side],original=qa[index]!;
    if(!object(row)||row.candidate_sha!==(index===0?source.baseline_sha:source.candidate_sha)||
      row.qa_original_ref!==original.original_ref||row.qa_output_sha256!==original.output_sha256||
      !Array.isArray(original.failed_checks)||!original.failed_checks.every(check=>object(check)&&check.status==="FAIL"&&
        (check.label===main||check.label===control))||
      !observedCase(row.main,main,index===1,original.failed_checks)||!observedCase(row.control,control,false,original.failed_checks))return;
  }
  return witness;
}

/**
 * 给出通过受理规则复核的具体动作和结果。仅有布尔值时，模型仍要回看 B/C 原件才知道
 * 新事实是否已封存、两次请求是否复用同一 Job。按当前阶段投影这些已核实字段，保留原件入口。
 */
export function projectReevaluationAdmission(admission:Json):Json {
  const scope={status:admission.status,witness_digest:admission.witness_digest,
    original_result_digest:admission.original_result_digest,actual:admission.actual,
    scope:"SEALED_NEW_FACTS_EXPLICIT_REEVALUATION_ADMISSION_ONLY"};
  if(admission.status!=="SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED"||!admission.sides||
    typeof admission.sides!=="object"||Array.isArray(admission.sides))return scope;
  const pair=admission.sides as Json;
  const observations:Json[]=[];
  for(const side of ["baseline","candidate"]) {
    const result=pair[side] as Json|undefined;
    if(!result||typeof result.qa_original_ref!=="string"||typeof result.qa_output_sha256!=="string")return scope;
    for(const role of ["main","control"]){
      const observed=result[role] as Json|undefined;
      const source=observed?.source_barrier as Json|undefined;
      const retry=observed?.retry as Json|undefined,reevaluate=observed?.reevaluation as Json|undefined;
      if(!observed||typeof observed.case!=="string"||source?.status!=="SEALED_BEFORE_REQUEST"||
        retry?.returned_original_job!==true||typeof reevaluate?.returned_original_job!=="boolean"||
        typeof reevaluate.new_job_links_original!=="boolean"||typeof observed.reevaluation_read_back_same_snapshot!=="boolean")return scope;
      observations.push({side,role,scenario:observed.case,qa_ref:result.qa_original_ref,
        source_state:source.status,retry_returned_original_job:retry.returned_original_job,
        reevaluation_returned_original_job:reevaluate.returned_original_job,
        reevaluation_linked_new_job:reevaluate.new_job_links_original,
        reevaluation_read_back_same_snapshot:observed.reevaluation_read_back_same_snapshot});
    }
  }
  return {...scope,observations};
}
