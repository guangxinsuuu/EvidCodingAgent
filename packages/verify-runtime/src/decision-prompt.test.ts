import assert from "node:assert/strict";
import {test} from "node:test";
import {boundPlanCloseContextVersion, phaseResultContextVersion, projectBoundPlanCloseContext, projectDecisionPrompt,
  projectPhaseResultContext,saasAdmissionClosureContextVersion,saasAdmissionFindingContextVersion,scopedFindingContextVersion,
  projectInvestigationContext,investigationContextVersion,projectCapabilityChoiceContext,capabilityChoiceContextVersion} from "./decision-prompt.js";
import {capabilityFirstPrompt} from "./review-profile.js";
import {sha,type Json} from "./types.js";

const essential=["authority","evidence_boundaries","investigation_prerequisites","wire_binding","decision_frame","budget_and_closure"];
const view=(actions:string[],extra:Json={}):Json=>({allowed_actions:actions,read_receipts:[],source_investigation:[],...extra});
const selected=(mode:string):Json=>({current_selection:{capability_ref:"probe:test"},
  planning_contracts:[{capability_ref:"probe:test",execution_mode:mode}]});

test("规划调查只缩减暂不可选能力的细节，保留规则、原件与阶段导航",()=>{
  const catalog={capability_ref:"experiment:test",supported_requirements:["R6"],
    observations:[{field:"retry_test",capture_stage:"retry"}],registered_stage_order:["retry","reevaluate"],
    operation_semantics:{retry:"Resubmit original key."},
    fixture_inputs:{setting:"fixed fixture"},observation_definition:{content:"reference excerpt"},
    invocation_profiles:{args:"known assumptions"}};
  const original=view(["READ","STOP"],{planning_stage:"INVESTIGATE_OR_SELECT",capability_catalog:[catalog],
    change_rule_navigation:[{scope:"callable",requirement_ref:"R6"}],
    read_receipts:[{receipt_ref:"read:rule",content:"rule body"}],
    material_index:[{material_ref:"structure:diff",read_windows:[{window_ref:"read:window"}]}]});
  const before=JSON.stringify(original),projected=projectInvestigationContext(original)!;
  assert.equal(projected.receipt.version,investigationContextVersion);
  assert.ok(projected.receipt.projected_bytes<projected.receipt.full_bytes);
  for(const key of ["allowed_actions","material_index","read_receipts","change_rule_navigation"])
    assert.deepEqual(projected.view[key as keyof typeof projected.view],original[key]);
  const [navigation]=projected.view.capability_catalog;
  assert.ok(navigation);
  assert.deepEqual(navigation.observations,catalog.observations);
  assert.deepEqual(navigation.registered_stage_order,catalog.registered_stage_order);
  assert.equal(navigation.fixture_inputs,undefined);
  assert.equal(navigation.observation_definition,undefined);
  assert.equal(navigation.invocation_profiles,undefined);
  assert.equal(JSON.stringify(original),before);
  for(const action of ["SELECT_CAPABILITY","DECLARE_CAPABILITY_GAP","PLAN_DRAFT","REPORT_FINDING"])
    assert.equal(projectInvestigationContext({...original,allowed_actions:["READ",action]}),null);
});

test("选测上下文保留全部可选能力工况，旁路能力保留原身份及观察导航",()=>{
  const metadata={contract_digest:"a".repeat(64),observations:[{field:"decision.eligibility"}],
    preconditions:["已冻结来源"],registered_stage_order:["evaluate"],fixture_inputs:{values:"REGISTERED_INPUTS"},
    observation_definition:{definition:"REGISTERED_MEASUREMENT"},invocation_profiles:{details:"REGISTERED_CALLER"}};
  const pure={...metadata,capability_ref:"probe.commercial_decision"};
  const phase={...metadata,capability_ref:"experiment.usage_reassessment"};
  const input=view(["READ","SELECT_CAPABILITY","DECLARE_CAPABILITY_GAP"],{planning_stage:"INVESTIGATE_OR_SELECT",
    capability_catalog:[pure,phase],read_receipts:[{receipt_ref:"read:rule",content:"独立规则"}],
    material_index:[{material_ref:"source",read_windows:[{window_ref:"original"}]}]});
  const original=JSON.stringify(input);
  const projected=projectCapabilityChoiceContext(input,new Set([pure.capability_ref]))!;
  assert.equal(projected.receipt.version,capabilityChoiceContextVersion);
  assert.ok(projected.receipt.full_bytes>projected.receipt.projected_bytes);
  const rows=projected.view.capability_catalog as Json[];
  assert.deepEqual(rows[0],pure);
  assert.deepEqual(rows[1]?.observations,phase.observations);
  assert.deepEqual(rows[1]?.preconditions,phase.preconditions);
  assert.deepEqual(rows[1]?.registered_stage_order,phase.registered_stage_order);
  assert.equal(rows[1]?.fixture_inputs,undefined);
  assert.deepEqual(projected.view.material_index,input.material_index);
  assert.deepEqual(projected.view.allowed_actions,input.allowed_actions);
  assert.deepEqual(projected.view.read_receipts,input.read_receipts);
  assert.equal(JSON.stringify(input),original);
  assert.equal(projectCapabilityChoiceContext(input,new Set(["unregistered"])),null);
  assert.equal(projectCapabilityChoiceContext({...input,current_selection:{capability_ref:pure.capability_ref}},new Set([pure.capability_ref])),null);
});

test("已证实缺工况时仅折叠同合同的工况原描述，保留限制证据与可用操作",()=>{
  const catalog=[{capability_ref:"registered",contract_digest:"a".repeat(64),
    fixture_inputs:{shared:"Recorded source and period configuration",profiles:["early event","late event","no event"]}},
    {capability_ref:"unconfirmed",contract_digest:"b".repeat(64),fixture_inputs:{example:"OTHER_PROFILE"}}];
  const known={requirement_ref:"R3",registered_interface_limits:[
    {capability_ref:catalog[0]!.capability_ref,contract_digest:catalog[0]!.contract_digest,input_name:"case",proof:"已登记工况的明确边界"},
    {capability_ref:catalog[1]!.capability_ref,contract_digest:"0".repeat(64)}]};
  const focus={status:"REGISTERED_CONTRAST_UNAVAILABLE",gaps:[known]};
  const input=view(["DECLARE_CAPABILITY_GAP","READ","STOP"],{planning_stage:"INVESTIGATE_OR_SELECT",
    capability_catalog:catalog,investigation_focus:focus});
  const projected=projectCapabilityChoiceContext(input,new Set())!;
  assert.deepEqual(projected.view.investigation_focus,focus);
  const rows=projected.view.capability_catalog as Json[];
  assert.equal(rows[0]?.fixture_inputs,undefined);
  assert.deepEqual(rows[1],catalog[1]);
  assert.equal(projectCapabilityChoiceContext({...input,investigation_focus:{status:"RULE_GROUNDED"}},new Set()),null);
});

/** 验证原政策的选择性投影，不用模型回答或业务预期充当提示正确性的判据。 */
function project(input:Json) {
  const before=JSON.stringify(input),p=projectDecisionPrompt(capabilityFirstPrompt,input);
  assert.equal(JSON.stringify(input),before,"不得修改权威上下文");
  assert.equal(p.receipt.status,"ACTION_SCOPED");
  assert.equal(p.receipt.policy_sha256,sha(capabilityFirstPrompt));assert.equal(p.receipt.prompt_sha256,sha(p.text));
  for(const id of essential)assert.ok(p.receipt.included_sections.includes(id),"每轮必须保留 "+id);
  const original=capabilityFirstPrompt.split("\n"),parts=p.text.split("\n");
  assert.deepEqual(parts,original.filter(line=>parts.includes(line)),"只选择完整原段落并保持原顺序");
  assert.equal(p.receipt.included_sections.length+p.receipt.omitted_sections.length,original.length);
  return p;
}

test("决策提示：初始方向只携带当前接口说明且保留全部核心约束",()=>{
  const p=project(view(["UPDATE_DIRECTION","STOP"]));
  assert.ok(p.receipt.included_sections.includes("impact"));
  assert.ok(p.receipt.included_sections.includes("direction_rule_focus"));
  for(const id of ["select_capability","capability_gap","read_window","plan_draft","pure_fixture_inputs"])
    assert.ok(p.receipt.omitted_sections.includes(id));
  assert.ok(Buffer.byteLength(p.text)<Buffer.byteLength(capabilityFirstPrompt)*0.4);
});

test("决策提示：读取模式按实际编码、回看及调用分析提供解释",()=>{
  const plain=project(view(["READ","STOP"]));
  assert.ok(plain.receipt.included_sections.includes("read_window"));
  assert.ok(plain.receipt.omitted_sections.includes("direction_rule_focus"));
  assert.ok(plain.receipt.omitted_sections.includes("structure_encoding"));
  assert.ok(plain.receipt.omitted_sections.includes("working_evidence"));
  assert.ok(plain.receipt.omitted_sections.includes("invocation_relevance"));
  const p=project(view(["READ","STOP"],{read_receipts:[
    {content_view:{encoding:"ORDERED_JSONL_TABLES_V1"}},{body_status:"OMITTED_RECALL_AVAILABLE"}],
    source_investigation:[{invocation_relevance:{status:"NOT_ESTABLISHED"}}]}));
  for(const id of ["structure_encoding","working_evidence","invocation_relevance"])assert.ok(p.receipt.included_sections.includes(id));
  const cache=project(view(["READ","STOP"],{latest_feedback:{status:"CACHE_REUSED"}}));
  assert.ok(cache.receipt.included_sections.includes("working_evidence"));
});

test("决策提示：混合合法动作保留选择、缺口与字面锚点，不替模型挑动作",()=>{
  const p=project(view(["SELECT_CAPABILITY","READ","NOVEL_CHECK","CLARIFY","STOP"]));
  for(const id of ["select_capability","literal_anchors","capability_gap","read_window"])
    assert.ok(p.receipt.included_sections.includes(id));
  assert.ok(p.receipt.omitted_sections.includes("plan_draft"));
});

test("决策提示：阶段实验与纯函数实验采用各自输入规范，均保留规则断言",()=>{
  const phase=project(view(["PLAN_DRAFT","READ","STOP"],selected("DECLARED_PHASE_SEQUENCE")));
  const pure=project(view(["PLAN_DRAFT","READ","STOP"],selected("PURE_FIXTURE")));
  for(const p of [phase,pure])for(const id of ["plan_draft","plan_review_and_invalidation","normative_assertions","typed_assertions"])
    assert.ok(p.receipt.included_sections.includes(id));
  assert.ok(phase.receipt.omitted_sections.includes("pure_fixture_inputs"));
  assert.ok(pure.receipt.included_sections.includes("pure_fixture_inputs"));
  assert.match(phase.text,/full ordered phase_stages/);
});

test("决策提示：计划审查保留失效、独立断言和人工边界，不重复起草规范",()=>{
  const p=project(view(["ACCEPT_PLAN","REOPEN_PLANNING","STOP"],selected("PURE_FIXTURE")));
  for(const id of ["plan_review_and_invalidation","normative_assertions","typed_assertions"])
    assert.ok(p.receipt.included_sections.includes(id));
  for(const id of ["plan_draft","pure_fixture_inputs"])assert.ok(p.receipt.omitted_sections.includes(id));
  assert.match(p.text,/Unknown candidate behavior is a reason to measure it with the plan/);
  assert.match(p.text,/Handoff leaves all observations, dispatch and release decisions pending/);
  assert.ok(p.receipt.included_sections.includes("clarification_scope"));
  assert.ok(p.receipt.omitted_sections.includes("phase_plan_review_scope"));
  const phase=project(view(["ACCEPT_PLAN","STOP"],selected("DECLARED_PHASE_SEQUENCE")));
  assert.ok(phase.receipt.included_sections.includes("phase_plan_review_scope"));
  assert.match(phase.text,/listed sibling obligations and other requirements remain open/);
  assert.match(p.text,/Neither narrowing clarification nor a BOUND_PLAN compels acceptance/);
});

test("决策提示：政策增加、删段或重复时保守退回完整原文",()=>{
  const lines=capabilityFirstPrompt.split("\n");
  for(const policy of [capabilityFirstPrompt+"\nA new mandatory rule.",lines.slice(1).join("\n"),
    [...lines.slice(0,-1),lines[0]!].join("\n")]){
    const p=projectDecisionPrompt(policy,view(["READ"]));
    assert.equal(p.text,policy);assert.equal(p.receipt.status,"FULL_POLICY_FALLBACK");
    assert.equal(p.receipt.reason,"POLICY_SECTION_SET_CHANGED");assert.deepEqual(p.receipt.omitted_sections,[]);
  }
});

test("决策提示：问题登记保留原件、规则与权限边界，未开放时不增加此动作说明",()=>{
  const current=project(view(["REPORT_FINDING","READ","STOP"])),earlier=project(view(["READ","STOP"]));
  assert.ok(current.receipt.included_sections.includes("scoped_finding"));
  assert.ok(earlier.receipt.omitted_sections.includes("scoped_finding"));
  assert.match(current.text,/Model forecast errors are not business failures/);
  assert.match(current.text,/does not establish root cause/);
});

test("决策提示：未知动作、缺失合同和未知执行方式均不能静默省略规则",()=>{
  const inputs=[view([]),view(["FUTURE_ACTION"]),{},view(["PLAN_DRAFT"]),
    view(["PLAN_DRAFT"],{current_selection:{capability_ref:"missing"}}),
    view(["PLAN_DRAFT"],selected("FUTURE_EXECUTION_MODE"))];
  for(const input of inputs){
    const p=projectDecisionPrompt(capabilityFirstPrompt,input);
    assert.equal(p.text,capabilityFirstPrompt);assert.equal(p.receipt.status,"FULL_POLICY_FALLBACK");
    assert.deepEqual(p.receipt.included_sections,["FULL_POLICY"]);assert.deepEqual(p.receipt.omitted_sections,[]);
  }
});

test("收口投影保留草案、证据、材料缺口和人员澄清；可继续调查时保留完整视图", () => {
  const evidence = {
    planning_stage: "REVIEW_BOUND_PLAN",
    changes: [{ diff_excerpt: "核对实际变化" }],
    read_receipts: [{ content: "独立规则原文" }],
    review_cycle: { draft: { ref: "plan:current", digest: "f".repeat(64), raw_draft: {} } },
    normative_assertions: [{ expected_value: true }],
    known_gaps: [{ rule: "需额外确认" }],
    catalog: { status: "DRAFT", requirements: ["R6"], capabilities: ["capability:index"], sources: ["source:index"] },
  };
  const missing = { material_ref: "source:missing", read_window_gaps: [{ reason: "AUTHORITY_UNAVAILABLE" }] };
  const original = view(["ACCEPT_PLAN", "STOP"], { ...evidence,
    material_index: [{ material_ref: "source:already_read" }, missing], capability_catalog: [{ capability_ref: "probe:test" }] });
  const before = JSON.stringify(original);
  const projected = projectBoundPlanCloseContext(original);
  assert.ok(projected);
  assert.equal(JSON.stringify(original), before);
  assert.equal(projected.receipt.version, boundPlanCloseContextVersion);
  assert.ok(projected.receipt.projected_bytes < projected.receipt.full_bytes);
  assert.equal(projected.receipt.material_gaps_retained, 1);
  assert.deepEqual(projected.view.material_index, [missing]);
  assert.deepEqual(projected.view.catalog, { status: "DRAFT", requirements: ["R6"] });
  for (const key of ["allowed_actions", "changes", "read_receipts", "review_cycle", "normative_assertions", "known_gaps"] as const) {
    assert.deepEqual(projected.view[key], original[key]);
  }
  const clarification={available:true,global_gap:false,requirement_refs:["R5"],
    targets:[{requirement_ref:"R5",reason:"RECORDED_BASIS_GAP"}],empirical_scope:{requirement_ref:"R6"}};
  const withClarification={...original,allowed_actions:["ACCEPT_PLAN","STOP","CLARIFY"],clarification_policy:clarification};
  const scoped=projectBoundPlanCloseContext(withClarification);
  assert.deepEqual(scoped?.view.allowed_actions,withClarification.allowed_actions);
  assert.deepEqual(scoped?.view.clarification_policy,clarification);
  assert.deepEqual(scoped?.view.read_receipts,original.read_receipts);
  assert.equal(scoped?.receipt.clarification_retained,true);
  assert.equal(projectBoundPlanCloseContext({...withClarification,clarification_policy:undefined}),null);
  for (const action of ["READ", "REPORT_FINDING", "REOPEN_PLANNING"]) {
    assert.equal(projectBoundPlanCloseContext({ ...original, allowed_actions: ["ACCEPT_PLAN", "STOP", action] }), null);
  }
  assert.equal(projectBoundPlanCloseContext({ ...original, planning_stage: "REVIEW_SCOPED_FINDING" }), null);
});

test("已取得配对原件时减少无关导航，保留规则、证据回看及 Finding 依据",()=>{
  const input=view(["READ","REPORT_FINDING","STOP"],{
    current_paired_observations:{status:"CURRENT_PAIRED_OBSERVATIONS",full_coverage:false},
    read_receipts:[{content:"适用规则"},{recall_window_ref:"RECALL:observation"}],
    material_index:[{read_windows:["RECALL:observation"]}],
    phase_result_review:{status:"PAIRED_RESULTS_READ_COMPLETE"},finding_assessment:{basis:{ref:"finding-basis:current"}},
    changes:[{diff_excerpt:"candidate field"}],known_gaps:["OTHER_REQUIREMENT"],
    capability_catalog:[{capability_ref:"probe:test"}],planning_contracts:[{command:"plan only"}],
    catalog:{sources:["trusted:source"],requirements:["R6"],capabilities:["probe:test"],scenarios:["main","control"]},
  });
  const before=JSON.stringify(input),projected=projectPhaseResultContext(input);
  assert.ok(projected);
  assert.equal(JSON.stringify(input),before);
  assert.equal(projected.receipt.version,phaseResultContextVersion);
  assert.ok(projected.receipt.projected_bytes<projected.receipt.full_bytes);
  for(const name of ["allowed_actions","read_receipts","material_index","finding_assessment","phase_result_review",
    "current_paired_observations","changes","known_gaps"])assert.deepEqual(projected.view[name],input[name]);
  assert.equal(projected.view.capability_catalog,undefined);
  assert.deepEqual(projected.view.catalog,{sources:["trusted:source"],requirements:["R6"]});
  assert.equal(projectPhaseResultContext({...input,allowed_actions:["STOP","SELECT_CAPABILITY"]}),null);
  assert.equal(projectPhaseResultContext({...input,current_paired_observations:null}),null);
});

test("Finding 视图保留原裁决身份和规则，只压缩可按原材料回看的完整回执",()=>{
  const originalQa=["baseline","candidate"].map(side=>({side,qa_receipt:{attempt_id:side,output_sha256:"a".repeat(64)},
    scoped_result:"FAIL",qa_binding_digest:"b".repeat(64),failed_checks:[{name:"transition"}],
    semantic_review_items:[{text:"original"}],original_completion:{body:"same information in original".repeat(100)}}));
  const basis={ref:"finding-basis:current",digest:"f".repeat(64),requirement_ref:"R6",obligation_ref:"R6.O1",
    baseline_relation:"BASELINE_SATISFIES_CANDIDATE_VIOLATES",assertion:{expected_value:"true"},
    evidence_material_refs:["phase:qa-candidate","phase:qa-baseline","rule:R6"],read_receipt_refs:["receipt:orig"],
    original_qa:originalQa,failure_attribution:"NOT_ESTABLISHED"};
  const input=view(["READ","REPORT_FINDING","STOP"],{phase_result_review:{status:"PAIRED_RESULTS_READ_COMPLETE"},
    current_paired_observations:{status:"CURRENT_PAIRED_OBSERVATIONS"},catalog:{requirements:["R6"]},
    finding_assessment:{status:"SCOPED_FAILURE_SUPPORTED",basis}});
  const projected=projectPhaseResultContext(input);
  assert.ok(projected);
  const finding=projected.view.finding_assessment as Json;
  const observed=finding.basis as Json;
  for(const [key,value] of Object.entries(basis))if(key!=="original_qa")assert.deepEqual(observed[key],value);
  assert.deepEqual((observed.original_qa as Json[]).map(qa=>qa.qa_receipt),originalQa.map(qa=>qa.qa_receipt));
  assert.ok((observed.original_qa as Json[]).every(qa=>!Object.hasOwn(qa,"original_completion")));
  assert.equal((input.finding_assessment as Json).basis,basis);
});

test("客服受理反例给模型直接展示封存、新 Job 和原快照的真实关系",()=>{
  const observation=(role:string,reused:boolean)=>({case:role,source_barrier:{status:"SEALED_BEFORE_REQUEST"},
    retry:{returned_original_job:true},reevaluation:{returned_original_job:reused,new_job_links_original:!reused},
    reevaluation_read_back_same_snapshot:reused,sequence_receipts:[{detail:"kept in original"}]});
  const side=(name:string,reused:boolean)=>({qa_original_ref:"qa:"+name,qa_output_sha256:"a".repeat(64),
    main:observation("post_claim_usage",reused),control:observation("late_usage",false)});
  const witness={status:"SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED",witness_digest:"b".repeat(64),
    original_result_digest:"c".repeat(64),actual:{baseline:{main:true,control:true},candidate:{main:false,control:true}},
    sides:{baseline:side("baseline",false),candidate:side("candidate",true)}};
  const originalQa=["baseline","candidate"].map(name=>({side:name,qa_receipt:{attempt_id:name},failed_checks:[],
    semantic_review_items:[],original_completion:{content:"原回执正文".repeat(140)}}));
  const input=view(["READ","REPORT_FINDING","STOP"],{phase_result_review:{status:"PAIRED_RESULTS_READ_COMPLETE"},
    current_paired_observations:{status:"CURRENT_PAIRED_OBSERVATIONS"},catalog:{requirements:["R6"]},
    task:{goal:"核对封存后重新受理",baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40)},
    finding_assessment:{status:"SCOPED_FAILURE_SUPPORTED",basis:{ref:"finding-basis:r6",original_qa:originalQa,
      evidence_material_refs:["phase:baseline","phase:candidate","rule:R6"],read_receipt_refs:["read:a","read:b","read:rule"],
      independent_admission_witness:witness}}});
  const result=projectPhaseResultContext(input)!;
  assert.equal(result.receipt.version,saasAdmissionFindingContextVersion);
  const finding=(result.view.finding_assessment as Json).basis as Json;
  const summary=finding.independent_admission_witness as Json;
  const rows=summary.observations as Json[];
  assert.equal(summary.witness_digest,witness.witness_digest);
  assert.deepEqual(rows.map(row=>[row.side,row.role,row.reevaluation_returned_original_job]),
    [["baseline","main",false],["baseline","control",false],["candidate","main",true],["candidate","control",false]]);
  assert.ok(rows.every(row=>row.source_state==="SEALED_BEFORE_REQUEST"&&row.retry_returned_original_job===true));
  assert.ok(rows.every(row=>!Object.hasOwn(row,"sequence_receipts")));
  assert.deepEqual(result.view.allowed_actions,input.allowed_actions);

  const closed=projectPhaseResultContext({...input,allowed_actions:["REPORT_FINDING","STOP"]})!;
  assert.equal(closed.receipt.version,saasAdmissionClosureContextVersion);
  assert.deepEqual(closed.view.allowed_actions,["REPORT_FINDING","STOP"]);
  assert.match(String(closed.view.observed_precondition),/All four cases sealed/);
  assert.ok((closed.view.unresolved_scope as string[]).includes("Behavior when facts are unsealed"));
  const retained=(closed.view.finding_assessment as Json).basis as Json;
  assert.equal(retained.ref,finding.ref);
  assert.deepEqual(retained.evidence_material_refs,finding.evidence_material_refs);
  assert.deepEqual(retained.independent_admission_witness,summary);
});

test("可登记反例的模型上下文保留准入依据、读证窗口和失败反馈",()=>{
  const evidenceRefs=["phase:baseline","phase:candidate","rule:R6"],receiptRefs=["read:a","read:b","read:rule"];
  const finding={status:"SCOPED_FAILURE_SUPPORTED",reason:"CURRENT_NATIVE_OBSERVATION_VIOLATES_BOUND_RULE",
    basis:{ref:"finding-basis:current",requirement_ref:"R6",assertion:{expected_value:"true"},
      evidence_material_refs:evidenceRefs,read_receipt_refs:receiptRefs,actual:{baseline:{main:true},candidate:{main:false}},
      failure_attribution:"NOT_ESTABLISHED"}};
  const original={material_ref:evidenceRefs[0]!,receipt_ref:receiptRefs[0]!,body_status:"OMITTED_RECALL_AVAILABLE",
    recall_window_ref:"RECALL:phase-0",original_content_ref:"read:a.content",source_sha256:sha("source"),long_repeated_authorization:"x".repeat(1000)};
  const rule={receipt_ref:receiptRefs[2],material_ref:evidenceRefs[2],content:"业务规则原文"};
  const input=view(["READ","REPORT_FINDING","UPDATE_DIRECTION","CLARIFY","STOP"],{
    task:{goal:"核对候选行为",baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
      phase_result_source:{duplicate_full_manifest:"x".repeat(3000)}},
    current_paired_observations:{status:"CURRENT_PAIRED_OBSERVATIONS",duplicate_observations:"y".repeat(3000)},
    read_receipts:[original,rule],material_index:[{read_windows:[{window_ref:"RECALL:phase-0"}]}],
    phase_result_review:{status:"PAIRED_RESULTS_READ_COMPLETE"},finding_assessment:finding,
    changes:[{diff_excerpt:"candidate diff"}],latest_feedback:{status:"NEEDS_REVISION",error_code:"FINDING_BASIS_STALE"},
    epistemic_rules:["Empty is scope-limited."],review_basis:{eligible_requirement_refs:["R6"]},
    clarification_policy:{available:true,requirement_refs:["R5"]},known_gaps:["R5:missing contract"],
    catalog:{sources:["trusted:source"],requirements:["R6"],capabilities:["probe:test"]},
  });
  const before=JSON.stringify(input),projection=projectPhaseResultContext(input)!;
  assert.equal(JSON.stringify(input),before);
  assert.equal(projection.receipt.version,scopedFindingContextVersion);
  assert.ok(projection.receipt.projected_bytes<projection.receipt.full_bytes/2);
  for(const key of ["finding_assessment","allowed_actions","material_index","epistemic_rules","latest_feedback","review_basis",
    "clarification_policy","known_gaps","changes"])assert.deepEqual(projection.view[key],input[key]);
  const receipts=projection.view.read_receipts as Json[];
  assert.equal(receipts[0]!.recall_window_ref,original.recall_window_ref);
  assert.equal(receipts[0]!.source_sha256,original.source_sha256);
  assert.deepEqual(receipts[1],rule);
  const prompt=project(projection.view);
  assert.ok(prompt.receipt.included_sections.includes("scoped_finding"));
  assert.ok(prompt.receipt.included_sections.includes("working_evidence"));
  assert.notEqual(projectPhaseResultContext({...input,allowed_actions:["UPDATE_DIRECTION","STOP"]})?.receipt.version,scopedFindingContextVersion);
});
