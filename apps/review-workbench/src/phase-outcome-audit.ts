import {digest,type Json,type PhaseResultReviewBundle} from "@egap/verify-runtime/review-inputs";

const object=(value:unknown):value is Json=>!!value&&typeof value==="object"&&!Array.isArray(value);
function boolean(value:unknown):boolean|null {
  if(value===true||value==="true")return true;
  if(value===false||value==="false")return false;
  return null;
}

/**
 * 阶段审计 → 重新授权的配对原件 → 规则期望、Agent 预测和实际观察三列。
 * 只核对布尔观察。未知值不计为预测命中。观察可用也不意味着选测有效、模型登记了 Finding 或候选通过。
 */
export function auditNativePhaseOutcome(task:PhaseResultReviewBundle) {
  const [pairInput,planInput]=task.phase_result_source.materials;
  const decode=(item:typeof pairInput)=>{
    const material=task.materials.find(row=>row.material_ref===item?.material_ref&&row.sha256===item.sha256);
    if(!material)return;
    const record:unknown=JSON.parse(material.content);
    return object(record)?record:undefined;
  };
  const pair=decode(pairInput),plan=decode(planInput);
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
