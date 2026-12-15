import {randomUUID} from "node:crypto";
import {digest} from "@egap/verify-runtime/review-inputs";
import {forecastFixture} from "./r6-forecast-test-fixture.js";
import {compareR6Forecast} from "./r6-forecast-review.js";

/** 仿造两次独立实验。旧原件的候选角色 C0 才是这次修复计划要求的基线。 */
export function baselineHistoryFixture(extraInput=false) {
  const f=forecastFixture(true),labels=["late_usage","post_claim_usage"];
  const specs=(start:string)=>labels.map(label=>({label,period_start:start,payment:"synthetic",
    ...(extraInput?{unregistered_private_example:start}:{})}));
  const priorSpecs=specs("2026-02-01T00:00:00Z"),repairSpecs=specs("2026-02-05T00:00:00Z");
  function priorSide(name:string,version:{commit:string;tree:string},after:boolean) {
    const observations=labels.map(label=>({case:label,before_reevaluation:true,after_reevaluation:after,
      early_operation_ref:digest([name,label,"a"]),late_operation_ref:digest([name,label,"b"]),
      early_receipt_sha256:digest([name,label,"c"]),late_receipt_sha256:digest([name,label,"d"])}));
    return {commit:version.commit,tree:version.tree,trial_id:"r6-replay-"+digest(name).slice(0,24),
      scenario_specs_sha256:digest(priorSpecs),recorded_executor_sha256:f.source.sides.candidate.recorded_executor_sha256,
      originals_sha256:digest(observations),observations};
  }
  const old={schema_version:1,status:"POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS",scope:"GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN",
    run_id:randomUUID(),baseline_sha:f.source.baseline_sha,candidate_sha:f.source.repair_input.commit,accepted_plan_binding_sha256:digest("prior plan"),
    sides:{baseline:priorSide("first/B",f.source.sides.baseline,true),candidate:priorSide("first/C0",f.source.repair_input,false)},
    before_reevaluation_control_preserved:true,forecast_matched:{baseline:true,candidate:false},candidate_control_forecast_matched:true,
    scoped_counterexample:true,executed_by_this_plan:true,release_authorized:false,current_candidate_coverage:[],final_eligible:false,
    execution_permit_id:randomUUID(),execution_permit_binding_sha256:digest("prior permit"),github_approval:{approval_binding_sha256:digest("prior approval"),
      source:{kind:"GITHUB_PULL_REQUEST",repository_id:"31",installation_id:"19",pull_request:42,target_ref:"refs/heads/main",target_commit:f.source.baseline_sha}}};
  const prior={comparison:{...old,readback_sha256:digest(old)},scenario_specs:priorSpecs,installation:{schema_version:1,
    github_execution_file:"/installation/synthetic",plan:{run_id:old.run_id,candidate_sha:old.candidate_sha,baseline_sha:old.baseline_sha,
      bundle_digest:digest("old task")}}};
  const {readback_sha256:_original,...repair}=f.source;
  repair.original_comparison_sha256=prior.comparison.readback_sha256;
  for(const side of Object.values(repair.sides))side.scenario_specs_sha256=digest(repairSpecs);
  const current={...repair,readback_sha256:digest(repair)},installation={...f.installation,readback_sha256:current.readback_sha256};
  return {sources:{plan:f.review,original:current,comparison:compareR6Forecast(f.review,current,installation)},prior,repairSpecs};
}
