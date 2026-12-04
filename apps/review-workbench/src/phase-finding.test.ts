import test from "node:test";
import assert from "node:assert/strict";
import {assessPhaseFinding,validatePhaseFindingPolicy,digest,type Json} from "@egap/verify-runtime/review-inputs";
import {findingFixture,readFindingState} from "./phase-finding-test-fixtures.js";

for(const field of ["new_job_created","retry_reused","old_context_unchanged"])test("限定反例绑定规则与原 QA，且不继承预测、根因或发布资格: "+field,async()=>{
  const f=findingFixture(field),bundle=await f.assemble(),state=readFindingState(bundle);
  const before=digest({bundle,state}),assessment=assessPhaseFinding(bundle,state);
  assert.equal(assessment.status,"SCOPED_FAILURE_SUPPORTED",assessment.reason);const basis=assessment.basis!;
  assert.equal(basis.baseline_relation,"BASELINE_SATISFIES_CANDIDATE_VIOLATES");
  assert.equal(basis.candidate_sha,bundle.candidate_sha);assert.equal(basis.run_id,state.run_id);
  assert.equal(basis.observation_field,field);assert.equal(basis.failure_attribution,"NOT_ESTABLISHED");
  for(const key of ["model_forecast_is_evidence","full_requirement_verified","repair_authorized","release_authorized","final_eligible"])assert.equal(basis[key],false);
  assert.equal(basis.evidence_material_refs.length,6);assert.ok(basis.read_receipt_refs.length>=5);
  const {ref,digest:fingerprint,...facts}=basis;assert.equal(fingerprint,digest(facts));assert.equal(ref,"finding-basis:"+fingerprint);
  assert.equal(digest({bundle,state}),before,"纯评估不修改原件或状态");
});

test("两侧都违反时只记录既存行为反例，不能自动归因为新版本回归",async()=>{
  const f=findingFixture("new_job_created",false,false),bundle=await f.assemble();
  const result=assessPhaseFinding(bundle,readFindingState(bundle));
  assert.equal(result.status,"SCOPED_FAILURE_SUPPORTED");assert.equal(result.basis!.baseline_relation,"BOTH_SIDES_VIOLATE");
});
test("仅预测错误、实际满足断言时不得创建 Finding，也不签发 PASS",async()=>{
  const f=findingFixture("new_job_created",true,true),bundle=await f.assemble();
  const result=assessPhaseFinding(bundle,readFindingState(bundle));
  assert.equal(result.status,"NO_CANDIDATE_ASSERTION_FAILURE");assert.equal(result.basis,undefined);
});

for(const fault of ["no_reads","partial","unknown","wrong_transport","wrong_fragment","wrong_provenance","old_epoch","new_epoch","other_run","rule_unread","rule_unconfirmed"])
  test("不完整或不属于当前审查的读取不能形成反例: "+fault,async()=>{
    const bundle=await findingFixture().assemble(),state=readFindingState(bundle);
    const r=state.read_receipts.find(r=>r.transport==="MCP_PHASE_RESULT")!;
    if(fault==="no_reads")state.read_receipts=[];
    if(fault==="partial")state.read_receipts=state.read_receipts.filter(x=>x!==r);
    if(fault==="unknown")r.status="UNKNOWN";
    if(fault==="wrong_transport")r.transport="PINNED_MEMORY";
    if(fault==="wrong_fragment")r.fragment_sha256="0".repeat(64);
    if(fault==="wrong_provenance")r.provenance={...(r.provenance as Json),parent_run_id:state.run_id};
    if(fault==="old_epoch")r.candidate_epoch=0;
    if(fault==="new_epoch") {state.candidate_epoch=2;state.read_receipts.forEach(x=>x.candidate_epoch=2);}
    if(fault==="other_run")state.run_id=bundle.phase_result_source!.parent_run_id;
    if(fault==="rule_unread")state.read_receipts=state.read_receipts.filter(x=>x.material_ref!=="rule:R6");
    if(fault==="rule_unconfirmed")bundle.review_request={...bundle.review_request!,requirements:[{...bundle.review_request!.requirements[0]!,status:"PENDING"}]};
    const result=assessPhaseFinding(bundle,state);assert.notEqual(result.status,"SCOPED_FAILURE_SUPPORTED");assert.equal(result.basis,undefined);
  });

const faults:Record<string,(e:Json)=>void>={
  observation_incomplete:e=>((e.sides as Json).candidate as Json).plan_observations={status:"INCOMPLETE"},
  qa_incomplete:e=>((e.qa_follow_up as Json).candidate as Json).incomplete_cases=["missing_j2"],
  gaps:e=>((e.sides as Json).candidate as Json).gaps=["environment_unavailable"],
  assertion_wrong_value:e=>((((e.sides as Json).candidate as Json).plan_observations as Json).assertion as Json).expected="false",
  forged_pair:e=>((e.comparison as Json).actual as Json).candidate={main:true,control:true},
  missing_original_failure:e=>((e.qa_follow_up as Json).candidate as Json).failed_checks=[],
  unrelated_qa_failure:e=>(((e.qa_follow_up as Json).candidate as Json).failed_checks as Json[]).push({label:"late_usage",stage:"initial",name:"subscription_available",status:"FAIL"}),
  wrong_case:e=>(((e.qa_follow_up as Json).candidate as Json).failed_checks as Json[])[0]!.label="post_claim_usage",
  wrong_stage:e=>(((e.qa_follow_up as Json).candidate as Json).failed_checks as Json[])[0]!.stage="initial",
  model_assertion:e=>(e.plan as Json).normative_assertion={expected_value:"false"},
  wrong_candidate_plan:e=>(e.plan as Json).candidate_sha="0".repeat(40),
  missing_stage:e=>(e.plan as Json).stages=[],
  duplicated_control:e=>(e.plan as Json).control_case="late_usage",
  undeclared_diff:e=>(e.plan as Json).diff_ref="diff:other",
};
for(const [fault,mutate] of Object.entries(faults))test("来源原件内部矛盾或前提错误保留为调查项: "+fault,async()=>{
  const f=findingFixture();mutate(f.original.evidence as Json);
  const bundle=await f.assemble(),result=assessPhaseFinding(bundle,readFindingState(bundle));
  assert.notEqual(result.status,"SCOPED_FAILURE_SUPPORTED");assert.equal(result.basis,undefined);
});
test("finding 规则的空映射、错误权限域和未知观察不得安装",()=>{
  validatePhaseFindingPolicy();
  for(const bad of [{},{id:"phase-r6-finding.v1",authority_scope:"MODEL_APPROVED"}])assert.throws(()=>validatePhaseFindingPolicy(bad));
});
