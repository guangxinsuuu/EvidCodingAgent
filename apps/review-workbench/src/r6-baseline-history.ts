import {isAbsolute} from "node:path";
import {digest,replayCaseProfile,type Json} from "@egap/verify-runtime/review-inputs";
import {buildNativeReplayTask} from "./native-replay-result-review.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {readR6ForecastSources} from "./r6-forecast-review.js";

const cases=["late_usage","post_claim_usage"] as const;
const hash=/^[a-f0-9]{64}$/,date=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const fields=new Set(["label","period_start","tenant_id","claim_offset_seconds","contract_kind","lifecycle","payment","payment_currency",
  "usage_events","distractor_units","send_during_prepare"]);
const obj=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
function check(ok:unknown,code:string):asserts ok{if(!ok)throw new Error(code);}
function sha(v:unknown):v is string{return typeof v==="string"&&hash.test(v);}

/** 只比较由两份业务原件分别固定摘要的输入。给 Agent 的投影仅包含发生变化的字段名及账期。 */
function compareScenarioInputs(oldSpecs:unknown,newSpecs:unknown,oldDigest:unknown,newDigest:unknown) {
  check(Array.isArray(oldSpecs)&&Array.isArray(newSpecs)&&oldSpecs.length===2&&newSpecs.length===2&&
    digest(oldSpecs)===oldDigest&&digest(newSpecs)===newDigest,"BASELINE_HISTORY_SCENARIO_BYTES_CHANGED");
  return cases.map((label,i)=>{
    const before=oldSpecs[i],after=newSpecs[i];
    check(obj(before)&&obj(after)&&before.label===label&&after.label===label&&typeof before.period_start==="string"&&
      typeof after.period_start==="string"&&date.test(before.period_start)&&date.test(after.period_start),"BASELINE_HISTORY_SCENARIO_SCOPE_CHANGED");
    const names=new Set([...Object.keys(before),...Object.keys(after)]),known:string[]=[];
    let unknown=false;
    for(const key of names){
      if(Object.hasOwn(before,key)&&Object.hasOwn(after,key)&&digest(before[key])===digest(after[key]))continue;
      if(fields.has(key))known.push(key);else unknown=true;
    }
    // 新增且未登记的字段保留“其他变化”，避免把未知属性的名称或内容带出原件。
    if(unknown)known.push("OTHER_INPUT_FIELDS");
    return {case:label,changed_input_fields:known.sort(),prior_period_start:before.period_start,repair_period_start:after.period_start};
  });
}

interface Sources {plan:Json;original:Json;comparison:Json}
interface Prior {comparison:Json;installation:Json;scenario_specs:unknown}

/** 从 C1 原件反查其真实的前驱，再校验 C0 在旧实验中的角色、Git 树、许可、阶段和原输入。 */
export function compareR6BaselineHistory(s:Sources,prior:Prior,repairSpecs:unknown) {
  const {plan,original:repair,comparison:forecast}=s,old=prior.comparison,configured=prior.installation;
  const binding=plan.binding,product=obj(binding)?binding.product_binding:null,repairInput=repair.repair_input;
  const {review_sha256,...reviewedBody}=forecast;
  check(plan.status==="POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION"&&plan.execution_authorized===false&&plan.release_authorized===false&&
    sha(review_sha256)&&digest(reviewedBody)===review_sha256&&forecast.executed_by_this_plan===false&&forecast.final_eligible===false&&
    obj(product)&&obj(product.baseline)&&obj(product.candidate)&&obj(repairInput)&&obj(binding)&&
    digest(binding)===forecast.plan_binding_sha256&&plan.binding_digest===forecast.plan_binding_sha256&&
    binding.run_id===forecast.plan_run_id&&forecast.comparison_scope==="SAME_CANDIDATE_ONLY"&&
    binding.baseline_sha===forecast.plan_baseline_sha&&binding.candidate_sha===forecast.candidate_sha&&
    product.baseline.commit===repairInput.commit&&product.baseline.tree===repairInput.tree&&repairInput.commit===forecast.plan_baseline_sha&&
    product.candidate.commit===forecast.candidate_sha&&repair.candidate_sha===forecast.candidate_sha&&
    repair.run_id===forecast.source_run_id&&repair.readback_sha256===forecast.source_readback_sha256,"BASELINE_HISTORY_WRONG_PLAN");
  const parent=configured.plan;
  check(configured.schema_version===1&&typeof configured.github_execution_file==="string"&&obj(parent)&&sha(parent.bundle_digest)&&
    old.scope==="GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN"&&obj(old.github_approval)&&obj(old.github_approval.source)&&
    old.github_approval.source.target_commit===old.baseline_sha&&old.executed_by_this_plan===true&&
    parent.run_id===old.run_id&&parent.baseline_sha===old.baseline_sha&&parent.candidate_sha===old.candidate_sha&&
    old.readback_sha256===repair.original_comparison_sha256&&old.candidate_sha===repairInput.commit&&old.baseline_sha===repair.baseline_sha&&
    old.run_id!==repair.run_id&&old.execution_permit_id!==repair.execution_permit_id,"BASELINE_HISTORY_PREDECESSOR_NOT_BOUND");
  buildNativeReplayTask(old,parent.bundle_digest,"GITHUB_R6_NATIVE_REPLAY_RESULT_REVIEW_V1");
  buildNativeReplayTask(repair,String(repair.repair_subject_sha256),replayCaseProfile);
  const oldSides=old.sides as Record<"baseline"|"candidate",Json>,newSides=repair.sides as Record<"baseline"|"candidate",Json>;
  const b=oldSides.baseline,c0=oldSides.candidate,c1=newSides.candidate;
  check(c0.tree===repairInput.tree&&c1.tree===product.candidate.tree&&b.tree===newSides.baseline.tree&&
    new Set([b.trial_id,c0.trial_id,newSides.baseline.trial_id,c1.trial_id]).size===4,"BASELINE_HISTORY_TRIAL_OR_TREE_CHANGED");
  const inputs=compareScenarioInputs(prior.scenario_specs,repairSpecs,c0.scenario_specs_sha256,c1.scenario_specs_sha256);
  const operationIds=new Set<string>();
  const rows=inputs.map((scenario,i)=>{
    const earlier=(c0.observations as Json[])[i]!,later=(c1.observations as Json[])[i]!;
    check(earlier.case===scenario.case&&later.case===scenario.case&&sha(earlier.early_operation_ref)&&sha(earlier.late_operation_ref)&&
      sha(earlier.early_receipt_sha256)&&sha(earlier.late_receipt_sha256)&&sha(later.receipt_set_sha256),"BASELINE_HISTORY_STAGE_RECEIPT_REQUIRED");
    operationIds.add(earlier.early_operation_ref);operationIds.add(earlier.late_operation_ref);
    return {...scenario,prior_baseline:{before:earlier.before_reevaluation,after:earlier.after_reevaluation,
      early_operation_ref:earlier.early_operation_ref,late_operation_ref:earlier.late_operation_ref,
      early_receipt_sha256:earlier.early_receipt_sha256,late_receipt_sha256:earlier.late_receipt_sha256},
      repair_candidate:{before:later.before_reevaluation,after:later.after_reevaluation,receipt_set_sha256:later.receipt_set_sha256}};
  });
  check(operationIds.size===4,"BASELINE_HISTORY_STAGE_RECEIPT_REQUIRED");
  const body={schema_version:1,kind:"R6_REQUESTED_BASELINE_HISTORY",scope:"SEPARATE_NATIVE_RUNS",
    plan_run_id:forecast.plan_run_id,plan_binding_sha256:forecast.plan_binding_sha256,forecast_review_sha256:forecast.review_sha256,
    requested_baseline:{commit:c0.commit,tree:c0.tree,run_id:old.run_id,trial_id:c0.trial_id,permit_id:old.execution_permit_id,
      readback_sha256:old.readback_sha256,scenario_sha256:c0.scenario_specs_sha256,executor_sha256:c0.recorded_executor_sha256},
    repair_candidate:{commit:c1.commit,tree:c1.tree,run_id:repair.run_id,trial_id:c1.trial_id,permit_id:repair.execution_permit_id,
      readback_sha256:repair.readback_sha256,scenario_sha256:c1.scenario_specs_sha256,executor_sha256:c1.recorded_executor_sha256},
    same_executor:c0.recorded_executor_sha256===c1.recorded_executor_sha256,identical_scenarios:c0.scenario_specs_sha256===c1.scenario_specs_sha256,
    rows,requested_pair_executed:false,current_candidate_coverage:[],final_eligible:false,execution_authorized:false,release_authorized:false};
  return {...body,history_sha256:digest(body)};
}

/** 安装侧提供所有路径。通过正常规划读者重验计划；模型只能得到绑定好的历史投影和读取回执。 */
export async function readR6BaselineHistory(filename:string) {
  const config=await readPhasePrivateFile(filename,16_384),v=JSON.parse(config.toString("utf8"));
  const names=["forecast_config_file","prior_comparison_file","prior_installation_file","prior_seed_file","repair_seed_file"] as const;
  check(obj(v)&&v.schema_version===1&&sha(v.expected_forecast_review_sha256)&&Object.keys(v).length===7&&
    names.every(k=>typeof v[k]==="string"&&isAbsolute(v[k] as string)),"BASELINE_HISTORY_INSTALLATION_INVALID");
  const inputs=await Promise.all(names.map((k,i)=>readPhasePrivateFile(String(v[k]),i<3?65_536:262_144)));
  const parse=(i:number)=>JSON.parse(inputs[i]!.toString("utf8"));
  const s=await readR6ForecastSources(String(v.forecast_config_file));
  check(s.comparison.review_sha256===v.expected_forecast_review_sha256,"BASELINE_HISTORY_WRONG_PLAN");
  const report=compareR6BaselineHistory(s,{comparison:parse(1),installation:parse(2),scenario_specs:parse(3).scenario_specs},parse(4).scenario_specs);
  const originals=await Promise.all(names.map((k,i)=>readPhasePrivateFile(String(v[k]),i<3?65_536:262_144)));
  check(config.equals(await readPhasePrivateFile(filename,16_384))&&originals.every((bytes,i)=>bytes.equals(inputs[i]!)),"BASELINE_HISTORY_INSTALLATION_CHANGED");
  return report;
}
