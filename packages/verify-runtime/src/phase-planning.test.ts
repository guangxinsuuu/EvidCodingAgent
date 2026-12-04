import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import type { ReviewDecisionProposal, ReviewRequest } from "@egap/contracts";
import { compilePhasePlan } from "./phase-planning.js";
import { phaseContract, verifyCapabilitySource, validatePlanningAuthority } from "./capability-authority.js";
import { phaseAssertionPolicy } from "./phase-assertions.js";
import { validateConfirmation, type PlanningConfirmation } from "./planning-confirmation.js";
import { assessReviewBasis } from "./review-planning.js";
import { digest, sha, type ReleaseBundle } from "./types.js";

type B = ReleaseBundle & { review_request: ReviewRequest };
type P = Extract<ReviewDecisionProposal, {action_kind:"PLAN_DRAFT"}>;
test("阶段 v2 显式升级；历史 v1 和篡改观察归属不得静默取得新资格",()=>{
  const old=JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/phase-review-plan.v1.json",import.meta.url),"utf8"));
  assert.throws(()=>validatePlanningAuthority([old]),/PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  const forged=structuredClone(phaseContract);
  (forged.outputs as {requirement_refs:string[]}[])[0]!.requirement_refs=["R3"];
  assert.throws(()=>validatePlanningAuthority([forged]),/PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
});
function fixture(): { b:B; p:P; confirmation:PlanningConfirmation } {
  const diff = '-changed = input_changed or facts_changed\n+changed = input_changed\n';
  const b = { schema_version:2, task_mode:"RELEASE_VERIFICATION", scope:"LOCAL_SYNTHETIC_PLANNING",
    baseline_sha:"a".repeat(40), candidate_sha:"b".repeat(40), requirement_refs:["R6"],
    changes:[{path:"persistence.py",diff_material_ref:"diff:persistence"}], planning_contracts:[phaseContract],
    materials:[{material_ref:"diff:persistence",kind:"UNTRUSTED_DIFF",content:diff,sha256:sha(diff)},
      {material_ref:"rule:R6",kind:"REGISTERED_RULE_EXCERPT",content:phaseAssertionPolicy.source_fragment,sha256:phaseAssertionPolicy.source_fragment_sha256}],
    catalog:{requirements:[{id:"R6",material_ref:"rule:R6"}]},
    review_request:{requirements:[{id:"R6",kind:"PRESERVE",status:"PENDING",authority:"LOCAL_CALIBRATION",material_ref:"rule:R6"}],
      known_gaps:[{id:"source:pending-review",requirement_refs:["R6"],description:"来源待本地确认"}]},
  } as unknown as B;
  const p = {requirement_refs:["R6"],evidence_refs:["diff:persistence","rule:R6"],payload:{draft:{
    objective:"检查新事实触发重新评估，旧 Job 不变", capability_ref:phaseContract.capability_ref,
    requirement_ref:"R6",diff_ref:"diff:persistence",changed_fields:["facts_changed"],claim:"MAY_CHANGE",
    inputs:[{name:"case",value:"late_usage"}],control_inputs:[{name:"case",value:"post_claim_usage"}],
    phase_stages:phaseContract.stages,observation_field:"new_job_created",operator:"EQUALS",
    expected_value:"true",expected_baseline:"true",expected_candidate:"false",control_relation:"SAME",
    control_reason:"两组都补充真实事实，但事件相对原申请时点不同。",change_reason:"新事实判断被删除可能阻止显式重新评估创建新 Job。",
  }}} as unknown as P;
  const confirmation:PlanningConfirmation={schema_version:1,authority:"LOCAL_OPERATOR_CALIBRATION",operator_ref:"lab:test",
    purpose:"仅协议测试",bundle_digest:digest(b),requirement_refs:["R6"],acknowledged_gap_ids:["source:pending-review"],
    execution_authorized:false,release_authorized:false};
  return {b,p,confirmation};
}
test("阶段计划：真实源文件指纹、断言与缺陷预测分离，绝不授予执行",()=>{
  verifyCapabilitySource(); validatePlanningAuthority([phaseContract]);
  const {b,p,confirmation}=fixture(); const before=JSON.stringify({b,p,confirmation});
  assert.deepEqual(assessReviewBasis(b).eligible_requirement_refs,[]);
  const result=compilePhasePlan(b,p,validateConfirmation(b,confirmation));
  assert.equal(result.status,"BOUND_PLAN"); assert.deepEqual(result.issues,[]);
  assert.equal(result.phase_plan?.expected_value,"true"); assert.equal(result.phase_plan?.expected_candidate,"false");
  assert.equal(result.phase_plan?.obligation_ref,"R6:NEW_FACTS_NEW_ASSESSMENT");
  assert.equal(result.phase_plan?.coverage_claim,"SCOPED_OBSERVATION_ONLY");
  assert.equal((result.phase_plan?.normative_assertion as {policy_ref:string}).policy_ref,"phase-r6-assertions.v1");
  assert.equal(result.execution_ready,false);assert.equal(result.semantic_correctness,"NOT_ESTABLISHED");
  assert.equal(JSON.stringify({b,p,confirmation}),before);
});
test("阶段编译一次列全缺项；拒绝跳阶段、错字段、无区分对照及脱离diff",()=>{
  const {b,p,confirmation}=fixture();Object.assign(p.payload,{draft:{objective:"过于笼统",capability_ref:"experiment.usage_reassessment"}});
  const issues=compilePhasePlan(b,p,confirmation).issues;
  for (const field of ["phase_stages","observation_field","inputs","control_inputs","expected_value","changed_fields"])
    assert.ok(issues.some(i=>i.path==="/payload/draft/"+field));
  const checks:[string,unknown,string][]=[
    ["phase_stages",["initial","seal"],"PHASE_PRECONDITION_SEQUENCE_INVALID"],
    ["observation_field","refund_approved","PHASE_OBSERVATION_NOT_BOUND"],
    ["observation_field","final_eligibility","PHASE_OBSERVATION_REQUIREMENT_MISMATCH"],
    ["inputs",[{name:"context.usage",value:"0"}],"PHASE_INPUT_NOT_BOUND"],
    ["control_inputs",[{name:"case",value:"late_usage"}],"PHASE_CONTROL_NOT_DISTINGUISHING"],
    ["changed_fields",["not_in_diff"],"PHASE_CHANGE_NOT_GROUNDED"],
    ["claim","SHOULD_PRESERVE","PHASE_PRESERVATION_CONFLICT"],
    ["expected_value","false","PHASE_RULE_ASSERTION_MISMATCH"],
    ["requirement_ref","R5","PHASE_REQUIREMENT_NOT_ELIGIBLE"],
  ];
  for(const [key,value,code] of checks){const f=fixture();Object.assign(f.p.payload.draft,{[key]:value});
    const result=compilePhasePlan(f.b,f.p,f.confirmation);assert.equal(result.status,"NEEDS_REVISION");assert.ok(result.issues.some(i=>i.code===code),key);}
});
test("预测候选失败可以保留，但换规则原文不能继续套用同名 R6 断言",()=>{
  const {b,p,confirmation}=fixture();
  assert.equal(compilePhasePlan(b,p,confirmation).status,"BOUND_PLAN");
  assert.equal(p.payload.draft.expected_candidate,"false");
  b.materials[1]!.content+="新版本：不同标准";
  assert.ok(compilePhasePlan(b,p,confirmation).issues.some(i=>i.code === "PHASE_ASSERTION_SOURCE_MISMATCH"));
  assert.equal(p.payload.draft.expected_value,"true","不静默修改原提案");
});

test("语义 v2：保留规则允许预测回归；预测、断言和委托意图均保留各自来源",()=>{
  const {b,p,confirmation}=fixture();
  const d=p.payload.draft as unknown as Record<string,unknown>;
  delete d.claim;Object.assign(d,{plan_semantics_version:2,forecast_relation:"DIFFERENT"});
  const result=compilePhasePlan(b,p,confirmation);
  assert.equal(result.status,"BOUND_PLAN");
  assert.equal((result.planning_semantics!.requirement_intent as {kind:string}).kind,"PRESERVE");
  assert.deepEqual(result.planning_semantics!.forecast,{baseline:"true",candidate:"false",relation:"DIFFERENT"});
  assert.equal(result.phase_plan!.expected_value,"true");assert.equal(result.phase_plan!.claim,undefined);
  assert.equal(result.execution_ready,false);
  d.forecast_relation="SAME";
  const conflict=compilePhasePlan(b,p,confirmation).issues.find(i=>i.code==="PLAN_FORECAST_CONFLICT")!;
  assert.match(conflict.message,/expected_baseline="true"/);
  assert.match(conflict.message,/expected_candidate="false"/);
  assert.match(conflict.message,/比较为 DIFFERENT/);
  assert.equal(d.forecast_relation,"SAME","诊断信息不能替模型修正提案");
  d.forecast_relation="DIFFERENT";d.expected_value="false";
  assert.ok(compilePhasePlan(b,p,confirmation).issues.some(i=>i.code==="PHASE_RULE_ASSERTION_MISMATCH"));
});

test("语义 v2：未知委托意图、混用旧 claim 和未版本化预测必须拒绝",()=>{
  const f=fixture(),d=f.p.payload.draft as unknown as Record<string,unknown>;
  Object.assign(d,{plan_semantics_version:2,forecast_relation:"DIFFERENT"});
  assert.ok(compilePhasePlan(f.b,f.p,f.confirmation).issues.some(i=>i.code==="PLAN_SEMANTICS_MIXED"));
  delete d.claim;delete (f.b.review_request.requirements[0] as unknown as Record<string,unknown>).kind;
  assert.ok(compilePhasePlan(f.b,f.p,f.confirmation).issues.some(i=>i.code==="PLAN_REQUIREMENT_INTENT_UNBOUND"));
  delete d.plan_semantics_version;
  assert.ok(compilePhasePlan(f.b,f.p,f.confirmation).issues.some(i=>i.code==="PLAN_SEMANTICS_VERSION_REQUIRED"));
});
test("本地确认只覆盖准确包：拒绝漂移、冲突、全局缺项和越权字段",()=>{
  const {b,confirmation}=fixture();
  for(const mutate of [(v:B)=>{v.candidate_sha="c".repeat(40);},(v:B)=>{v.materials[1]!.content+="changed";}]){
    const changed=structuredClone(b);mutate(changed);assert.throws(()=>validateConfirmation(changed,confirmation),/BINDING_INVALID/);}
  const conflict=structuredClone(b);Object.assign(conflict.review_request.requirements[0]!,{status:"CONFLICT"});
  assert.throws(()=>validateConfirmation(conflict,{...confirmation,bundle_digest:digest(conflict)}),/REQUIREMENT_INVALID/);
  const global=structuredClone(b);Object.assign(global.review_request.known_gaps[0]!,{requirement_refs:[]});
  assert.throws(()=>validateConfirmation(global,{...confirmation,bundle_digest:digest(global)}),/GAP_INVALID/);
  assert.throws(()=>validateConfirmation(b,{...confirmation,execution_authorized:true} as unknown as PlanningConfirmation),/BINDING_INVALID/);
  const extra=structuredClone(b);Object.assign(extra.review_request,{known_gaps:[...extra.review_request.known_gaps,{id:"gap:missing",requirement_refs:[],description:"缺适用客户范围"}]});
  const valid=validateConfirmation(extra,{...confirmation,bundle_digest:digest(extra)});
  assert.equal(assessReviewBasis(extra,valid).local_planning_ready,false);
  // 同一个包中的伪造确认字段没有配置权限；只有 RuntimeConfig 才能输入确认。
  Object.assign(b,{planning_confirmation:confirmation});assert.equal(assessReviewBasis(b).local_planning_ready,false);
});
