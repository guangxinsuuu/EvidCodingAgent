import {readFileSync} from "node:fs";
import {phaseContract} from "./business-packs/saas-support-contracts.js";
import {bindPhaseAssertion,phaseAssertionPolicy} from "./phase-assertions.js";
import {bindMlLeaseFinding} from "./business-packs/ml-lease-recovery-finding.js";
import {bindMlInvalidImageFinding} from "./business-packs/ml-invalid-image-finding.js";
import {bindMlQueueCapacityFinding,mlQueueCapacityPreserved} from "./business-packs/ml-queue-capacity-finding.js";
import {bindMlLeaseSettlementFinding,mlLeaseSettlementPolicyDigest} from "./business-packs/ml-lease-settlement-evidence.js";
import {bindSaasReevaluationAdmission,saasReevaluationAdmissionPolicyDigest} from "./business-packs/saas-reevaluation-admission-evidence.js";
import {isSaasAdmissionProfile,saasWordingReviewProfile,validatePhaseResultBinding} from "./phase-result-source.js";
import {verifiedReadReceipt} from "./working-evidence.js";
import {assessReviewBasis} from "./review-planning.js";
import {digest,sha,requireThat,type Json,type ReleaseBundle,type RunState,type Material} from "./types.js";

function freeze<T>(value:T):T {
  if(value&&typeof value==="object"){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;
}
/** 业务适配规则独立版本化。Agent 不能把环境/前提错误加入可接受失败名单。 */
export const phaseFindingPolicy=freeze(JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/assertions/phase-r6-finding.v1.json",import.meta.url),"utf8")) as Json);
export const phaseFindingPolicyDigest=digest(phaseFindingPolicy);
const object=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const hash=(value:unknown)=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const boolPair=(value:unknown):value is {main:boolean;control:boolean}=>object(value)&&
  Object.keys(value).length===2&&typeof value.main==="boolean"&&typeof value.control==="boolean";

/** 启动时拒绝空映射、意外观察项或合同漂移；实际失败仍须与每侧 QA 原件一致。 */
export function validatePhaseFindingPolicy(policy:Json=phaseFindingPolicy):void {
  const map=policy.allowed_failed_checks,fields=(phaseAssertionPolicy.assertions as Json[]).map(r=>String(r.observation_field)).sort();
  requireThat(policy.id==="phase-r6-finding.v1"&&policy.authority_scope==="LOCAL_CALIBRATION"&&
    policy.assertion_policy_ref===phaseAssertionPolicy.id&&digest(policy.required_profiles)===digest(phaseAssertionPolicy.applies_to_profiles)&&
    object(map)&&digest(Object.keys(map).sort())===digest(fields)&&Object.values(map).every(value=>Array.isArray(value)&&
      value.length>0&&new Set(value).size===value.length&&value.every(name=>typeof name==="string"&&/^[a-z_]+$/.test(name))),
    "PHASE_FINDING_POLICY_INVALID");
}

export interface ScopedFindingBasis extends Json {
  ref:string;digest:string;run_id:string;candidate_epoch:number;baseline_sha:string;candidate_sha:string;
  requirement_ref:string;obligation_ref:string;observation_field:string;
  evidence_material_refs:string[];read_receipt_refs:string[];
}
export interface PhaseFindingAssessment {
  status:"NOT_APPLICABLE"|"READ_REQUIRED"|"INCOMPLETE"|"UNSUPPORTED_RULE"|"CONFLICTING_EVIDENCE"|
    "PRECONDITION_OR_OTHER_FAILURE"|"NO_CANDIDATE_ASSERTION_FAILURE"|"SCOPED_FAILURE_SUPPORTED";
  reason:string;
  basis?:ScopedFindingBasis;
  /** 只有配对原件和定版计划相符，且缺唯一可用规则原文时给出。 */
  required_rule_material_ref?:string;
  /** 同一实验的主组与对照已由独立 QA 核对；范围不代表整个要求通过。 */
  preservation?:{requirement_ref:string;obligation_ref:string;observation_field:string;
    verdict:"SCOPED_RECOVERY_PRESERVED"|typeof mlQueueCapacityPreserved;
    evidence_material_refs:string[];read_receipt_refs:string[]};
}

/**
 * 使用当前 epoch 的逐字原件回执重建连续阅读范围。CURRENT_PHASE_RESULT 必须走 MCP；
 * 标题、父 Run 读取、UNKNOWN、错片段或缺页均不构成已取得原观察。
 */
function fullyRead(bundle:ReleaseBundle,state:RunState,material:Material):Json[]|undefined {
  const rows=state.read_receipts.filter(r=>r.material_ref===material.material_ref&&verifiedReadReceipt(bundle,state,r)&&
    (material.kind!=="CURRENT_PHASE_RESULT"||r.transport==="MCP_PHASE_RESULT"))
    .sort((a,b)=>Number(a.start_line)-Number(b.start_line));
  let through=0;const used:Json[]=[];
  for(const row of rows){if(Number(row.start_line)>through+1)break;through=Math.max(through,Number(row.end_line));used.push(row);}
  return through>=material.content.split("\n").length ? used : undefined;
}

/**
 * reviewContext/准入 → 本门禁 → 原配对结果、规则绑定及原 QA 核对。
 * 本函数不鉴权、不读取任意路径、不执行候选；调用前仍须由 Runtime.sourceAccess
 * 现场重验来源。模型只可引用返回的 basis，不能提供“真实值”或改写断言。
 * 相同摘要只保证本机受信来源的关联；不是企业远端签名或全业务语义裁决。
 */
export function assessPhaseFinding(bundle:ReleaseBundle,state:RunState):PhaseFindingAssessment {
  const result=(status:PhaseFindingAssessment["status"],reason:string):PhaseFindingAssessment=>({status,reason});
  const source=bundle.phase_result_source;
  if(!source)return result("NOT_APPLICABLE","NO_CURRENT_PAIRED_RESULT_SOURCE");
  try{validatePhaseResultBinding(bundle);}catch{return result("CONFLICTING_EVIDENCE","RESULT_BINDING_INVALID");}
  // 一份结果来源只能说明它绑定的候选 epoch。当前任务没有候选替换入口；
  // 未来 C1 必须创建新 Run/来源，不能在旧观察上仅改 epoch 就继承反例。
  if(source.review_run_id!==state.run_id||state.candidate_epoch!==1)return result("CONFLICTING_EVIDENCE","RESULT_RUN_OR_EPOCH_MISMATCH");
  const materialRefs=source.materials.map(m=>m.material_ref),materials=materialRefs.map(ref=>bundle.materials.find(m=>m.material_ref===ref)!);
  const receipts=materials.map(m=>fullyRead(bundle,state,m));
  if(receipts.some(r=>!r))return result("READ_REQUIRED","CURRENT_MCP_ORIGINALS_NOT_FULLY_READ");
  // 文本传递关系只说明各阶段原件是否一致。它没有附带独立的语义判断。
  if(source.review_profile===saasWordingReviewProfile)
    return result("UNSUPPORTED_RULE","WORDING_REVIEW_REQUIRES_SEMANTIC_ASSESSMENT");
  let comparison:Json,plan:Json,qa:Json[];
  try{
    const values=materials.map(m=>JSON.parse(m.content));
    if(!values.every(object))throw new Error();
    [comparison,plan]=values as [Json,Json];qa=values.slice(2);
  }catch{return result("CONFLICTING_EVIDENCE","RESULT_JSON_INVALID");}
  const field=plan.observation_field,requirement=plan.requirement_ref;
  const ml=bundle.product_binding?.product_id==="ml-inference";
  const capacity=ml?bindMlQueueCapacityFinding(bundle,plan,comparison):undefined;
  const native=ml?(capacity??bindMlLeaseFinding(bundle,plan,comparison)??bindMlInvalidImageFinding(bundle,plan,comparison)):undefined;
  const legacy=ml?undefined:bindPhaseAssertion(bundle,typeof requirement==="string"?requirement:undefined,typeof field==="string"?field:undefined);
  const failedCheckMap=phaseFindingPolicy.allowed_failed_checks as Json;
  const assertion=native?.assertion??(legacy?.status==="BOUND"?legacy.assertion:undefined);
  const allowedChecks=native?.failedChecks??(typeof field==="string"?failedCheckMap[field]:undefined);
  if(!assertion||assertion.authority_scope!=="LOCAL_CALIBRATION"||typeof field!=="string"||!Array.isArray(allowedChecks)||
    (!ml&&(phaseFindingPolicy.authority_scope!=="LOCAL_CALIBRATION"||
      phaseFindingPolicy.assertion_policy_ref!==phaseAssertionPolicy.id)))
    return result("UNSUPPORTED_RULE","VERSION_BOUND_FINDING_POLICY_REQUIRED");
  const obligation=assertion.obligation_ref??assertion.id;
  const contract=native?.contract??phaseContract,rule=bundle.materials.find(m=>m.material_ref===assertion.source_material_ref);
  const profiles=native?.profiles??phaseFindingPolicy.required_profiles as string[];
  const diff=bundle.materials.find(m=>m.material_ref===plan.diff_ref&&m.kind==="UNTRUSTED_DIFF");
  if(plan.baseline_sha!==bundle.baseline_sha||plan.candidate_sha!==bundle.candidate_sha||
    plan.contract_ref!==contract.id||plan.contract_digest!==digest(contract)||
    plan.operator!=="EQUALS"||plan.expected_value!==assertion.expected_value||plan.obligation_ref!==obligation||
    digest(plan.normative_assertion??null)!==digest(assertion)||digest(plan.stages??null)!==digest(contract.stages)||
    !profiles.includes(String(plan.main_case))||!profiles.includes(String(plan.control_case))||plan.main_case===plan.control_case||
    !diff||sha(diff.content)!==diff.sha256||!bundle.changes.some(c=>c.diff_material_ref===diff.material_ref))
    return result("CONFLICTING_EVIDENCE","PLAN_RULE_OR_CANDIDATE_BINDING_MISMATCH");
  if(!rule||!assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs.includes(String(requirement)))
    return result("READ_REQUIRED","ELIGIBLE_RULE_ORIGINAL_REQUIRED");
  const ruleReads=fullyRead(bundle,state,rule);
  if(!ruleReads)return {status:"READ_REQUIRED",reason:"ELIGIBLE_RULE_ORIGINAL_REQUIRED",required_rule_material_ref:rule.material_ref};
  const sides=comparison.sides,paired=comparison.comparison;
  if(!object(sides)||!object(paired)||
    comparison.final_eligible!==false||comparison.release_authorized!==false)
    return result("INCOMPLETE","COMPLETE_PAIRED_OBSERVATIONS_REQUIRED");
  const settlement=Object.hasOwn(comparison,"settlement_review")&&native?.allowsSettlementWitness?
    bindMlLeaseSettlementFinding(source,plan,comparison.settlement_review,paired,qa,contract.fixture):undefined;
  if(Object.hasOwn(comparison,"settlement_review")&&!settlement)
    return result("CONFLICTING_EVIDENCE","NATIVE_SETTLEMENT_WITNESS_SCOPE_MISMATCH");
  const admissionReview=isSaasAdmissionProfile(source.review_profile);
  const admission=admissionReview?
    bindSaasReevaluationAdmission(source,plan,comparison.transition_review,paired,qa):undefined;
  if((Object.hasOwn(comparison,"transition_review")||admissionReview)&&!admission)
    return result("CONFLICTING_EVIDENCE","SAAS_ADMISSION_WITNESS_SCOPE_MISMATCH");
  if(!settlement&&paired.status!=="OBSERVED_PAIR")return result("INCOMPLETE","COMPLETE_PAIRED_OBSERVATIONS_REQUIRED");
  const values:{main:boolean;control:boolean}[]=settlement?[{main:true,control:true},{main:false,control:true}]:[];
  const proofs:Json[]=[];
  for(const [index,side] of ["baseline","candidate"].entries()) {
    const row=sides[side!],follow=qa[index];
    if(!object(row)||!object(follow))return result("CONFLICTING_EVIDENCE","SIDE_ORIGINAL_MISSING");
    const receipt=row.qa_receipt,observation=row.plan_observations;
    if(row.status!=="INDEPENDENT_PHASE_RESULT"||row.side!==side||row.run_id!==source.parent_run_id||
      row.permit_id!==source.permit_id||row.plan_binding_digest!==source.plan_binding_digest||
      row.candidate_sha!==(index===0?bundle.baseline_sha:bundle.candidate_sha)||!hash(row.qa_binding_digest)||
      !object(receipt)||typeof receipt.attempt_id!=="string"||!/^[a-f0-9]{32}$/.test(receipt.attempt_id)||
      !hash(receipt.output_sha256)||follow.original_ref!=="qa:"+receipt.attempt_id||follow.output_sha256!==receipt.output_sha256)
      return result("CONFLICTING_EVIDENCE","ORIGINAL_QA_IDENTITY_MISMATCH");
    const nativeProof=native?.readQa(follow);
    if(native&&!nativeProof)return result("CONFLICTING_EVIDENCE","NATIVE_QA_COMPLETION_MISMATCH");
    const proof={side,qa_binding_digest:row.qa_binding_digest,qa_receipt:receipt,
      scoped_result:row.scoped_result,failed_checks:follow.failed_checks,semantic_review_items:follow.findings,
      ...(nativeProof?{original_completion:nativeProof}:{})};
    if(settlement) {
      // 新见证只处理这个原 QA 未定分支。原 QA 缺项仍保留在 Finding 证据内。
      const expectedGap=[{check:"same_job_recovery_deadline",reason:"INDEPENDENT_COMPARISON_INCONCLUSIVE"}];
      if(row.scoped_result!=="INCOMPLETE"||!object(observation)||observation.status!=="INCOMPLETE"||
        observation.observation_field!==field||digest(observation.actual??null)!==digest({main:null,control:null})||
        digest(row.gaps??null)!==digest(expectedGap)||digest(follow.incomplete_cases??null)!==digest(expectedGap)||
        !Array.isArray(follow.findings)||follow.findings.length||!Array.isArray(follow.failed_checks)||follow.failed_checks.length)
        return result("CONFLICTING_EVIDENCE","NATIVE_SETTLEMENT_ORIGINAL_INCONCLUSIVE_MISMATCH");
      proofs.push({...proof,incomplete_cases:follow.incomplete_cases});continue;
    }
    if(!["PASS_SCOPED_DETERMINISTIC_CHECKS","FAIL"].includes(String(row.scoped_result))||
      !Array.isArray(row.gaps)||row.gaps.length||!Array.isArray(follow.incomplete_cases)||follow.incomplete_cases.length||
      !object(observation)||observation.status!=="OBSERVED"||!boolPair(observation.actual))
      return result("INCOMPLETE","QA_OR_OBSERVATION_INCOMPLETE");
    const actual=observation.actual,stated=observation.assertion;
    if(observation.observation_field!==field||capacity&&nativeProof?.capacity_preserved!==actual.main||!object(stated)||stated.authority!=="VERSION_BOUND_RULE_ASSERTION"||
      stated.expected!==assertion.expected_value||stated.obligation_ref!==obligation||stated.complete_requirement_coverage!==false||
      stated.satisfied!==(String(actual.main)===assertion.expected_value)||
      !object(paired.actual)||digest(paired.actual[side!]??null)!==digest(actual)||
      !object(paired.assertion_results)||digest(paired.assertion_results[side!]??null)!==digest(stated)||
      (row.scoped_result==="PASS_SCOPED_DETERMINISTIC_CHECKS"&&stated.satisfied!==true))
      return result("CONFLICTING_EVIDENCE","ASSERTION_OR_PAIR_CONTRADICTS_ORIGINAL");
    // 默认拒绝当前观察之外的 QA 失败。客服受理见证已单独核验全部原 QA 项、
    // 新事实时序和对照。只对它允许带着已分类的下游失败登记此项受理反例。
    if(!Array.isArray(follow.failed_checks)||!Array.isArray(follow.findings)||
      !admission&&follow.failed_checks.some(check=>!object(check)||check.status!=="FAIL"||check.stage!=="transition"||
        !profiles.includes(String(check.label))||!(allowedChecks as string[]).includes(String(check.name))))
      return result("PRECONDITION_OR_OTHER_FAILURE","UNRELATED_OR_UNCLASSIFIED_QA_FAILURE");
    if((row.scoped_result==="FAIL")!==(follow.failed_checks.length>0))
      return result("CONFLICTING_EVIDENCE","QA_STATUS_CONTRADICTS_FAILED_CHECKS");
    if(stated.satisfied===false&&!follow.failed_checks.some(check=>object(check)&&check.label===plan.main_case))
      return result("CONFLICTING_EVIDENCE","ASSERTION_FAILURE_WITHOUT_ORIGINAL_QA_CHECK");
    values.push(actual);proofs.push(proof);
  }
  if(proofs[0]!.qa_binding_digest!==proofs[1]!.qa_binding_digest)
    return result("CONFLICTING_EVIDENCE","PAIRED_QA_AUTHORITY_MISMATCH");
  if(native&&!settlement&&!native.matchesPair(paired,values))
    return result("CONFLICTING_EVIDENCE","PAIR_DOES_NOT_MATCH_NATIVE_ORACLE");
  const evidenceMaterialRefs=[...materialRefs,rule!.material_ref,diff!.material_ref];
  const readReceiptRefs=[...new Set([...receipts.flatMap(r=>r!),...ruleReads].map(r=>String(r.receipt_ref)))];
  if(String(values[1]!.main)===assertion.expected_value) {
    const observed=result("NO_CANDIDATE_ASSERTION_FAILURE","OBSERVED_MAIN_SATISFIES_SCOPED_ASSERTION_NOT_A_PASS");
    // 原生适配器已核对结果语义。两侧主组与对照均成立，才登记这一条保留观察。
    const verdict=capacity?mlQueueCapacityPreserved:
      native&&requirement==="ML.JOB_RECOVERY"?"SCOPED_RECOVERY_PRESERVED" as const:undefined;
    if(typeof requirement==="string"&&verdict&&paired.independent_verdict===verdict&&
      values.every(value=>value.main&&value.control)&&proofs.every(proof=>proof.scoped_result==="PASS_SCOPED_DETERMINISTIC_CHECKS"))
      observed.preservation={requirement_ref:requirement,obligation_ref:String(obligation),observation_field:field,
        verdict,evidence_material_refs:evidenceMaterialRefs,read_receipt_refs:readReceiptRefs};
    return observed;
  }
  const facts={version:1,kind:"SCOPED_ASSERTION_FAILURE",run_id:state.run_id,candidate_epoch:state.candidate_epoch,
    baseline_sha:bundle.baseline_sha,candidate_sha:bundle.candidate_sha,parent_run_id:source.parent_run_id,
    result_source_digest:digest(source),permit_id:source.permit_id,evidence_digest:source.evidence_digest,
    plan_binding_digest:source.plan_binding_digest,requirement_ref:String(requirement),obligation_ref:String(obligation),
    observation_field:field,main_case:plan.main_case,control_case:plan.control_case,expected_value:assertion.expected_value,
    actual:{baseline:values[0],candidate:values[1]},assertion,
    baseline_relation:String(values[0]!.main)===assertion.expected_value?"BASELINE_SATISFIES_CANDIDATE_VIOLATES":"BOTH_SIDES_VIOLATE",
    original_qa:proofs,finding_policy_digest:admission?saasReevaluationAdmissionPolicyDigest:
      settlement?mlLeaseSettlementPolicyDigest:native?.policyDigest??phaseFindingPolicyDigest,
    ...(settlement?{independent_settlement_witness:settlement}:{}),
    ...(admission?{independent_admission_witness:admission}:{}),
    evidence_material_refs:evidenceMaterialRefs,read_receipt_refs:readReceiptRefs,
    failure_attribution:"NOT_ESTABLISHED",model_forecast_is_evidence:false,full_requirement_verified:false,
    semantic_quality_status:"NOT_FULLY_EVALUATED",repair_authorized:false,release_authorized:false,final_eligible:false};
  const fingerprint=digest(facts);
  return {status:"SCOPED_FAILURE_SUPPORTED",reason:admission?"EXPLICIT_REEVALUATION_REUSED_ORIGINAL_JOB":
    settlement?"ORIGINAL_QUEUE_ENTRY_UNSETTLED_AT_DEADLINE":"CURRENT_NATIVE_OBSERVATION_VIOLATES_BOUND_RULE",basis:{
    ...facts,ref:"finding-basis:"+fingerprint,digest:fingerprint}};
}
