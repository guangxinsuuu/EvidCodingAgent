import assert from "node:assert/strict";
import {investigationReadCatalog,investigationReadingFocus,modelReadWindows} from "./investigation-reading.js";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parseReviewDecisionProposal, reviewDecisionProposalSchema, type ReviewDecisionProposal } from "@egap/contracts";
import { capabilityContract, phaseContract } from "./capability-authority.js";
import { phaseAssertionPolicy } from "./phase-assertions.js";
import { contextRef, contextView } from "./context.js";
import { projectPurePlanContext } from "./decision-prompt.js";
import { allowedReviewActions, capabilityFirst, currentPlanReady, currentSelection, expandReviewModelBody,
  reviewModelSchema, reviewObservationBasis, reviewPlanBasis, reviewProposalError, reviewClarificationPolicy, canReviewRetainedPlan } from "./review-profile.js";
import { digest, sha, type Json, type ReleaseBundle, type RunState } from "./types.js";

type SelectionProposal = Extract<ReviewDecisionProposal, { action_kind: "SELECT_CAPABILITY" }>;
type PlanProposal = Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>;
interface Fixture { bundle: ReleaseBundle; state: RunState; grounded: string[] }

/** 使用真实安装侧合同测试生成接口与状态身份；本文件不执行 SUT，也不评价模型能力。 */
function fixture(purePath = false): Fixture {
  const path = purePath ? String((capabilityContract.entrypoint as Json).path)
    : "services/genai-support-sut/src/genai_support/integrations/persistence.py";
  const diff = "- changed = input_changed or facts_changed\n+ changed = input_changed\n";
  const requirements = ["R3", "R6"];
  const bundle: ReleaseBundle = {
    schema_version: 2, task_mode: "RELEASE_VERIFICATION", scope: "LOCAL_SYNTHETIC_PLANNING", input_provenance: "CALIBRATION_SYNTHETIC",
    goal: "为变化选择实际可用的实验能力", baseline_sha: "a".repeat(40), candidate_sha: "b".repeat(40),
    catalog_commit: "c".repeat(40), catalog_basis_commit: "d".repeat(40), requirement_refs: requirements,
    changes: [{ path, diff_material_ref: "diff:changed" }], planning_contracts: [structuredClone(capabilityContract), structuredClone(phaseContract)],
    materials: [
      { material_ref: "diff:changed", kind: "UNTRUSTED_DIFF", title: "实际差异", git_commit: "b".repeat(40), path, content: diff, sha256: sha(diff) },
      ...requirements.map(ref => ({ material_ref: "rule:" + ref, kind: "REGISTERED_RULE_EXCERPT", title: "本地规则 " + ref,
        git_commit: "d".repeat(40), path: "rules.md", content: ref === "R6" ? String(phaseAssertionPolicy.source_fragment) : "本地规则 " + ref,
        sha256: ref === "R6" ? String(phaseAssertionPolicy.source_fragment_sha256) : sha("本地规则 " + ref) })),
      { material_ref: "source:changed", kind: "CANDIDATE_SOURCE", title: "待查询的源码", git_commit: "b".repeat(40), path,
        content: "def example():\n    return changed", sha256: sha("def example():\n    return changed") },
    ],
    catalog: { status: "DRAFT", dispatch_authorized: false, requirements: requirements.map(ref => ({ id: ref, material_ref: "rule:" + ref })),
      capabilities: [], sources: [], scenarios: [] }, gaps: [], current_candidate_coverage: [], evaluation_status: "NOT_RUN",
    review_request: { schema_version: 1, request_id: "review:capability-profile", revision: 1, requester_ref: "operator:test", owner_ref: "owner:test",
      goal: "为变化选择实际可用的实验能力", non_goals: [], predecessor_run_id: null,
      baseline: { commit: "a".repeat(40), reason: "准确本地基线", source_ref: "git:baseline" }, candidate: { commit: "b".repeat(40), source_ref: "git:candidate" },
      requirements: requirements.map(ref => ({ id: ref, kind: "PRESERVE", statement: "保留已确认规则 " + ref, material_ref: "rule:" + ref,
        authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "owner:test" })), known_gaps: [] },
  };
  const state: RunState = { run_id: "11111111-1111-4111-8111-111111111111", status: "ACTIVE", candidate_epoch: 1,
    decision_basis_revision: 1, event_seq: 0, config_digest: "config:test", limits: { model_calls: 10, reads: 6, no_progress: 3, plan_repairs: 2 },
    model_calls_used: 3, reads_used: 2, no_progress: 0, review_planning_mode: "CAPABILITY_FIRST",
    hypotheses: [{ id: "H:changed", status: "OPEN", statement: "修改可能影响既定业务关系", evidence_refs: ["diff:changed"] }],
    read_receipts: requirements.map(ref => ({ material_ref: "rule:" + ref, start_line: 1, end_line: 1, receipt_ref: "read:" + ref })),
    latest_feedback: null, stop_reason: null, review_cycle: { directions: [], decisions_completed: 3, closure_calls_used: 0 } };
  state.review_cycle!.directions.push({ proposal_id: "direction:first", focus: "比较修改关系", evidence_refs: ["diff:changed"],
    observation_basis_digest: reviewObservationBasis(bundle, state) });
  return { bundle, state, grounded: requirements };
}

function body(action: ReviewDecisionProposal["action_kind"], payload: Json): Json {
  return { action_kind: action, payload, requirement_refs: ["R6"], hypothesis_refs: ["H:changed"], evidence_refs: ["diff:changed", "rule:R6"],
    hypothesis_updates: [], expected_information: "核实本次修改可以通过什么观察判断。", rationale: "按未决问题选择有限动作。",
    decision_frame: { unresolved_questions: [{ id: "q:changed", question: "怎样区分本次变化的业务影响？", why_unresolved: "目前只有源码和规则，尚未执行候选。", evidence_refs: ["diff:changed"] }],
      selected_question_id: "q:changed", outcome_branches: [{ observation: "接口与观察适用", implication: "继续形成具体实验", next_action: "PLAN_DRAFT" },
        { observation: "接口无法观察该变化", implication: "保留能力缺口", next_action: "NOVEL_CHECK" }] } };
}
function selectionBody(pure = false): Json {
  const value = body("SELECT_CAPABILITY", { selection: { capability_ref: pure ? capabilityContract.capability_ref : phaseContract.capability_ref,
    requirement_ref: pure ? "R3" : "R6", hypothesis_ref: "H:changed", diff_ref: "diff:changed", changed_fields: ["facts_changed"],
    observation_field: pure ? "decision.usage_within_limit" : "new_job_created",
    reachability_reason: "经登记的调用入口观察此修改关系涉及的状态变化。", discrimination_reason: "比较同输入下基线与候选结果以区分假设。" } });
  delete value.requirement_refs; delete value.hypothesis_refs; delete value.hypothesis_updates;
  return value;
}
const forecastCases = (baseline: unknown, baselineControl: unknown, candidate: unknown, candidateControl: unknown) => ({
  baseline: { primary: baseline, control: baselineControl }, candidate: { primary: candidate, control: candidateControl },
});

function planBody(pure = false): Json {
  const value = body("PLAN_DRAFT", { draft: { objective: "为选定观察形成主实验及对照", plan_semantics_version: 2,
    ...(pure ? {input_encoding:"PAIRED_OVERRIDES_V1", input_contrasts:[{name:"billing.total_amount_cents", main_value:"100", control_value:"101"}], shared_inputs:[],
      forecast_cases:forecastCases("true", "false", "false", "false")}
      : {inputs:[{ name: "case", value: "late_usage" }],control_inputs:[{ name: "case", value: "post_claim_usage" }],control_relation:"SAME",
        phase_stages: phaseContract.stages, forecast_relation: "DIFFERENT", expected_baseline: "true", expected_candidate: "false"}),
    operator: "EQUALS", expected_value: "true",
    control_reason: "两组前提固定，明确区分实验所控制的因素。", change_reason: "按已选择的关系比较基线与候选并保留相反观察。" } });
  delete value.requirement_refs; delete value.hypothesis_refs; delete value.hypothesis_updates;
  return value;
}
function full(f: Fixture, value: Json): ReviewDecisionProposal {
  return parseReviewDecisionProposal({ ...expandReviewModelBody(value, f.bundle, f.state,f.grounded), schema_version: 3,
    proposal_id: "22222222-2222-4222-8222-222222222222", based_on_decision_revision: f.state.decision_basis_revision,
    candidate_epoch: f.state.candidate_epoch, context_view_ref: contextRef(f.bundle, f.state) });
}
function select(f: Fixture, pure = false, observation?: string): void {
  const wire = selectionBody(pure);
  if (observation) ((wire.payload as Json).selection as Json).observation_field = observation;
  const proposal = full(f, wire) as SelectionProposal;
  const contract = pure ? capabilityContract : phaseContract;
  const value = proposal.payload.selection;
  f.state.review_cycle!.selection = { ref: "selection:first", digest: digest(value), basis_digest: reviewPlanBasis(f.bundle, f.state),
    status: "BOUND_CAPABILITY", proposal, capability_ref: value.capability_ref, requirement_ref: value.requirement_ref,
    hypothesis_ref: value.hypothesis_ref, diff_ref: value.diff_ref, observation_field: value.observation_field, contract_digest: digest(contract) };
}
function boundPlan(f: Fixture, pure = false): void {
  const proposal = full(f, planBody(pure)) as PlanProposal;
  f.state.review_cycle!.draft = { ref: "plan:first", digest: digest(proposal.payload.draft), basis_digest: reviewPlanBasis(f.bundle, f.state),
    status: "BOUND_PLAN", proposal, compiled: null, issues: [] };
}

test("原生动作目录先要求函数结构 READ，完整回执后才出现能力选择",()=>{
  const f=fixture();
  const m={material_ref:"structure:changed",kind:"STATIC_SOURCE_STRUCTURE",title:"变化函数",path:"changed.py",
    git_commit:f.bundle.candidate_sha,content:'{"line":1}\n{"line":2}',sha256:sha('{"line":1}\n{"line":2}')};
  f.bundle.materials.push(m);f.bundle.changes[0]!.source_structure_material_ref=m.material_ref;
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("READ"));
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("CLARIFY"));
  const withGap={...f.bundle,review_request:{...f.bundle.review_request!,
    known_gaps:[{id:"authority:needed",requirement_refs:["R6"],description:"业务负责人需确认工况"}]}};
  assert.ok(allowedReviewActions(withGap,f.state,f.grounded).includes("CLARIFY"),"明确的来源缺项在源码读取前仍可交给人员");
  const before=JSON.stringify(reviewModelSchema(f.bundle,f.state,f.grounded));
  assert.ok(!before.includes('"const":"SELECT_CAPABILITY"'));
  const window=investigationReadCatalog(f.bundle,f.state,f.grounded).find(w=>w.material_ref===m.material_ref)!;
  assert.ok(before.includes(window.window_ref));
  assert.deepEqual(full(f,body("READ",{window_ref:window.window_ref})).payload,{material_ref:m.material_ref,start_line:1,end_line:2});
  f.state.read_receipts.push({status:"COMPLETED",material_ref:m.material_ref,source_sha256:m.sha256,git_commit:m.git_commit,
    start_line:1,end_line:2,receipt_ref:"read:structure"});
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
  assert.ok(JSON.stringify(reviewModelSchema(f.bundle,f.state,f.grounded)).includes('"const":"SELECT_CAPABILITY"'));
});

test("读取前提与选择门禁一致：任一相关结构完整后恢复自主调查，不强制所有 diff",()=>{
  const f=fixture();
  // 两项变化均可由已安装阶段能力选择；每项有独立结构原件。
  for(const [index,path] of ["first.py","second.py"].entries()) {
    const diff=`diff:${index}`,ref=`structure:${index}`,content='{"row":1}\n{"row":2}';
    f.bundle.changes.push({path,diff_material_ref:diff,source_structure_material_ref:ref});
    f.bundle.materials.push({material_ref:diff,kind:"UNTRUSTED_DIFF",title:"差异",path,git_commit:f.bundle.candidate_sha,content:"- old\n+ new",sha256:sha("- old\n+ new")},
      {material_ref:ref,kind:"STATIC_SOURCE_STRUCTURE",title:"结构",path,git_commit:f.bundle.candidate_sha,content,sha256:sha(content)});
  }
  f.bundle.changes.shift(); // 排除没有结构的 legacy 路径，避免它已经满足选择前提。
  f.state.read_receipts.forEach(receipt=>{receipt.end_line=f.bundle.materials.find(m=>m.material_ref===receipt.material_ref)!.content.split("\n").length;});
  // 模拟刚读到规则后的新观察。此时有新的方向依据，但先取得完整的变化结构才能选测。
  f.state.review_cycle!.directions[0]!.observation_basis_digest="before-rule-read";
  const refs=()=>investigationReadCatalog(f.bundle,f.state,f.grounded).map(window=>window.material_ref);
  assert.deepEqual(refs(),["structure:0","structure:1"]);
  assert.equal((contextView(f.bundle,f.state).investigation_focus as Json).status,"SOURCE_STRUCTURE_INVESTIGATION_REQUIRED");
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("UPDATE_DIRECTION"));
  assert.ok(!JSON.stringify(reviewModelSchema(f.bundle,f.state,f.grounded)).includes('"const":"UPDATE_DIRECTION"'));
  const raw=full(f,body("READ",{material_ref:"source:changed",start_line:1,end_line:2}));
  assert.equal(reviewProposalError(f.bundle,f.state,raw,new Set(["diff:changed","rule:R6"]),f.grounded),"SOURCE_STRUCTURE_INVESTIGATION_REQUIRED");
  const material=f.bundle.materials.find(m=>m.material_ref==="structure:0")!;
  const receipt={status:"COMPLETED",material_ref:material.material_ref,source_sha256:material.sha256,git_commit:material.git_commit,
    start_line:1,end_line:2,receipt_ref:"read:structure"};
  for(const bad of [{...receipt,end_line:1},{...receipt,status:"FAILED"},{...receipt,source_sha256:"wrong"}]) {
    f.state.read_receipts.push(bad);
    assert.equal(investigationReadingFocus(f.bundle,f.state,f.grounded).status,"SOURCE_STRUCTURE_INVESTIGATION_REQUIRED");
    assert.ok(refs().includes("structure:0"),"未满足身份/完整度的回执不能移除必读原件");
    assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
    assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("UPDATE_DIRECTION"));
    f.state.read_receipts.pop();
  }
  f.state.read_receipts.push(receipt);
  assert.equal(investigationReadingFocus(f.bundle,f.state,f.grounded).status,"RULE_GROUNDED");
  assert.ok(refs().includes("source:changed"));assert.ok(refs().includes("structure:1"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("UPDATE_DIRECTION"));
});

test("当前方向优先读取自己引用的规则，同时保留其他规则和真实阶段顺序",()=>{
  const f=fixture();
  f.state.read_receipts=[];
  f.grounded=[];
  const direction=f.state.review_cycle!.directions[0]!;
  direction.requirement_refs=["R6","R-unregistered"];
  const focus=investigationReadingFocus(f.bundle,f.state,f.grounded);
  assert.deepEqual(focus.preferred_material_refs,["rule:R6"]);
  assert.deepEqual(investigationReadCatalog(f.bundle,f.state,f.grounded).map(row=>row.material_ref),["rule:R6","rule:R3"]);
  const view=contextView(f.bundle,f.state);
  const phases=(view.capability_catalog as Json[]).find(row=>row.capability_ref===phaseContract.capability_ref)!;
  assert.deepEqual(phases.registered_stage_order,phaseContract.stages);
  assert.equal(f.state.read_receipts.length,0);
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));

  direction.requirement_refs=["R3","R6"];
  direction.focus_requirement_ref="R6";
  direction.focus_diff_refs=["diff:changed"];
  assert.equal(investigationReadingFocus(f.bundle,f.state,["R3"]).status,"FOCUSED_RULE_READ_REQUIRED");
  assert.deepEqual(investigationReadCatalog(f.bundle,f.state,["R3"]).map(row=>row.material_ref),["rule:R6"]);

  // 历史方向或没有明确关联当前开放假设的方向不影响读取顺序。
  f.state.hypotheses=[];
  assert.equal(investigationReadingFocus(f.bundle,f.state,f.grounded).preferred_material_refs,undefined);
  assert.deepEqual(investigationReadCatalog(f.bundle,f.state,f.grounded).map(row=>row.material_ref),["rule:R3","rule:R6"]);
});

test("生成时明确当前问题的主规则，接收端拒绝和问题或外层范围不一致的选择",()=>{
  const f=fixture();
  f.state.review_cycle!.directions=[];
  const schema=reviewModelSchema(f.bundle,f.state,f.grounded);
  const direction=(schema.oneOf as Json[]).find(option=>((option.properties as Json).action_kind as Json).const==="UPDATE_DIRECTION")!;
  const payload=(direction.properties as Json).payload as Json;
  assert.deepEqual(payload.required,["focus_requirement_ref"]);
  assert.equal((payload.properties as Json).focus, undefined);
  assert.deepEqual(((payload.properties as Json).focus_requirement_ref as Json).enum,["R3","R6"]);

  const value=body("UPDATE_DIRECTION",{focus_requirement_ref:"R6"});
  value.evidence_refs=["diff:changed"];
  value.hypothesis_updates=[{id:"H:changed",status:"OPEN",statement:"新旧评估返回的 Job 可能不同。",evidence_refs:["diff:changed"]}];
  const observed=new Set(["diff:changed","rule:R6"]);
  const inspect=()=>reviewProposalError(f.bundle,f.state,full(f,value),observed,f.grounded);
  assert.equal((full(f,value).payload as Json).focus,"q:changed");
  assert.equal(inspect(),null);
  (value.payload as Json).focus_requirement_ref="R3";
  assert.equal(inspect(),"DIRECTION_FOCUS_REQUIREMENT_MISMATCH");
  (value.payload as Json).focus_requirement_ref="R6";
  (value.payload as Json).focus="q:other";
  assert.equal(inspect(),"DIRECTION_FOCUS_REQUIREMENT_MISMATCH");
});

test("只有未安装或不支持的能力时不伪造必读结构，历史无结构包仍保留调查出口",()=>{
  const f=fixture();
  assert.equal(investigationReadingFocus(f.bundle,f.state,f.grounded).status,"RULE_GROUNDED");
  f.bundle.changes[0]!.source_structure_material_ref="structure:unavailable";
  f.bundle.materials.push({material_ref:"structure:unavailable",kind:"STATIC_SOURCE_STRUCTURE",title:"不可执行关系",path:"changed.py",
    git_commit:f.bundle.candidate_sha,content:"metadata",sha256:sha("metadata")});
  f.bundle.planning_contracts=f.bundle.planning_contracts!.map(contract=>({...contract,id:"unregistered"}));
  assert.equal(investigationReadingFocus(f.bundle,f.state,f.grounded).status,"RULE_GROUNDED");
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("NOVEL_CHECK"));
});

test("模型窗口引用来自当前上下文并精确展开，原文及共享坐标协议保持独立",()=>{
  const f=fixture(),original=digest(f),catalog=investigationReadCatalog(f.bundle,f.state,f.grounded);
  const window=catalog.find(w=>w.material_ref==="source:changed")!;
  const wire=body("READ",{window_ref:window.window_ref}),check=validate(f);
  assert.equal(check(wire),true,JSON.stringify(check.errors));
  const expanded=full(f,wire);
  assert.deepEqual(expanded.payload,{material_ref:window.material_ref,start_line:window.start_line,end_line:window.end_line});
  assert.deepEqual(wire.payload,{window_ref:window.window_ref},"不覆盖原始模型响应");
  assert.equal(digest(f),original,"展开不能产生读取回执或改写候选");
  const view=contextView(f.bundle,f.state),source=(view.material_index as Json[]).find(m=>m.material_ref==="source:changed")!;
  assert.ok((source.read_windows as Json[]).some(w=>w.window_ref===window.window_ref));
  assert.equal(check(body("READ",expanded.payload)),false,"原生模型接口仅生成一次准确引用");
  assert.doesNotThrow(()=>full(f,body("READ",expanded.payload)),"共享协议和历史原坐标提案仍可被解析");
});

test("大目录为模型压缩窗口引用，所有可读范围和精确绑定均保留",()=>{
  const f=fixture();
  const source=f.bundle.materials.find(m=>m.material_ref==="source:changed")!;
  for(let n=0;n<32;n++){
    const content=`def related_${n}():\n    return changed\n`;
    f.bundle.materials.push({...source,material_ref:`source:related-${n}`,path:`dependencies/related_${n}.py`,content,sha256:sha(content)});
  }
  const catalog=investigationReadCatalog(f.bundle,f.state,f.grounded),compact=modelReadWindows(catalog);
  assert.equal(compact.length,catalog.length);
  assert.deepEqual(compact.map(({window_ref,...window})=>window),catalog.map(({window_ref,...window})=>window));
  assert.ok(Buffer.byteLength(JSON.stringify(compact))<Buffer.byteLength(JSON.stringify(catalog)));
  const target=compact.find(window=>window.material_ref==="source:related-22")!;
  assert.match(target.window_ref,/^w:[0-9a-f]{16}$/);
  const bodyWire=body("READ",{window_ref:target.window_ref});
  const validator=validate(f);
  assert.equal(validator(bodyWire),true,JSON.stringify(validator.errors));
  const view=contextView(f.bundle,f.state),found=(view.material_index as Json[]).find(item=>item.material_ref===target.material_ref);
  assert.ok((found?.read_windows as Json[]).some(window=>window.window_ref===target.window_ref));
  const coordinates={material_ref:target.material_ref,start_line:target.start_line,end_line:target.end_line};
  assert.deepEqual(full(f,bodyWire).payload,coordinates);
  assert.deepEqual(full(f,body("READ",{window_ref:catalog[compact.indexOf(target)]!.window_ref})).payload,coordinates);
  f.state.run_id="aaaaaaa1-1111-4111-8111-111111111112";
  assert.throws(()=>full(f,bodyWire));
});

test("窗口引用不能跨候选、Run、材料变化或已读状态复用，也不能夹带矛盾坐标",()=>{
  const f=fixture(),window=investigationReadCatalog(f.bundle,f.state,f.grounded).find(w=>w.material_ref==="source:changed")!;
  const wire=body("READ",{window_ref:window.window_ref});
  for(const mutate of [
    (other:Fixture)=>{other.bundle.candidate_sha="e".repeat(40);},
    (other:Fixture)=>{other.state.run_id="33333333-3333-4333-8333-333333333333";},
    (other:Fixture)=>{other.state.candidate_epoch++;},
    (other:Fixture)=>{const m=other.bundle.materials.find(m=>m.material_ref===window.material_ref)!;m.content+="\n# newer";m.sha256=sha(m.content);},
    (other:Fixture)=>{other.state.read_receipts.push({status:"COMPLETED",material_ref:window.material_ref,start_line:1,end_line:2,receipt_ref:"read:new"});},
    (other:Fixture)=>{other.state.read_receipts=[];other.grounded=[];},
  ]) {const other=structuredClone(f);mutate(other);assert.throws(()=>full(other,wire));}
  for(const payload of [{window_ref:"invented"},{window_ref:window.window_ref,material_ref:window.material_ref},
    {window_ref:window.window_ref,start_line:1,end_line:2},{window_ref:null}]) {
    const invalid=body("READ",payload);assert.equal(validate(f)(invalid),false);assert.throws(()=>full(f,invalid));
  }
  f.state.review_planning_mode="DIRECT_DRAFT";
  assert.throws(()=>full(f,wire),"不把新别名带入历史 DIRECT_DRAFT 协议");
});

test("短窗口标识保留 B/C 与坐标，同名同内容跨文件仍有不同身份，拒绝旧 V1 引用",()=>{
  const f=fixture(),source=f.bundle.materials.find(m=>m.material_ref==="source:changed")!;
  const path="services/company/long/integration/nested/package/same.py";
  const other={...source,path,material_ref:"candidate:"+path};
  f.bundle.materials.push(other,{...other,kind:"BASELINE_SOURCE",material_ref:"baseline:"+path,git_commit:f.bundle.baseline_sha});
  const windows=investigationReadCatalog(f.bundle,f.state,f.grounded).filter(w=>[source.material_ref,other.material_ref,"baseline:"+path].includes(w.material_ref));
  assert.equal(windows.length,3);assert.equal(new Set(windows.map(w=>w.window_ref)).size,3);
  for(const w of windows) {
    assert.match(w.window_ref,/^[BC]:lines@1-2#[a-f0-9]{32}$/);
    assert.deepEqual(full(f,body("READ",{window_ref:w.window_ref})).payload,{material_ref:w.material_ref,start_line:1,end_line:2});
    const material=f.bundle.materials.find(m=>m.material_ref===w.material_ref)!;
    const {material_ref:_,window_ref:__,...window}=w;
    const old=`${material.material_ref}::${window.scope ?? window.purpose}@${window.start_line}-${window.end_line}#${digest({
      encoding:"REVIEW_READ_WINDOW_V1",run_id:f.state.run_id,candidate_epoch:f.state.candidate_epoch,
      baseline:f.bundle.baseline_sha,candidate:f.bundle.candidate_sha,material_ref:material.material_ref,
      git_commit:material.git_commit,source_sha256:material.sha256,window}).slice(0,32)}`;
    assert.throws(()=>full(f,body("READ",{window_ref:old})),"旧上下文的身份不能被新构建静默解释");
  }
});

test("被分页的已读原件通过同一原生 READ Schema 回看，精确展开且不消耗新观察身份",()=>{
  const f=fixture();
  for(const label of ["first","second"]) {
    const content=label+"\n"+label[0]!.repeat(9300),ref="candidate:"+label;
    f.bundle.materials.push({material_ref:ref,kind:"CANDIDATE_SOURCE",title:ref,path:label+".py",
      git_commit:f.bundle.candidate_sha,sha256:sha(content),content});
    f.state.read_receipts.push({status:"COMPLETED",receipt_ref:"read:"+label,material_ref:ref,candidate_epoch:f.state.candidate_epoch,
      git_commit:f.bundle.candidate_sha,source_sha256:sha(content),fragment_sha256:sha(content),start_line:1,end_line:2,content});
  }
  const window=investigationReadCatalog(f.bundle,f.state,f.grounded).find(w=>w.purpose==="RECALL_RECEIPT")!;
  assert.equal(window.receipt_ref,"read:first");
  const wire=body("READ",{window_ref:window.window_ref}),check=validate(f),before=digest(f.state);
  assert.equal(check(wire),true,JSON.stringify(check.errors));
  assert.deepEqual(full(f,wire).payload,{material_ref:"candidate:first",start_line:1,end_line:2});
  assert.equal(digest(f.state),before);
});

test("缺口原生 Schema 要求具体接口限制；引用只展开一次，历史 DIRECT_DRAFT 仍读取原协议",()=>{
  const f=fixture();
  const wire=body("NOVEL_CHECK",{objective:"需要额外的受控实验输入",capability_gap:"当前固定 profile 无法表达所需的对照条件。",
    gap_spec:{version:1,kind:"INPUT_VALUE_UNSUPPORTED",capability_ref:phaseContract.capability_ref,requirement_ref:"R6",
      hypothesis_ref:"H:changed",diff_ref:"diff:changed",input_name:"case",required_value:"new_control_profile"}});
  wire.action_kind="DECLARE_CAPABILITY_GAP";
  delete wire.requirement_refs;delete wire.hypothesis_refs;delete wire.hypothesis_updates;
  assert.equal(validate(f)(wire),true);
  const expanded=full(f,wire);assert.deepEqual(expanded.requirement_refs,["R6"]);assert.deepEqual(expanded.hypothesis_refs,["H:changed"]);
  assert.equal(expanded.action_kind,"NOVEL_CHECK");assert.equal(wire.action_kind,"DECLARE_CAPABILITY_GAP");
  assert.equal(validate(f)({...wire,action_kind:"NOVEL_CHECK"}),false,"新生成菜单只展示明确的能力缺口名称");
  const view=contextView(f.bundle,f.state);assert.ok((view.allowed_actions as string[]).includes("DECLARE_CAPABILITY_GAP"));
  assert.equal((view.allowed_actions as string[]).includes("NOVEL_CHECK"),false);
  assert.deepEqual(expanded.hypothesis_updates,[]);assert.equal(wire.requirement_refs,undefined);
  const generic=body("NOVEL_CHECK",{objective:"执行实验",capability_gap:"当前结果未知"});
  assert.equal(validate(f)(generic),false,"新生成器不再生成两句笼统文字直接退出");
  assert.doesNotThrow(()=>full(f,generic),"共享解析仍能接收旧提案，交给 Runtime 返回具体缺项而不是篡改原件");
  const altered={...wire,requirement_refs:["R3"]};assert.deepEqual(full(f,altered).requirement_refs,["R3"],"显式冲突留给准入拒绝，不静默纠正");
  f.state.review_planning_mode="DIRECT_DRAFT";assert.equal(validate(f)(generic),true);
});

test("已绑定计划的重复编译反馈仅替换完全相同部分，差异原件仍给模型",()=>{
  const f=fixture();select(f);boundPlan(f);
  f.state.review_cycle!.draft!.phase_plan={observation_field:"new_job_created",expected_value:"true"};
  f.state.latest_feedback={status:"BOUND_PLAN",compiled_phase_plan:structuredClone(f.state.review_cycle!.draft!.phase_plan),
    compiled_check:null,issues:[],planning_semantics:{different:"must remain"}};
  let feedback=contextView(f.bundle,f.state).latest_feedback as Json;
  assert.equal(feedback.compiled_phase_plan,undefined);
  assert.equal(feedback.compiled_phase_plan_ref,"review_cycle.draft.phase_plan");
  assert.deepEqual(feedback.planning_semantics,{different:"must remain"});
  (f.state.latest_feedback.compiled_phase_plan as Json).expected_value="false";
  feedback=contextView(f.bundle,f.state).latest_feedback as Json;
  assert.deepEqual(feedback.compiled_phase_plan,{observation_field:"new_job_created",expected_value:"false"});
});
function schema(f: Fixture): Json { return reviewModelSchema(f.bundle, f.state, f.grounded); }
function validate(f: Fixture) { return new Ajv2020({ strict: true, allErrors: true }).compile(schema(f)); }
function actionBranch(value: Json, action: string): Json | undefined {
  return (value.oneOf as Json[]).find(branch => ((branch.properties as Json).action_kind as Json).const === action);
}
function selectionVariants(value: Json): Json[] {
  const branch = actionBranch(value, "SELECT_CAPABILITY")!;
  return (((((branch.properties as Json).payload as Json).properties as Json).selection as Json).oneOf as Json[]);
}

test("能力优先的方向动作必须登记假设；生成端不代替来源绑定门禁，也不改旧接口", () => {
  const f = fixture(), original = digest(reviewDecisionProposalSchema);
  f.state.hypotheses = []; f.state.read_receipts = []; f.grounded = [];
  f.state.review_cycle = { directions: [], decisions_completed: 0, closure_calls_used: 0 };
  const direction = body("UPDATE_DIRECTION", { focus_requirement_ref: "R6" });
  delete direction.hypothesis_refs; direction.evidence_refs = ["diff:changed"];
  const check = validate(f);
  assert.equal(check(direction), false, "仅外层引用实际 diff、但没有假设更新，不能成为合法生成结果");
  assert.ok(check.errors?.some(error => error.instancePath === "/hypothesis_updates" && error.keyword === "minItems"));

  direction.hypothesis_updates = [{ id: "H:new", status: "OPEN", statement: "变化可能影响既定关系，需要进一步读取规则。", evidence_refs: ["diff:changed"] }];
  assert.equal(check(direction), true, JSON.stringify(check.errors));
  const parsed = full(f, direction);
  assert.equal(parsed.hypothesis_updates.length, 1, "新生成结果仍能通过共享传输协议");
  assert.equal(reviewProposalError(f.bundle, f.state, parsed, new Set(["diff:changed"]), []), null);

  // 非空不等于有依据：清空假设自己的来源后，原接收门禁继续拒绝。
  const ungrounded = structuredClone(direction);
  (ungrounded.hypothesis_updates as Json[])[0]!.evidence_refs = [];
  assert.equal(reviewProposalError(f.bundle, f.state, full(f, ungrounded), new Set(["diff:changed"]), []), "CHANGE_IMPACT_GROUNDING_REQUIRED");
  f.state.review_planning_mode = "DIRECT_DRAFT";
  delete (direction.payload as Json).focus_requirement_ref;
  (direction.payload as Json).focus = "q:changed";
  direction.hypothesis_updates = []; direction.hypothesis_refs = [];
  assert.equal(validate(f)(direction), true, "直接草案对照接口保留原生成约束");
  assert.equal(reviewProposalError(f.bundle, f.state, full(f, direction), new Set(["diff:changed"]), []), "CHANGE_IMPACT_GROUNDING_REQUIRED");
  assert.equal(digest(reviewDecisionProposalSchema), original, "不修改全局共享协议");
});

test("没有结构可用能力时上下文与原生动作一致，保留调查和缺口出口", () => {
  const f=fixture();f.bundle.planning_contracts=[capabilityContract];
  assert.equal(allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"),false);
  assert.equal(actionBranch(schema(f),"SELECT_CAPABILITY"),undefined);
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("NOVEL_CHECK"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("READ"));
});

test("能力优先生成只暴露真实可选组合：入口边界、适用规则、既有假设与观察", () => {
  const f = fixture(), original = digest(reviewDecisionProposalSchema), native = schema(f);
  const variants = selectionVariants(native);
  assert.equal(variants.length, 2, "阶段观察按 R6 与 R3 分组；caller diff 排除纯函数入口");
  const properties = variants[0]!.properties as Json;
  assert.equal(Object.keys(properties)[0], "capability_ref", "先选择能力，再生成依赖它的引用与观察");
  assert.equal((properties.capability_ref as Json).const, phaseContract.capability_ref);
  assert.deepEqual((properties.requirement_ref as Json).enum, ["R6"]);
  const check = validate(f); assert.equal(check(selectionBody()), true, JSON.stringify(check.errors));
  for (const fields of [{ capability_ref: capabilityContract.capability_ref }, { requirement_ref: "R999" },
    { requirement_ref: "R3", observation_field: "new_job_created" }, { hypothesis_ref: "rule:R3" }, { observation_field: "refund_authorized" }, { diff_ref: "source:changed" },
    {changed_fields:["snapshot.facts_changed"]}]) {
    const invalid = selectionBody(); Object.assign((invalid.payload as Json).selection as Json, fields);
    assert.equal(check(invalid), false);
  }
  const pure = fixture(true), branches = selectionVariants(schema(pure));
  const pureBranch = branches.find(branch => ((branch.properties as Json).capability_ref as Json).const === capabilityContract.capability_ref)!;
  assert.deepEqual(((pureBranch.properties as Json).requirement_ref as Json).enum, ["R3"], "R6 不在纯函数支持范围");
  pure.grounded = ["R6"];
  assert.equal(selectionVariants(schema(pure)).length, 1, "只有已读且支持的要求可进入选择");
  assert.equal(digest(reviewDecisionProposalSchema), original, "动态生成不能改写共享协议");
});

test("SELECT 不重复生成外层范围；规则不能充当假设，选择与草案不能自改假设", () => {
  const f = fixture(), check = validate(f), native = actionBranch(schema(f), "SELECT_CAPABILITY")!;
  for (const key of ["requirement_refs", "hypothesis_refs"]) {
    assert.equal((native.properties as Json)[key], undefined);
    assert.equal((native.required as string[]).includes(key), false);
    const invalid = selectionBody(); invalid[key] = [key === "hypothesis_refs" ? "H:changed" : "R6"];
    assert.equal(check(invalid), false);
  }
  const selfUpdate = selectionBody(); selfUpdate.hypothesis_updates = f.state.hypotheses;
  assert.equal(check(selfUpdate), false);
  const read = body("READ", { window_ref:investigationReadCatalog(f.bundle,f.state,f.grounded)
    .find(window=>window.material_ref==="source:changed")!.window_ref });
  assert.equal(check(read), true, JSON.stringify(check.errors));
  read.hypothesis_refs = ["rule:R3"];
  assert.equal(check(read), false, "已读规则与已登记假设是不同引用类型");
  select(f);
  const plan = planBody(); plan.hypothesis_updates = f.state.hypotheses;
  assert.equal(validate(f)(plan), false);
});

test("单能力草案只生成该工具的业务参数，阶段顺序和预期类型来自选定观察", () => {
  const f = fixture(); select(f);
  const check = validate(f), good = planBody(); assert.equal(check(good), true, JSON.stringify(check.errors));
  const plan = ((schema(f).$defs as Json).planDraft as Json).oneOf as Json[];
  assert.equal(plan.length, 1);
  for (const key of ["selection_ref", "selection_digest", "capability_ref", "requirement_ref", "diff_ref", "changed_fields", "observation_field"])
    assert.equal((plan[0]!.properties as Json)[key], undefined, key);
  for (const mutation of [{ inputs: [{ name: "billing.total_amount_cents", value: "100" }] },
    { inputs: [] }, { inputs: [{ name: "case", value: "late_usage" }, { name: "case", value: "post_claim_usage" }] },
    { control_inputs: [] }, { phase_stages: [...(phaseContract.stages as string[])].reverse() },
    { operator: "UNCHANGED" }, { operator: "NOT_EQUALS" }, { expected_value: "false" }, { expected_value: "ELIGIBLE" }, { expected_baseline: "True" }, { observation_field: "new_job_created" }]) {
    const invalid = planBody(); Object.assign((invalid.payload as Json).draft as Json, mutation);
    assert.equal(check(invalid), false, JSON.stringify(mutation));
  }
  const pure = fixture(true); select(pure, true); const pureCheck = validate(pure);
  assert.equal(pureCheck(planBody(true)), true, JSON.stringify(pureCheck.errors));
  const incomplete = planBody(true); delete ((incomplete.payload as Json).draft as Json).input_contrasts;
  assert.equal(pureCheck(incomplete), false, "首次选择纯函数也应要求完整草案");
});

test("纯函数生成类型跟随已选观察，准确空值断言与存在性空串保持不同语义",()=>{
  const f=fixture(true);select(f,true);const check=validate(f);
  for(const mutation of [{expected_value:"decision.usage_within_limit"},{forecast_cases:forecastCases("True","false","false","false")},
    {forecast_cases:forecastCases("true","false","ELIGIBLE","false")},{operator:"CONTAINS",expected_value:"true"},
    {operator:"PRESENT",expected_value:"true"},{operator:"PRESENT",expected_value:""},
    {operator:"ABSENT",expected_value:""}]){
    const invalid=planBody(true);Object.assign((invalid.payload as Json).draft as Json,mutation);
    assert.equal(check(invalid),false,JSON.stringify(mutation));
  }
  const nullable=planBody(true);Object.assign((nullable.payload as Json).draft as Json,
    {operator:"EQUALS",expected_value:"null",forecast_cases:forecastCases("null","false","false","false")});
  assert.equal(check(nullable),true,JSON.stringify(check.errors));
  const view=contextView(f.bundle,f.state),contract=(view.planning_contracts as Json[])[0]!;
  assert.equal((contract.input_semantics as Json).mode,"OVERRIDES_ON_TWO_INDEPENDENT_FROZEN_FIXTURE_COPIES");
});

test("纯函数数组与数值用原生 JSON；只机械序列化已选输出，保留旧草案和规范语义", () => {
  const arrayFixture = fixture(true);
  select(arrayFixture, true, "decision.missing_evidence");
  const wire = planBody(true), values = (wire.payload as Json).draft as Json;
  Object.assign(values, { operator: "CONTAINS", expected_value: "RENEWAL_INVOICE_MAPPING",
    forecast_cases: forecastCases(["RENEWAL_INVOICE_MAPPING"], [], [], []) });
  const check = validate(arrayFixture);
  assert.equal(check(wire), true, JSON.stringify(check.errors));
  const arrayPlan = (full(arrayFixture, wire) as PlanProposal).payload.draft;
  assert.equal(arrayPlan.expected_baseline, '["RENEWAL_INVOICE_MAPPING"]');
  assert.equal(arrayPlan.expected_candidate, "[]");
  assert.equal(arrayPlan.expected_value, "RENEWAL_INVOICE_MAPPING");
  assert.equal(arrayPlan.control_relation, "SAME");
  assert.equal(arrayPlan.control_comparisons?.baseline_primary_to_control, "DIFFERENT");
  assert.deepEqual(arrayPlan.control_forecasts, { baseline: "[]", candidate: "[]" });
  assert.equal(values.control_relation,undefined,"原模型只给取值，Runtime 派生关系");
  assert.deepEqual((values.forecast_cases as Json).candidate, { primary: [], control: [] });
  const ambiguous = structuredClone(wire);
  ((ambiguous.payload as Json).draft as Json).forecast_relation = "SAME";
  assert.throws(() => full(arrayFixture, ambiguous), "拒绝新旧预测格式混用");
  values.expected_value = [];
  assert.equal(check(wire), false);
  assert.throws(() => full(arrayFixture, wire));
  Object.assign(values, { operator: "EQUALS", expected_value: ["RENEWAL_INVOICE_MAPPING"] });
  assert.equal(check(wire), true, JSON.stringify(check.errors));
  assert.equal((full(arrayFixture, wire) as PlanProposal).payload.draft.expected_value, '["RENEWAL_INVOICE_MAPPING"]');
  const stored = structuredClone(wire);
  const legacy = (stored.payload as Json).draft as Json;
  delete legacy.forecast_cases;
  Object.assign(legacy, { expected_baseline: arrayPlan.expected_baseline, expected_candidate: arrayPlan.expected_candidate,
    expected_value: arrayPlan.expected_baseline, forecast_relation: "DIFFERENT", control_comparisons: arrayPlan.control_comparisons });
  assert.equal((full(arrayFixture, stored) as PlanProposal).payload.draft.expected_candidate, "[]");
  delete legacy.control_comparisons;
  legacy.control_relation = "DIFFERENT";
  assert.equal((full(arrayFixture, stored) as PlanProposal).payload.draft.control_relation,"DIFFERENT");

  const numeric = fixture(true);
  select(numeric, true, "decision.elapsed_seconds");
  const numericWire = planBody(true), numericValues = (numericWire.payload as Json).draft as Json;
  Object.assign(numericValues, { operator: "EQUALS", expected_value: null, forecast_cases: forecastCases(1.25, null, null, null) });
  const numericCheck = validate(numeric);
  assert.equal(numericCheck(numericWire), true, JSON.stringify(numericCheck.errors));
  const numericPlan = (full(numeric, numericWire) as PlanProposal).payload.draft;
  assert.equal(numericPlan.expected_baseline, "1.25");
  assert.equal(numericPlan.expected_candidate, "null");
  Object.assign(numericValues, { operator: "LESS_THAN", expected_value: null });
  assert.equal(numericCheck(numericWire), false);
  assert.throws(() => full(numeric, numericWire));
});

test("Decimal 用量采用原业务字符串，原生 Schema 拒绝把说明文字当取值",()=>{
  const f=fixture(true); select(f,true,"decision.usage_units");
  const wire=planBody(true), values=(wire.payload as Json).draft as Json;
  Object.assign(values,{operator:"EQUALS",forecast_cases:forecastCases("null","0E-7","0E-7","0E-7"),expected_value:"null"});
  const check=validate(f);
  assert.equal(check(wire),true,JSON.stringify(check.errors));
  assert.equal((full(f,wire) as PlanProposal).payload.draft.expected_candidate,"0E-7");
  values.forecast_cases=forecastCases("null","0E-7","返回候选的实际观察","0E-7");
  assert.equal(check(wire),false);
});

test("已选纯函数的模型视图只保留当前观察，仍可查完整权威依据",()=>{
  const f=fixture(true); select(f,true,"decision.usage_units");
  const view:Json={...contextView(f.bundle,f.state),allowed_actions:["PLAN_DRAFT","STOP"]};
  const full=digest(view), projection=projectPurePlanContext(view)!;
  const tool=(projection.view.planning_contracts as Json[])[0]!;
  const original=(view.planning_contracts as Json[])[0]!;
  assert.equal(digest(view),full);
  assert.deepEqual((tool.outputs as Json[]).map(output=>output.field),["decision.usage_units"]);
  assert.deepEqual(tool.fixture,original.fixture);
  assert.deepEqual(projection.view.read_receipts,view.read_receipts);
  assert.deepEqual(projection.view.source_investigation,view.source_investigation);
  assert.deepEqual(projection.view.current_selection,view.current_selection);
  assert.ok(projection.receipt.projected_bytes<projection.receipt.full_bytes);
  assert.equal(projectPurePlanContext({...view,allowed_actions:["PLAN_DRAFT","READ","STOP"]}),null);
});

test("原生成对因素绑定真实输入类型；不支持的字段和混合两种编码不能生成",()=>{
  const f=fixture(true);select(f,true);const check=validate(f);
  for(const update of [{inputs:[]},{input_encoding:"UNVERSIONED"},{input_contrasts:[]},
    {input_contrasts:[{name:"invented.path",main_value:"0",control_value:"1"}]},
    {input_contrasts:[{name:"commercial_source.contracts.0.terms.special_terms",main_value:"false",control_value:"invented"}]},
    {shared_inputs:Array(5).fill({name:"billing.currency",value:"USD"})}]){
    const invalid=planBody(true);Object.assign((invalid.payload as Json).draft as Json,update);
    assert.equal(check(invalid),false,JSON.stringify(update));
  }
  const value=full(f,planBody(true)) as PlanProposal;
  assert.deepEqual(value.payload.draft.inputs,[{name:"billing.total_amount_cents",value:"100"}]);
  assert.deepEqual(value.payload.draft.control_inputs,[{name:"billing.total_amount_cents",value:"101"}]);
});

test("机械展开引用保留原文和显式错误，不替模型更换规则、工具或观察", () => {
  const f = fixture(), raw = selectionBody(), before = digest(raw);
  const expanded = expandReviewModelBody(raw, f.bundle, f.state);
  assert.deepEqual(expanded.requirement_refs, ["R6"]); assert.deepEqual(expanded.hypothesis_refs, ["H:changed"]);
  assert.equal(digest(raw), before);
  const incorrectSelection = { ...raw, requirement_refs: ["R3"], hypothesis_refs: ["rule:R3"] };
  const untouched = expandReviewModelBody(incorrectSelection, f.bundle, f.state);
  assert.deepEqual(untouched.requirement_refs, ["R3"]); assert.deepEqual(untouched.hypothesis_refs, ["rule:R3"]);
  select(f);
  const draft = planBody(), old = digest(draft), result = expandReviewModelBody(draft, f.bundle, f.state);
  const fields = (result.payload as Json).draft as Json, selected = currentSelection(f.bundle, f.state)!;
  assert.equal(fields.selection_ref, selected.ref); assert.equal(fields.selection_digest, selected.digest);
  assert.equal(fields.capability_ref, selected.capability_ref); assert.equal(fields.observation_field, selected.observation_field);
  assert.deepEqual(fields.changed_fields, selected.proposal.payload.selection.changed_fields);
  assert.equal(digest(draft), old);
  const wrong = planBody(); Object.assign((wrong.payload as Json).draft as Json, { capability_ref: capabilityContract.capability_ref });
  wrong.requirement_refs = ["R3"]; wrong.hypothesis_refs = ["rule:R3"];
  const preserved = expandReviewModelBody(wrong, f.bundle, f.state);
  assert.equal(((preserved.payload as Json).draft as Json).capability_ref, capabilityContract.capability_ref);
  assert.deepEqual(preserved.requirement_refs, ["R3"]); assert.deepEqual(preserved.hypothesis_refs, ["rule:R3"]);
  assert.equal(reviewProposalError(f.bundle, f.state, full(f, wrong), new Set(["diff:changed", "rule:R6"]), f.grounded), "PLAN_SELECTION_BINDING_MISMATCH");
});

test("DIRECT_DRAFT 不开放 SELECT，未读规则或没有OPEN假设也不能提前选择", () => {
  const f = fixture(); f.state.review_planning_mode = "DIRECT_DRAFT";
  assert.equal(capabilityFirst(f.state), false);
  assert.equal(allowedReviewActions(f.bundle, f.state, f.grounded).includes("SELECT_CAPABILITY"), false);
  assert.equal(actionBranch(schema(f), "SELECT_CAPABILITY"), undefined);
  assert.equal(validate(f)(selectionBody()), false);
  delete f.state.review_planning_mode;
  assert.equal(capabilityFirst(f.state), false, "旧持久状态缺少模式时保持历史语义");
  const unread = fixture(); unread.grounded = [];
  assert.equal(actionBranch(schema(unread), "SELECT_CAPABILITY"), undefined);
  const closed = fixture(); Object.assign(closed.state.hypotheses[0]!, { status: "SUPPORTED" });
  assert.equal(actionBranch(schema(closed), "SELECT_CAPABILITY"), undefined);
});

test("最后两次探索留给选择和草案，接受额度不被重选或探索使用", () => {
  const f = fixture(); f.state.review_cycle!.decisions_completed = 5; f.state.model_calls_used = 5;
  let actions = allowedReviewActions(f.bundle, f.state, f.grounded);
  assert.equal(actions.includes("SELECT_CAPABILITY"), true); assert.equal(actions.includes("PLAN_DRAFT"), false);
  assert.equal(actions.includes("READ"), false); assert.equal(actions.includes("UPDATE_DIRECTION"), false);
  select(f); f.state.review_cycle!.decisions_completed = 6; f.state.model_calls_used = 6;
  actions = allowedReviewActions(f.bundle, f.state, f.grounded);
  assert.equal(actions.includes("PLAN_DRAFT"), true); assert.equal(actions.includes("SELECT_CAPABILITY"), false);
  assert.equal(actions.includes("READ"), false);
  boundPlan(f); f.state.review_cycle!.decisions_completed = 7; f.state.model_calls_used = 7;
  assert.deepEqual(allowedReviewActions(f.bundle, f.state, f.grounded), ["ACCEPT_PLAN", "CLARIFY", "STOP"]);
  assert.equal(actionBranch(schema(f), "PLAN_DRAFT"), undefined);
  const context = contextRef(f.bundle, f.state);
  f.state.model_calls_used += 1; f.state.review_close_calls_reserved = 1;
  assert.equal(contextRef(f.bundle, f.state), context, "收尾调用预留不能使自己的上下文过期");
});

test("READ 关闭时只收起不可执行导航，规则/原件/断言不删；修正状态恢复准确窗口",()=>{
  const f=fixture();select(f);
  const opened=contextView(f.bundle,f.state);
  assert.ok((opened.allowed_actions as string[]).includes("READ"));
  assert.ok((opened.material_index as Json[]).some(m=>(m.read_windows as Json[]).length));
  f.state.review_cycle!.decisions_completed=6;f.state.model_calls_used=6;
  const closed=contextView(f.bundle,f.state);
  assert.ok(!(closed.allowed_actions as string[]).includes("READ"));
  assert.equal((closed.read_navigation as Json).status,"NOT_AVAILABLE_THIS_DECISION");
  assert.ok((closed.material_index as Json[]).every(m=>(m.read_windows as Json[]).length===0));
  for(const key of ["read_receipts","normative_assertions","planning_contracts","changes","review_request","source_investigation"])
    assert.deepEqual(closed[key],opened[key],key+"不能因收起菜单被摘要或丢弃");
  f.state.review_repair={status:"PENDING",root_proposal_id:"gap:1",latest_proposal_id:"gap:1",attempts_used:0,attempts_limit:2,pending_action:"NOVEL_CHECK"};
  const repaired=contextView(f.bundle,f.state);
  assert.equal((repaired.read_navigation as Json).status,"AVAILABLE");
  assert.deepEqual(repaired.material_index,opened.material_index);
});

test("有效草案必须进入审查；不重复开放起草或选择，也不自动接受",()=>{
  const f=fixture();select(f);boundPlan(f);
  const view=contextView(f.bundle,f.state),actions=allowedReviewActions(f.bundle,f.state,f.grounded);
  assert.equal(view.planning_stage,"REVIEW_BOUND_PLAN");
  assert.ok(actions.includes("ACCEPT_PLAN"));assert.ok(actions.includes("REOPEN_PLANNING"));
  assert.ok(!actions.includes("PLAN_DRAFT"));assert.ok(!actions.includes("SELECT_CAPABILITY"));
  assert.equal(validate(f)(planBody()),false);
  assert.equal(f.state.status,"ACTIVE");assert.equal(f.state.review_cycle!.accepted_plan_ref,undefined);
  const old=f.state.review_cycle!.draft!;
  const reopen=body("REOPEN_PLANNING",{target:"PLAN",artifact_ref:old.ref,artifact_digest:old.digest,
    issue_paths:["/control_inputs"],reason:"发现对照输入尚不能排除相邻业务条件，需要明确修改。"});
  delete reopen.hypothesis_updates;
  assert.equal(validate(f)(reopen),true);
  assert.equal(reviewProposalError(f.bundle,f.state,full(f,reopen),new Set(["diff:changed","rule:R6"]),f.grounded),null);
  ((reopen.payload as Json).issue_paths as string[])[0]="/expected_value";
  assert.equal(validate(f)(reopen),false,"不能借重新规划申请降低受保护断言");
  assert.equal(reviewProposalError(f.bundle,f.state,full(f,reopen),new Set(["diff:changed","rule:R6"]),f.grounded),"REOPEN_ISSUE_PATH_INVALID");
});

test("错误缺口之后可审查原有效草案，不强迫重写或自动接受；过期原件不能借道",()=>{
  const f=fixture();select(f);boundPlan(f);
  f.state.review_repair={status:"PENDING",root_proposal_id:"gap:rejected",latest_proposal_id:"gap:rejected",
    attempts_used:0,attempts_limit:2,pending_action:"NOVEL_CHECK"};
  assert.equal(canReviewRetainedPlan(f.bundle,f.state),true);
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("ACCEPT_PLAN"));
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("PLAN_DRAFT"));
  const view=contextView(f.bundle,f.state),focus=view.repair_focus as Json;
  assert.equal(view.planning_stage,"REVIEW_BOUND_PLAN");
  assert.equal((focus.retained_plan_review as Json).draft_ref,f.state.review_cycle!.draft!.ref);
  assert.equal((focus.retained_plan_review as Json).automatic_acceptance,false);
  const accept:Json={...body("ACCEPT_PLAN",{draft_ref:f.state.review_cycle!.draft!.ref,draft_digest:f.state.review_cycle!.draft!.digest}),
    action_kind:"SUBMIT_PLAN_FOR_REVIEW"};
  delete accept.hypothesis_updates;
  assert.equal(validate(f)(accept),true);
  const identity=contextRef(f.bundle,f.state);f.state.review_repair.attempts_used=1;f.state.model_calls_used++;
  assert.equal(contextRef(f.bundle,f.state),identity,"修正调用的预算预留不能使原审查身份失效");
  assert.equal(f.state.status,"ACTIVE");assert.equal(f.state.review_cycle!.accepted_plan_ref,undefined);
  f.state.review_repair.pending_action="PLAN_DRAFT";
  assert.equal(canReviewRetainedPlan(f.bundle,f.state),false,"其他修正不借撤回缺口跳过");
  f.state.review_repair.pending_action="NOVEL_CHECK";
  f.state.read_receipts.push({material_ref:"source:changed",start_line:1,end_line:2,receipt_ref:"read:new"});
  assert.equal(canReviewRetainedPlan(f.bundle,f.state),false);
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("ACCEPT_PLAN"));
  assert.equal(reviewProposalError(f.bundle,f.state,full(f,accept),new Set(["diff:changed","rule:R6"]),f.grounded),"PLAN_BASIS_STALE");
});

test("有来源的规则问题先读取，真实缺项或读后歧义才开放澄清",()=>{
  const f=fixture();f.grounded=[];f.state.read_receipts=[];
  let actions=allowedReviewActions(f.bundle,f.state,f.grounded);
  assert.ok(actions.includes("READ"));assert.ok(!actions.includes("CLARIFY"));assert.ok(actions.includes("STOP"));
  assert.equal((contextView(f.bundle,f.state).clarification_policy as Json).available,false);
  actions=allowedReviewActions(f.bundle,f.state,["R6"]);
  assert.ok(actions.includes("CLARIFY"));
  Object.assign(f.bundle.review_request!,{known_gaps:[{id:"missing:authority",requirement_refs:["R6"],description:"规则适用对象需要负责人确认"}]});
  assert.ok(allowedReviewActions(f.bundle,f.state,[]).includes("CLARIFY"),"真正缺项不能强迫模型继续猜测");
});

test("精确断言下的实测未知不是人员缺项，生成端与提交端均限定澄清对象",()=>{
  const f=fixture();select(f);boundPlan(f);
  const policy=reviewClarificationPolicy(f.bundle,f.state,f.grounded);
  assert.deepEqual(policy.requirement_refs,["R3"],"只限制当前 R6 选择，不能抹去其他规则歧义");
  assert.equal(policy.empirical_scope?.observation_field,"new_job_created");
  assert.equal(policy.empirical_scope?.assertion_ref,(phaseAssertionPolicy.assertions as Json[]).find(row=>row.observation_field==="new_job_created")!.id);
  const question=body("CLARIFY",{question:"候选是否真的满足这个关系？"});
  const error=(value:Json)=>reviewProposalError(f.bundle,f.state,full(f,value),new Set(["diff:changed","rule:R6","rule:R3"]),f.grounded);
  assert.equal(validate(f)(question),false);
  assert.equal(error(question),"CLARIFICATION_REQUIREMENT_SCOPE_UNAVAILABLE");
  question.requirement_refs=[];
  assert.equal(validate(f)(question),false);assert.equal(error(question),"CLARIFICATION_REQUIREMENT_SCOPE_REQUIRED");
  question.requirement_refs=["R3"];
  assert.equal(validate(f)(question),true);assert.equal(error(question),null,"门禁约束对象，不冒充自然语言裁决器");
  const duplicate = {...question,payload:{question:f.bundle.review_request!.requirements.find(row=>row.id==="R3")!.statement+"？"}};
  assert.equal(error(duplicate),"CLARIFICATION_RESTATES_REQUIREMENT");
  f.grounded=["R6"];
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("CLARIFY"));
  assert.equal(actionBranch(schema(f),"CLARIFY"),undefined);
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("STOP"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("ACCEPT_PLAN"));
  assert.equal(f.state.status,"ACTIVE");assert.equal(f.state.review_cycle!.accepted_plan_ref,undefined);
});

test("过期选择、来源不匹配、复合规则和明确缺项不被精确断言压过",()=>{
  for(const mode of ["STALE_SELECTION","SOURCE_MISMATCH","RECORDED_GAP","OTHER_OBSERVATION"] as const){
    const f=fixture();f.grounded=["R6"];select(f);
    if(mode==="STALE_SELECTION")Object.assign(f.state.hypotheses[0]!,{statement:"新的未决问题"});
    if(mode==="SOURCE_MISMATCH")f.bundle.materials.find(m=>m.material_ref==="rule:R6")!.sha256="0".repeat(64);
    if(mode==="RECORDED_GAP"){
      Object.assign(f.bundle.review_request!,{known_gaps:[{id:"missing:applicability",requirement_refs:["R6"],description:"需要负责人确认适用主体"}]});
      select(f); // 有效身份也不能抹去已登记缺项。
    }
    if(mode==="OTHER_OBSERVATION")f.state.review_cycle!.selection!.observation_field="initial_eligibility";
    assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("CLARIFY"),mode);
  }
  const pure=fixture(true);select(pure,true);
  assert.ok(reviewClarificationPolicy(pure.bundle,pure.state,pure.grounded).requirement_refs.includes("R3"));
  const global=fixture();global.grounded=[];Object.assign(global.bundle.review_request!,{requirements:[]});
  const policy=reviewClarificationPolicy(global.bundle,global.state,[]);
  assert.equal(policy.global_gap,true);assert.equal(policy.available,true);
  const question=body("CLARIFY",{question:"请提供本次审查的正式要求。"});question.requirement_refs=[];
  assert.equal(validate(global)(question),true,"没有要求时不能强迫模型捏造要求引用");
  assert.equal(reviewProposalError(global.bundle,global.state,full(global,question),new Set(["diff:changed","rule:R6"]),[]),null);
});

test("重开目标须保留完成所需额度；次数和预留收口不能被模型扩大",()=>{
  const f=fixture();select(f);boundPlan(f);f.state.review_cycle!.decisions_completed=5;
  const targets=contextView(f.bundle,f.state).reopen_targets as Json[];
  assert.deepEqual(targets.map(t=>t.target),["PLAN"],"两次探索只能重开草案并修改，不能重选再起草");
  f.state.review_cycle!.reopen_count=2;
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("REOPEN_PLANNING"));
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("ACCEPT_PLAN"));
});

test("新READ和假设变化使选择失效，同依据重选也不能接受旧计划", () => {
  const f = fixture(); select(f); boundPlan(f);
  assert.ok(currentSelection(f.bundle, f.state)); assert.equal(currentPlanReady(f.bundle, f.state), true);
  const oldBasis = reviewPlanBasis(f.bundle, f.state), oldRef = f.state.review_cycle!.selection!.ref;
  f.state.review_cycle!.selection = { ...f.state.review_cycle!.selection!, ref: "selection:replacement" };
  assert.equal(reviewPlanBasis(f.bundle, f.state), oldBasis); assert.notEqual(currentSelection(f.bundle, f.state)!.ref, oldRef);
  assert.equal(currentPlanReady(f.bundle, f.state), false);
  assert.equal(allowedReviewActions(f.bundle, f.state, f.grounded).includes("ACCEPT_PLAN"), false);
  f.state.read_receipts.push({ material_ref: "source:changed", start_line: 1, end_line: 2, receipt_ref: "read:new" });
  assert.equal(currentSelection(f.bundle, f.state), undefined);
  assert.equal(allowedReviewActions(f.bundle, f.state, f.grounded).includes("PLAN_DRAFT"), false);
  const view = contextView(f.bundle, f.state);
  assert.deepEqual(view.planning_contracts, []); assert.equal(view.selection_status, "STALE_RESELECT_REQUIRED");
  const hypothesis = fixture(); select(hypothesis);
  Object.assign(hypothesis.state.hypotheses[0]!, { statement: "新证据下更精确的未决关系" });
  assert.equal(currentSelection(hypothesis.bundle, hypothesis.state), undefined);
});

test("选前只有能力导航，选后只展开一个合同；预算预留不改变选择身份和contextRef", () => {
  const f = fixture();
  const before = contextView(f.bundle, f.state);
  assert.deepEqual(before.planning_contracts, []); assert.equal((before.capability_catalog as Json[]).length, 2);
  select(f);
  const selected = contextView(f.bundle, f.state);
  assert.equal((selected.planning_contracts as Json[]).length, 1);
  assert.equal((selected.planning_contracts as Json[])[0]!.capability_ref, phaseContract.capability_ref);
  assert.equal(selected.selection_status, "CURRENT");
  f.state.review_repair = { status: "PENDING", root_proposal_id: "root:selection", latest_proposal_id: "latest:selection",
    attempts_used: 0, attempts_limit: 2 };
  const context = contextRef(f.bundle, f.state), basis = reviewPlanBasis(f.bundle, f.state), selection = currentSelection(f.bundle, f.state);
  f.state.model_calls_used += 1; f.state.review_repair.attempts_used += 1;
  assert.equal(contextRef(f.bundle, f.state), context); assert.equal(reviewPlanBasis(f.bundle, f.state), basis);
  assert.equal(currentSelection(f.bundle, f.state), selection);
});
