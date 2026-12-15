import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import type {ForecastFollowup,ForecastReviewInput} from "@egap/contracts";
import {assessForecastFollowup,buildForecastTask,digest,forecastCatalogProfile,forecastProfile,type RunState,type Json} from "@egap/verify-runtime/review-inputs";
import {compareR6Forecast} from "./r6-forecast-review.js";
import {reviewRunId} from "./native-replay-run-id.js";

import {forecastFixture as given} from "./r6-forecast-test-fixture.js";

const hex=(n:string)=>digest(n),git=(n:string)=>hex(n).slice(0,40);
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

// 只构造 Gate 实际读取的 Run 字段。TCP、SQLite 回执和 PostgreSQL 结算另有集成测试。
function forecastReadState(task:ForecastReviewInput,change:Json={}):RunState {
  const m=task.materials[0]!;
  return {candidate_epoch:1,read_receipts:[{status:"COMPLETED",transport:"MCP_PLAN_FORECAST",candidate_epoch:1,
    material_ref:m.material_ref,start_line:1,end_line:1,content:m.content,source_sha256:m.sha256,fragment_sha256:m.sha256,
    receipt_ref:"read:"+randomUUID(),proves_scoped_execution_observations:false,...change}]} as unknown as RunState;
}
function taskForComparison(unmatched:boolean) {
  const {review,source,installation}=given(unmatched);
  const report=compareR6Forecast(review,source,installation);
  return {report,task:buildForecastTask(report)};
}

test("协议升级沿用原实验预算身份；原件与判词保持一致，变更提示的任务摘要独立",()=>{
  const {report,task}=taskForComparison(false),updated=buildForecastTask(report,forecastCatalogProfile);
  assert.deepEqual(task.materials,updated.materials);assert.notEqual(digest(task),digest(updated));
  assert.equal(reviewRunId(forecastCatalogProfile,updated.historical_run_id,updated.source_bundle_sha256),
    reviewRunId(forecastProfile,task.historical_run_id,task.source_bundle_sha256));
  assert.throws(()=>buildForecastTask(report,"UNKNOWN_POLICY"),/FORECAST_REVIEW_SCOPE_DENIED/);
});

test("下一项调查只引用本轮完整读取的对应工况及阶段，保留其他可选调查",()=>{
  const {task,report}=taskForComparison(false),state=forecastReadState(task),receipt=String(state.read_receipts[0]!.receipt_ref);
  const pick:ForecastFollowup={row_ref:"post_claim_usage.candidate",receipt_ref:receipt,observed_after:"DID_NOT_REUSE",next_step:"TRACE_CANDIDATE_RETURN"};
  const {proposal}=assessForecastFollowup(task,state,pick);
  assert(proposal);assert.equal(proposal.source_receipt_set_sha256,report.cases[1]!.candidate.receipt!.receipt_set_sha256);
  assert.deepEqual([proposal.application,proposal.dispatch_authorized,proposal.current_candidate_coverage,proposal.release_authorized],
    ["PROPOSAL_ONLY",false,[],false]);
  assert(assessForecastFollowup(task,state,{...pick,next_step:"REVIEW_PAIRED_CASE"}).proposal);
  assert(assessForecastFollowup(task,state,{...pick,row_ref:"late_usage.baseline",observed_after:"UNOBSERVED",next_step:"COMPLETE_MISSING_OBSERVATION"}).proposal);
  assert.equal(assessForecastFollowup(task,state,{...pick,row_ref:"late_usage.candidate",next_step:"REVIEW_PAIRED_CASE"}).issue,"CHOOSE_A_STEP_SUPPORTED_BY_THIS_CASE_AND_SIDE");
  assert.equal(assessForecastFollowup(task,state,{...pick,observed_after:"REUSED"}).issue,"CHECK_AFTER_VALUE_AND_VERSION_FOR_SELECTED_ROW");
  assert.equal(assessForecastFollowup(task,state,{...pick,receipt_ref:"read:"+randomUUID()}).issue,"CITE_CURRENT_COMPARISON_READ");
  for(const wrong of [{transport:"MCP_COMPONENT_RESULT"},{candidate_epoch:2},{end_line:2},{content:"partial"},{source_sha256:hex("old")}]) {
    const other=forecastReadState(task,wrong);
    assert.equal(assessForecastFollowup(task,other,{...pick,receipt_ref:String(other.read_receipts[0]!.receipt_ref)}).issue,"CITE_CURRENT_COMPARISON_READ");
  }
  assert.throws(()=>buildForecastTask({...report,source_mode:"LIVE_READBACK"}),/FORECAST_FOLLOWUP_INPUT_INVALID/);
});

test("缺少 C0 时只能提出获取准确基线；B 的材料与 C1 的反例均不能代替 C0",()=>{
  const {task}=taskForComparison(true),state=forecastReadState(task),read=String(state.read_receipts[0]!.receipt_ref);
  const payload:ForecastFollowup={row_ref:"late_usage.baseline",receipt_ref:read,observed_after:"VERSION_NOT_TESTED",next_step:"OBTAIN_MATCHING_BASELINE"};
  const decision=assessForecastFollowup(task,state,payload);
  assert(decision.proposal);assert.equal(decision.proposal.source_receipt_set_sha256,null);
  assert.equal(assessForecastFollowup(task,state,{...payload,observed_after:"UNOBSERVED"}).issue,"CHECK_AFTER_VALUE_AND_VERSION_FOR_SELECTED_ROW");
  assert.equal(assessForecastFollowup(task,state,{...payload,row_ref:"post_claim_usage.candidate",observed_after:"DID_NOT_REUSE",next_step:"TRACE_CANDIDATE_RETURN"}).issue,"COMPARISON_NEEDS_ITS_REQUESTED_BASELINE");
});
