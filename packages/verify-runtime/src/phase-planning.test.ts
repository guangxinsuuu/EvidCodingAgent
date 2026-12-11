import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import type { ReviewDecisionProposal, ReviewRequest } from "@egap/contracts";
import { compilePhasePlan } from "./phase-planning.js";
import { compileProfiledPhasePlan } from "./profiled-phase-planning.js";
import { installedPlanning, phaseContract, planningContractView, verifyCapabilitySource, validatePlanningAuthority } from "./capability-authority.js";
import { PlanningCapabilityRegistry } from "./planning-capability-registry.js";
import { phaseAssertionPolicy } from "./phase-assertions.js";
import { validateConfirmation, type PlanningConfirmation } from "./planning-confirmation.js";
import { assessReviewBasis } from "./review-planning.js";
import { investigatedCapabilityImpacts, sourceSummaryForPlanning } from "./capability-selection.js";
import { reviewWorkingEvidence } from "./working-evidence.js";
import { saasPostReevaluationPlanning } from "./business-packs/saas-post-reevaluation-planning.js";
import { canDeclareCapabilityGap } from "./capability-gap.js";
import { digest, sha, type Json, type Material, type ReleaseBundle, type RunState } from "./types.js";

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
  assert.deepEqual(installedPlanning.compile(b,p,confirmation),result);
  assert.equal(result.status,"BOUND_PLAN"); assert.deepEqual(result.issues,[]);
  assert.equal(result.phase_plan?.expected_value,"true"); assert.equal(result.phase_plan?.expected_candidate,"false");
  assert.equal(result.phase_plan?.obligation_ref,"R6:NEW_FACTS_NEW_ASSESSMENT");
  assert.equal(result.phase_plan?.coverage_claim,"SCOPED_OBSERVATION_ONLY");
  assert.equal(result.phase_plan?.fixture_digest, (planningContractView(phaseContract).fixture_inputs as Json).fixture_digest);
  assert.equal((result.phase_plan?.normative_assertion as {policy_ref:string}).policy_ref,"phase-r6-assertions.v1");
  assert.equal(result.execution_ready,false);assert.equal(result.semantic_correctness,"NOT_ESTABLISHED");
  assert.equal(JSON.stringify({b,p,confirmation}),before);
});

test("R6 重评后重放使用独立合同和主对照，拒绝省略真实 J2 观察",()=>{
  const {b,p,confirmation}=fixture(), contract=saasPostReevaluationPlanning.contract;
  b.planning_contracts=[contract];
  b.changes[0]!.path=(contract.change_paths as string[])[0];
  const editable=p.payload.draft as unknown as Json;
  const main=[{name:"replay_phase",value:"after_reevaluation"}], control=[{name:"replay_phase",value:"before_reevaluation"}];
  Object.assign(editable,{capability_ref:contract.capability_ref,phase_stages:contract.stages,observation_field:"original_job_reused",
    inputs:main,control_inputs:control,control_relation:"DIFFERENT",
    control_reason:"同一原键在两个分别观察的阶段，前一阶段只有 J1。",
    change_reason:"最新评估的选择会在 J2 存在时影响原键返回的 Job。"});
  const result=installedPlanning.compile(b,p,confirmation);
  assert.equal(result.status,"BOUND_PLAN");
  assert.equal(result.phase_plan?.expected_candidate,"false");
  assert.equal(result.phase_plan?.expected_value,"true");
  assert.equal(result.phase_plan?.required_predecessor_stage,"observe.j2");
  assert.equal(result.phase_plan?.observation_stage,"observe.original.after_replay");
  assert.equal(result.dispatch_qualified,false);
  assert.equal(compilePhasePlan(b,p,confirmation).status,"NEEDS_REVISION");
  editable.phase_stages=(contract.stages as string[]).filter(stage=>stage!=="observe.j2");
  assert.ok(installedPlanning.compile(b,p,confirmation).issues.some(issue=>issue.code==="PHASE_PRECONDITION_SEQUENCE_INVALID"));
  editable.phase_stages=contract.stages; editable.inputs=control; editable.control_inputs=main;
  assert.ok(installedPlanning.compile(b,p,confirmation).issues.some(issue=>issue.code==="POST_REEVALUATION_REPLAY_ROLES_INVALID"));
});

test("R6 已读的最新 Job 覆盖已有前后对照，不能把实际未执行写成接口缺口",()=>{
  const {b,confirmation}=fixture(), contract=saasPostReevaluationPlanning.contract;
  const path=(contract.change_paths as string[])[0]!, ref="structure:r6-replay";
  b.planning_contracts=[contract];
  Object.assign(b.changes[0]!,{path,source_structure_material_ref:ref});
  b.materials[0]!.path=path;
  const content=[{schema_version:1},{side:"baseline"},{scope:"IntegrationStore.operation",start_line:20,end_line:24},
    {side:"candidate"},{scope:"IntegrationStore.operation",start_line:20,end_line:30,changed_lines:[24,26]},
    {kind:"ASSIGN",line:24,expression_truncated:false,expression:"current = conn.execute('SELECT latest.job_id FROM support_jobs original JOIN support_jobs latest ORDER BY latest.ticket_revision DESC LIMIT 1').fetchone()"},
    {kind:"ASSIGN",line:26,expression_truncated:false,expression:"row['job_id'] = current['job_id']"}]
    .map(row=>JSON.stringify(row)).join("\n");
  const sha256=sha(content);
  b.materials.push({path,kind:"STATIC_SOURCE_STRUCTURE",material_ref:ref,title:"重放结构",git_commit:b.candidate_sha,content,sha256});
  const state={candidate_epoch:1,review_planning_mode:"CAPABILITY_FIRST",planning_confirmation:{...confirmation,bundle_digest:digest(b)},
    hypotheses:[{id:"H1",status:"OPEN",evidence_refs:["diff:persistence"]}],read_receipts:[]} as unknown as RunState;
  assert.deepEqual(investigatedCapabilityImpacts(b,state,"diff:persistence"),[]);
  state.read_receipts.push({status:"COMPLETED",candidate_epoch:1,material_ref:ref,receipt_ref:"read:r6",
    git_commit:b.candidate_sha,start_line:1,end_line:content.split("\n").length,content,source_sha256:sha256,fragment_sha256:sha256});
  const [signal]=investigatedCapabilityImpacts(b,state,"diff:persistence");
  assert.equal(signal?.required_stage,"observe.j2");
  assert.deepEqual((signal?.plan_input_contrast as Json)?.distinguishing_values,["after_reevaluation"]);
  assert.equal(canDeclareCapabilityGap(b,state,["R6"]),false);
});

test("已登记的两组输入只改变事件相对于原申请的时点，保留原生聚合口径", () => {
  const inputs = planningContractView(phaseContract).fixture_inputs as Json;
  const profiles = inputs.profiles as Json[];
  assert.deepEqual(profiles.map(row => [row.case, row.event_time_vs_original_claim, row.native_period_units_target_after_delivery,
    row.claim_window_units_in_registered_coverage]), [
    ["late_usage", "BEFORE", "1", "1"],
    ["post_claim_usage", "AFTER", "1", "0"],
  ]);
  assert.equal(inputs.authority, "REGISTERED_INPUTS_AND_SOURCE_PRECONDITIONS");
  profiles[0]!.claim_window_units_in_registered_coverage = "999";
  const original = planningContractView(phaseContract).fixture_inputs as Json;
  assert.equal((original.profiles as Json[])[0]!.claim_window_units_in_registered_coverage, "1");
});

test("客服用量返回值提示需要当前候选的完整语法 READ，复杂控制流保留调查",()=>{
  const {b}=fixture(),diff="diff:persistence";
  const path="services/genai-support-sut/src/genai_support/integrations/commercial.py";
  const material:Material={path,kind:"STATIC_SOURCE_STRUCTURE",material_ref:"structure:commercial",title:"用量返回关系",
    git_commit:b.candidate_sha,content:"",sha256:""};
  Object.assign(b.changes[0]!,{path,source_structure_material_ref:material.material_ref});
  b.materials[0]!.path=path;b.materials.push(material);
  const state={run_id:"saas-usage-view",candidate_epoch:1,read_receipts:[],review_planning_mode:"CAPABILITY_FIRST"} as unknown as RunState;
  const marker=(side:string)=>({side,changed_source_lines:[15],changes_truncated:false});
  const sourceRow=(line:number,kind:string,expression:string)=>({line,kind,expression,expression_truncated:false,enclosing:[]});
  const assignment="inside = sum(row.units for row in expected if row.occurred_at <= end)";
  const rows=[{schema_version:1},marker("baseline"),{scope:"_coverage_units",start_line:10,end_line:15},
    sourceRow(11,"ASSIGN",assignment),sourceRow(12,"ASSIGN","global_units = sum(row.units for row in expected)"),
    sourceRow(15,"RETURN","inside"),marker("candidate"),{same_baseline_rows:[1,3]},sourceRow(15,"RETURN","global_units")];
  const read=(source:object[])=>{
    const content=source.map(row=>JSON.stringify(row)).join("\n");
    material.content=content;material.sha256=sha(content);
    return {status:"COMPLETED",candidate_epoch:1,receipt_ref:"read:commercial",material_ref:material.material_ref,
      source_sha256:material.sha256,fragment_sha256:material.sha256,git_commit:b.candidate_sha,start_line:1,end_line:source.length,content};
  };
  const impacts=()=>investigatedCapabilityImpacts(b,state,diff);
  const exact=read(rows);
  assert.deepEqual(impacts(),[]);
  state.read_receipts=[{...exact,candidate_epoch:0}];
  assert.deepEqual(impacts(),[]);
  const partial=exact.content.split("\n").slice(0,-1).join("\n");
  state.read_receipts=[{...exact,end_line:rows.length-1,content:partial,fragment_sha256:sha(partial)}];
  assert.deepEqual(impacts(),[]);
  state.read_receipts=[exact];
  const [result]=impacts();
  assert.equal(result?.kind,"USAGE_COVERAGE_RETURN_SOURCE");
  assert.deepEqual(result?.baseline,{return_line:15,returned_name:"inside",assignment_line:11,assignment});
  assert.equal((result?.candidate as Json).returned_name,"global_units");
  assert.equal(result?.source_sha256,material.sha256);
  assert.equal(result?.observation_field,undefined);
  const view=()=>reviewWorkingEvidence(b,state,sourceSummaryForPlanning(b,state));
  const working=view();
  assert.equal(working.receipts[0]?.body_status,"OMITTED_RECALL_AVAILABLE");
  assert.equal(working.recall_windows.length,1);
  assert.equal(working.recall_windows[0]?.receipt_ref,exact.receipt_ref);
  state.latest_feedback={status:"CACHE_REUSED",result:exact};
  assert.equal(view().receipts[0]?.body_status,undefined);
  state.latest_feedback=null;
  // 有复杂的作用域标记时保留旧读证路径，不输出看似确定的数据流关系。
  state.read_receipts=[read([...rows.slice(0,-1),sourceRow(14,"COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED","Try"),rows.at(-1)!])];
  assert.deepEqual(impacts(),[]);
});

test("第二业务接口探针复用注册和成对编译，不能从任务启用或虚构观察", () => {
  // 此处表达计划形状。归档的 ML 服务没有验证运行资格，也不声称能观测实际模型版本。
  const requirement = "ML.IDEMPOTENCY";
  const ref = "experiment.ml-duplicate-submission";
  const rule = "同一个逻辑请求的重投应返回同一个任务身份。";
  const observation = "same_job";
  const contract = {
    id: "ml-duplicate-submission.protocol-probe.v1", capability_ref: ref, dispatch_enabled: false,
    inputs: [{ name: "submission_pattern", enum: ["repeat_request_id", "distinct_request_id"] }],
    outputs: [{ field: observation, type: "boolean", requirement_refs: [requirement], obligation_ref: "ML.SAME_JOB" }],
    supported_requirements: [requirement], stages: ["prepare", "submit", "submit_again", "observe"],
    preconditions: ["isolated queue", "same model configuration"], cost: { queue_submissions_per_side: 4 },
  };
  const registry = new PlanningCapabilityRegistry([{
    contract,
    sourceScope: "DECLARED_PHASE_RELATION",
    verifyInstalledSource() {},
    describeObservation: () => ({ observation_scope: "Protocol fixture for comparing logical job identities." }),
    planningView: () => structuredClone(contract),
    compileDraft(bundle, proposal, confirmation) {
      return compileProfiledPhasePlan(bundle, proposal, contract, (task, requirementRef, field) => {
        if (requirementRef !== requirement || field !== observation) return { status: "NOT_APPLICABLE" };
        const original = task.materials.find(material => material.material_ref === "rule:ml-idempotency");
        return original?.content === rule && original.sha256 === sha(rule)
          ? { status: "BOUND", assertion: { id: "ML.SAME_JOB", expected_value: "true" } }
          : { status: "SOURCE_MISMATCH" };
      }, confirmation);
    },
  }]);
  const diff = "-existing = store.get_by_request_id(request_id)\n+existing = None\n";
  const bundle = {
    schema_version: 2, baseline_sha: "c".repeat(40), candidate_sha: "d".repeat(40),
    requirement_refs: [requirement], planning_contracts: [contract],
    changes: [{ path: "worker/jobs.py", diff_material_ref: "diff:worker/jobs.py" }],
    materials: [
      { material_ref: "diff:worker/jobs.py", kind: "UNTRUSTED_DIFF", content: diff, sha256: sha(diff) },
      { material_ref: "rule:ml-idempotency", kind: "REGISTERED_RULE_EXCERPT", content: rule, sha256: sha(rule) },
    ],
    catalog: { requirements: [{ id: requirement, material_ref: "rule:ml-idempotency" }] },
    review_request: { known_gaps: [], requirements: [{
      id: requirement, kind: "PRESERVE", status: "CONFIRMED_LOCAL", authority: "LOCAL_CALIBRATION",
      material_ref: "rule:ml-idempotency",
    }] },
  } as unknown as ReleaseBundle;
  const proposal = {
    requirement_refs: [requirement], evidence_refs: ["diff:worker/jobs.py", "rule:ml-idempotency"],
    payload: { draft: {
      objective: "检查重投是否重用同一个任务", capability_ref: ref, requirement_ref: requirement,
      diff_ref: "diff:worker/jobs.py", changed_fields: ["get_by_request_id"],
      inputs: [{ name: "submission_pattern", value: "repeat_request_id" }],
      control_inputs: [{ name: "submission_pattern", value: "distinct_request_id" }],
      phase_stages: contract.stages, observation_field: observation, operator: "EQUALS",
      expected_value: "true", expected_baseline: "true", expected_candidate: "false", control_relation: "SAME",
      control_reason: "两侧使用相同模型和输入，仅改变逻辑请求身份是否重复",
      change_reason: "删除重用已有任务的查询可能导致同个请求创建两个任务",
      plan_semantics_version: 2, forecast_relation: "DIFFERENT",
    } },
  } as unknown as P;
  registry.validateTaskContracts(bundle.planning_contracts);
  const compiled = registry.compile(bundle, proposal);
  assert.equal(compiled.status, "BOUND_PLAN");
  assert.equal(compiled.phase_plan?.main_case, "repeat_request_id");
  assert.equal(compiled.phase_plan?.expected_candidate, "false");
  assert.equal(compiled.phase_plan?.expected_value, "true");
  assert.equal(compiled.execution_ready, false);
  assert.equal(installedPlanning.compile(bundle, proposal).status, "NEEDS_REVISION");
  assert.throws(() => validatePlanningAuthority([contract]), /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);

  const differentObservation = structuredClone(proposal);
  Object.assign(differentObservation.payload.draft, { observation_field: "executed_model_digest" });
  assert.ok(registry.compile(bundle, differentObservation).issues.some(issue => issue.code === "PHASE_OBSERVATION_NOT_BOUND"));
  const falseStandard = structuredClone(proposal);
  Object.assign(falseStandard.payload.draft, { expected_value: "false" });
  assert.ok(registry.compile(bundle, falseStandard).issues.some(issue => issue.code === "PHASE_RULE_ASSERTION_MISMATCH"));
  const swappedContract = { ...bundle, planning_contracts: [{ ...contract, stages: ["submit"] }] };
  assert.equal(registry.compile(swappedContract, proposal).issues[0]?.code, "CAPABILITY_NOT_REGISTERED");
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
