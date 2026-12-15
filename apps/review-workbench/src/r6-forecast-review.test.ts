import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {digest,replayCaseScope} from "@egap/verify-runtime/review-inputs";
import {compareR6Forecast} from "./r6-forecast-review.js";

const hex=(n:string)=>digest(n),git=(n:string)=>hex(n).slice(0,40);
function given(unmatched=false){
  const row=(label:string,before:boolean|null,after:boolean|null)=>({case:label,before_reevaluation:before,after_reevaluation:after,
    early_job_role:before===null?null:before?"J1":"J2",observed_job_role:after===null?null:after?"J1":"J2",
    status:after===null?"INCOMPLETE":before&&after?"SCOPED_PRESERVED":"SCOPED_COUNTEREXAMPLE",gaps:after===null?["observe.j2"]:[],
    receipt_set_sha256:digest([label,before,after]),failed_checks:[...(before===false?["early_retry_reuses_original_job"]:[]),
      ...(after===false?["ordinary_retries_reuse_original_job"]:[])]});
  const side=(name:string,observations:ReturnType<typeof row>[])=>({commit:git(name),tree:git(name+"-tree"),trial_id:"r6-replay-"+hex(name).slice(0,24),
    observations,recorded_executor_sha256:hex("runner"),scenario_specs_sha256:hex("cases"),originals_sha256:digest(observations)});
  const b=side("B",[row("late_usage",null,null),row("post_claim_usage",true,true)]);
  const c=side("C1",[row("late_usage",true,false),row("post_claim_usage",false,false)]);
  const previous={commit:git("C0"),tree:git("C0-tree")};
  const raw={schema_version:1,status:"SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS",scope:replayCaseScope,run_id:randomUUID(),sides:{baseline:b,candidate:c},
    repair_input:previous,repair_subject_sha256:hex("repair"),baseline_sha:b.commit,candidate_sha:c.commit,
    case_verdicts:{late_usage:"INCONCLUSIVE",post_claim_usage:"COUNTEREXAMPLE"},source_approval_sha256:hex("approval"),
    source_finding:"replay-finding:"+hex("finding"),original_comparison_sha256:hex("comparison"),accepted_plan_binding_sha256:hex("previous plan"),
    execution_permit_id:randomUUID(),execution_permit_binding_sha256:hex("permit"),execution_permission_now:"REVOKED",
    release_authorized:false,current_candidate_coverage:[],final_eligible:false};
  const source={...raw,readback_sha256:digest(raw)};
  const baseline=unmatched?previous:{commit:b.commit,tree:b.tree};
  const binding={run_id:randomUUID(),baseline_sha:baseline.commit,candidate_sha:c.commit,
    product_binding:{product_id:"evid-support",baseline,candidate:{tree:c.tree,commit:c.commit}},
    plan:{requirement_ref:"R6",main_case:"after_reevaluation",control_case:"before_reevaluation",observation_field:"original_job_reused",
      required_predecessor_stage:"observe.j2",normative_assertion:{expected_value:"true"},expected_baseline:"false",expected_candidate:"true",control_relation:"SAME"}};
  const review={status:"POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION",binding_digest:digest(binding),binding,execution_authorized:false,release_authorized:false};
  const installation={mode:"FROZEN_READBACK" as const,file:"/installation/archive",run_id:raw.run_id,execution_permit_id:raw.execution_permit_id,
    readback_sha256:source.readback_sha256,repair_subject_sha256:raw.repair_subject_sha256};
  return {review,source,installation};
}
test("预测、真实行为与缺项分别对照；两个阶段都失败仍能符合 SAME 预测",()=>{
  const {review,source,installation}=given(),out=compareR6Forecast(review,source,installation);
  assert.deepEqual(out.cases.map(r=>[r.baseline.after_forecast,r.candidate.after_forecast,r.control_relation_forecast,r.paired_business_observation]),[
    ["UNOBSERVED","CONTRADICTED","CONTRADICTED","INCONCLUSIVE"],["CONTRADICTED","CONTRADICTED","CONFIRMED","COUNTEREXAMPLE"]]);
  assert.equal(out.cases[0]!.baseline.observed_after,null);assert.equal(out.cases[1]!.candidate.observed_after,false);
  assert.equal(out.cases[1]!.candidate.receipt?.receipt_set_sha256,source.sides.candidate.observations[1]!.receipt_set_sha256);
  assert.deepEqual(out.current_candidate_coverage,[]);assert.equal(out.executed_by_this_plan,false);assert.equal(out.release_authorized,false);
});
test("同一 C1 的修复差异不能借 B 充当 C0；同一 commit 的 tree 冲突拒收",()=>{
  const {review,source,installation}=given(true),out=compareR6Forecast(review,source,installation);
  assert.equal(out.comparison_scope,"SAME_CANDIDATE_ONLY");
  assert(out.cases.every(r=>r.baseline.after_forecast==="VERSION_NOT_TESTED"&&r.baseline.receipt===null&&r.paired_business_observation==="VERSION_NOT_TESTED"));
  assert(out.cases.every(r=>r.candidate.after_forecast==="CONTRADICTED"));
  const same=given();same.review.binding.product_binding.baseline.tree=git("unexpected");same.review.binding_digest=digest(same.review.binding);
  assert.throws(()=>compareR6Forecast(same.review,same.source,same.installation),/FORECAST_BASELINE_TREE_CHANGED/);
  review.binding.product_binding.candidate.commit=git("another candidate");review.binding_digest=digest(review.binding);
  assert.throws(()=>compareR6Forecast(review,source,installation),/FORECAST_CANDIDATE_CHANGED/);
});
test("独立来源指纹、许可及作用域必须同时匹配；不同工况的回执不可替换",()=>{
  const {review,source,installation}=given();
  for(const changed of [{run_id:randomUUID()},{execution_permit_id:randomUUID()},{readback_sha256:hex("other")},{repair_subject_sha256:hex("subject")}])
    assert.throws(()=>compareR6Forecast(review,source,{...installation,...changed}),/FORECAST_ORIGINAL_NOT_BOUND/);
  source.sides.baseline.observations.reverse();
  assert.throws(()=>compareR6Forecast(review,source,installation),/NATIVE_REPLAY_RESULT_SCOPE_MISMATCH/);
});
