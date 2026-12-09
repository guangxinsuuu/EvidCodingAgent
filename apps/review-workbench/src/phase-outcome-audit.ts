import {digest,saasWordingReviewProfile,type Json,type PhaseResultReviewBundle} from "@egap/verify-runtime/review-inputs";

const object=(value:unknown):value is Json=>!!value&&typeof value==="object"&&!Array.isArray(value);
function boolean(value:unknown):boolean|null {
  if(value===true||value==="true")return true;
  if(value===false||value==="false")return false;
  return null;
}

function phaseMaterial(task:PhaseResultReviewBundle,index:number) {
  const bound=task.phase_result_source.materials[index];
  const material=task.materials.find(row=>row.material_ref===bound?.material_ref&&row.sha256===bound.sha256);
  if(!material)return;
  const value:unknown=JSON.parse(material.content);
  if(object(value))return {value,ref:material.material_ref};
}

/**
 * 阶段审计 → 重新授权的配对原件 → 规则期望、Agent 预测和实际观察三列。
 * 只核对布尔观察。未知值不计为预测命中。观察可用也不意味着选测有效、模型登记了 Finding 或候选通过。
 */
export function auditNativePhaseOutcome(task:PhaseResultReviewBundle) {
  const pair=phaseMaterial(task,0)?.value,plan=phaseMaterial(task,1)?.value;
  const comparison=pair?.comparison,sides=pair?.sides;
  if(!plan||!object(comparison)||!object(sides)||!["OBSERVED_PAIR","INCOMPLETE_PAIR"].includes(String(comparison.status))||
    plan.baseline_sha!==task.baseline_sha||plan.candidate_sha!==task.candidate_sha||
    ![plan.requirement_ref,plan.obligation_ref,plan.observation_field,plan.main_case,plan.control_case]
      .every(value=>typeof value==="string"&&value.length>0)||plan.main_case===plan.control_case)
    return {status:"NATIVE_PAIR_AUDIT_UNAVAILABLE"};
  const expected=boolean(plan.expected_value);
  const forecasts={baseline:boolean(plan.expected_baseline),candidate:boolean(plan.expected_candidate)};
  if(expected===null||forecasts.baseline===null||forecasts.candidate===null)return {status:"UNSUPPORTED_OBSERVATION_TYPE"};
  const rule=plan.normative_assertion;
  if(!object(rule)||rule.authority_scope!=="LOCAL_CALIBRATION"||plan.operator!=="EQUALS"||
    rule.observation_field!==plan.observation_field||(rule.obligation_ref??rule.id)!==plan.obligation_ref||
    boolean(rule.expected_value)!==expected)return {status:"NATIVE_PAIR_RULE_BINDING_REQUIRED"};
  const actual=object(comparison.actual)?comparison.actual:undefined;
  const observations=[];
  for(const side of ["baseline","candidate"] as const) {
    const result=sides[side],values=actual?.[side];
    if(!object(result)||result.candidate_sha!==(side==="baseline"?task.baseline_sha:task.candidate_sha)||
      !object(result.plan_observations)||result.plan_observations.observation_field!==plan.observation_field||
      digest(values??null)!==digest(result.plan_observations.actual??null))return {status:"NATIVE_PAIR_SCOPE_CONFLICT"};
    const main=object(values)&&typeof values.main==="boolean"?values.main:null;
    const control=object(values)&&typeof values.control==="boolean"?values.control:null;
    const observed=comparison.status==="OBSERVED_PAIR";
    const assertion=result.plan_observations.assertion;
    if(observed&&(main===null||control===null||!object(assertion)||assertion.authority!=="VERSION_BOUND_RULE_ASSERTION"||
      assertion.obligation_ref!==plan.obligation_ref||boolean(assertion.expected)!==expected||assertion.satisfied!==(main===expected)))
      return {status:"NATIVE_PAIR_SCOPE_CONFLICT"};
    observations.push({side,main,control,forecast_main:forecasts[side],
      forecast_matches:observed?main===forecasts[side]:null,assertion_satisfied:observed?main===expected:null,qa_result:result.scoped_result});
  }
  return {status:comparison.status,source:"REAUTHORIZED_INDEPENDENT_PHASE_ORIGINALS",requirement_ref:plan.requirement_ref,
    obligation_ref:plan.obligation_ref,observation_field:plan.observation_field,main_case:plan.main_case,control_case:plan.control_case,
    rule_expected_main:expected,observations,full_requirement_verified:false};
}

/** 运维审计使用刚重验的原件。只有同一案例、阶段的两侧原件均在场，才比较待审项。 */
export function auditWordingReview(task:PhaseResultReviewBundle) {
  if(task.phase_result_source.review_profile!==saasWordingReviewProfile)return;
  const paired=phaseMaterial(task,0)?.value.wording_review,plan=phaseMaterial(task,1)?.value;
  if(!object(paired)||paired.semantic_verdict!=="NOT_EVALUATED"||!plan)return;
  const notes=[];
  for(const [side,index,commit] of [["baseline",2,task.baseline_sha],["candidate",3,task.candidate_sha]] as const) {
    const material=phaseMaterial(task,index),review=material?.value.wording_review;
    if(!material||!object(review)||review.candidate_sha!==commit||review.independent_qa!==material.value.original_ref||
      !Array.isArray(review.cases))return;
    const stages=new Map<string,{flags:string[];complete:boolean;aligned:boolean}>();
    for(const label of [plan.main_case,plan.control_case]) {
      const trial=review.cases.find(row=>object(row)&&row.case===label);
      if(typeof label!=="string"||!object(trial)||!object(trial.stages))return;
      for(const stage of ["initial","after_seal"]) {
        const observation=trial.stages[stage];
        if(!object(observation)||!Array.isArray(observation.gaps)||!Array.isArray(observation.qa_review_items)||
          !observation.qa_review_items.every(code=>typeof code==="string"&&/^[A-Z_0-9]{1,100}$/.test(code)))return;
        stages.set(label+"/"+stage,{flags:observation.qa_review_items,complete:observation.gaps.length===0,
          aligned:observation.provider_text_equals_stored===true&&observation.stored_text_in_private_note===true});
      }
    }
    notes.push({side,ref:material.ref,stages});
  }
  const [baseline,candidate]=notes;
  const flagged=[];
  for(const [caseStage,row] of candidate!.stages) {
    const before=baseline!.stages.get(caseStage);
    // 观察缺失时，保留当前提醒并标明比较覆盖不足。基线无标记只说明该阶段没触发相同提醒。
    for(const code of row.flags)flagged.push({case_stage:caseStage,code,candidate_material_ref:candidate!.ref,
      baseline_material_ref:baseline!.ref,baseline_flag_observed:before?.complete&&row.complete?before.flags.includes(code):null});
  }
  return {status:"ORIGINAL_WORDING_FLAGS_REVIEWED",wording_evidence_digest:paired.wording_evidence_digest,
    observations:notes.map(({side,stages})=>({side,stage_count:stages.size,alignments:[...stages.values()].filter(item=>item.aligned).length})),
    candidate_review_items:flagged,semantic_verdict:"NOT_EVALUATED",current_candidate_coverage:[],release_authorized:false};
}
