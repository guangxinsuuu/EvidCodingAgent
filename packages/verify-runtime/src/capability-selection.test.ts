import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {parseReviewDecisionProposal,type ReviewDecisionProposal} from "@egap/contracts";
import { capabilityContract, phaseContract } from "./capability-authority.js";
import { assessCapabilitySelection, capabilityRuleNavigation, capabilitySelectionCatalog, completeSourceContrastGaps, knownSourceContrastLimits, selectableCapabilityDiffs, selectionOptions,
  visibleDiffAnchors } from "./capability-selection.js";
import { digest, sha, type Json, type ReleaseBundle, type RunState } from "./types.js";
import { sourceInvestigation, validateSourceStructures } from "./source-investigation.js";
import {invocationPolicy,invocationRelevance,validateInvocationAnalysis} from "./invocation-relevance.js";
import {allowedReviewActions,expandReviewModelBody,reviewModelSchema,reviewPlanBasis} from "./review-profile.js";
import {assessCapabilityGap} from "./capability-gap.js";
import {investigationReadCatalog,investigationReadingFocus} from "./investigation-reading.js";
import {admissionEffectPolicyDigest} from "./business-packs/saas-support-admission-effect.js";
import {phaseUsageFixtureDigest} from "./business-packs/saas-support-phase-fixtures.js";
import {reviewWorkingEvidence} from "./working-evidence.js";
import {contextView} from "./context.js";
import {compilePhasePlan} from "./phase-planning.js";
import {phaseAssertionPolicy} from "./phase-assertions.js";
import {saasPostReevaluationPlanning} from "./business-packs/saas-post-reevaluation-planning.js";

type Proposal = Extract<ReviewDecisionProposal, { action_kind: "SELECT_CAPABILITY" }>;
function fixture(pure = false): { bundle: ReleaseBundle; state: RunState; proposal: Proposal; grounded: string[]; observed: Set<string> } {
  const contract = pure ? capabilityContract : phaseContract;
  const requirement = pure ? "R3" : "R6";
  const path = pure ? String((capabilityContract.entrypoint as Json).path)
    : "services/genai-support-sut/src/genai_support/integrations/persistence.py";
  const diff = "- changed = input_changed or facts_changed\n+ changed = input_changed\n";
  const rule = "仅本地校准的规则正文；本测试检查身份关联，不提供候选行为正解。";
  const bundle: ReleaseBundle = {
    schema_version: 2, task_mode: "RELEASE_VERIFICATION", scope: "LOCAL_SYNTHETIC_PLANNING",
    input_provenance: "CALIBRATION_SYNTHETIC", goal: "针对代码变化选择可观察的能力",
    baseline_sha: "a".repeat(40), candidate_sha: "b".repeat(40), catalog_commit: "c".repeat(40), catalog_basis_commit: "d".repeat(40),
    requirement_refs: [requirement], changes: [{ path, diff_material_ref: "diff:changed" }],
    planning_contracts: [structuredClone(capabilityContract), structuredClone(phaseContract)],
    materials: [
      { material_ref: "diff:changed", kind: "UNTRUSTED_DIFF", title: "代码差异", path, git_commit: "b".repeat(40), content: diff, sha256: sha(diff) },
      { material_ref: "rule:" + requirement, kind: "REGISTERED_RULE_EXCERPT", title: "本地规则", path: "rules.md", git_commit: "d".repeat(40), content: rule, sha256: sha(rule) },
    ],
    catalog: { status: "DRAFT", dispatch_authorized: false, requirements: [{ id: requirement, material_ref: "rule:" + requirement }] },
    gaps: [], current_candidate_coverage: [], evaluation_status: "NOT_RUN",
    review_request: { schema_version: 1, request_id: "review:selection-test", revision: 1, requester_ref: "operator:test", owner_ref: "owner:test",
      goal: "针对代码变化选择可观察的能力", non_goals: [], predecessor_run_id: null,
      baseline: { commit: "a".repeat(40), reason: "准确本地比较基线", source_ref: "git:baseline" }, candidate: { commit: "b".repeat(40), source_ref: "git:candidate" },
      requirements: [{ id: requirement, kind: "PRESERVE", statement: "保留已确认行为", material_ref: "rule:" + requirement,
        status: "CONFIRMED_LOCAL", authority: "LOCAL_CALIBRATION", owner_ref: "owner:test" }], known_gaps: [] },
  };
  const state: RunState = { run_id: "11111111-1111-4111-8111-111111111111", status: "ACTIVE", candidate_epoch: 1,
    decision_basis_revision: 1, event_seq: 0, config_digest: "config:test", limits: { model_calls: 10, reads: 6, no_progress: 3, plan_repairs: 2 },
    model_calls_used: 2, reads_used: 1, no_progress: 0, hypotheses: [{ id: "H:changed", status: "OPEN",
      statement: "修改可能影响已登记的业务关系。", evidence_refs: ["diff:changed"] }],
    read_receipts: [{ material_ref: "rule:" + requirement, start_line: 1, end_line: 1, receipt_ref: "read:rule" }],
    latest_feedback: null, stop_reason: null };
  const proposal: Proposal = { schema_version: 3, proposal_id: "22222222-2222-4222-8222-222222222222", based_on_decision_revision: 1,
    candidate_epoch: 1, context_view_ref: "context:test", action_kind: "SELECT_CAPABILITY", requirement_refs: [requirement],
    hypothesis_refs: ["H:changed"], evidence_refs: ["diff:changed", "rule:" + requirement], hypothesis_updates: [],
    expected_information: "选择能观察修改关系的能力，再形成实验。", rationale: "接口可用性与实验语义正确性分别核验。",
    decision_frame: { unresolved_questions: [{ id: "q:changed", question: "怎样观察这条修改关系？", why_unresolved: "尚未运行任何候选实验。", evidence_refs: ["diff:changed"] }],
      selected_question_id: "q:changed", outcome_branches: [{ observation: "接口满足机械条件", implication: "形成实验草案", next_action: "PLAN_DRAFT" },
        { observation: "没有能力能观察该变化", implication: "登记能力缺口", next_action: "NOVEL_CHECK" }] },
    payload: { selection: { capability_ref: String(contract.capability_ref), requirement_ref: requirement, hypothesis_ref: "H:changed",
      diff_ref: "diff:changed", changed_fields: ["facts_changed"], observation_field: pure ? "decision.usage_within_limit" : "new_job_created",
      reachability_reason: "使用登记接口观察条件改变后相应的业务状态关系。",
      discrimination_reason: "比较相同输入在基线和候选上的观察差异以区分假设。" } } };
  return { bundle, state, proposal, grounded: [requirement], observed: new Set(["diff:changed", "rule:" + requirement]) };
}

test("原键查找的唯一完整变更选择 J2 后观察，多处或截断改动保留调查", () => {
  const { bundle } = fixture();
  const path = String(bundle.changes[0]!.path), scope = "IntegrationStore.operation";
  const old = { scope, start_line: 40, end_line: 46, changed_lines: [45] };
  const current = { scope, start_line: 40, end_line: 55, changed_lines: [47, 49] };
  const lookup = "current = conn.execute('SELECT latest.job_id FROM support_jobs original JOIN support_jobs latest ON latest.ticket_id = original.ticket_id ORDER BY latest.ticket_revision DESC LIMIT 1').fetchone()";
  const operation = (edits: number[], truncated = false, override = "row['job_id'] = current['job_id']") => {
    const content = [{ schema_version: 1 }, { side: "baseline", changes_truncated: false, changed_source_lines: [45] }, old,
      { side: "candidate", changes_truncated: truncated, changed_source_lines: edits }, current,
      { kind: "ASSIGN", expression: lookup, line: 47, expression_truncated: false },
      { kind: "ASSIGN", expression: override, line: 49, expression_truncated: false }]
      .map(row => JSON.stringify(row)).join("\n");
    return saasPostReevaluationPlanning.describeSourceImpact!({
      path, content, kind: "STATIC_SOURCE_STRUCTURE", material_ref: "structure:test", title: "基线和候选的查找函数",
      git_commit: bundle.candidate_sha, sha256: sha(content)
    }, bundle);
  };
  const exact = operation([47, 49]);
  assert.equal(exact?.sole_changed_operation, true);
  assert.equal(exact?.observation_field, "original_job_reused");
  assert.equal(exact?.required_stage, "observe.j2");
  assert.equal(operation([47, 49, 82])?.sole_changed_operation, undefined);
  assert.equal(operation([47, 49], true)?.sole_changed_operation, undefined);
  assert.equal(operation([47, 49], false, "observed_latest = current['job_id']")?.sole_changed_operation, undefined);
});

test("用量窗口的单端点变化需要等点工况，已有 before/after 与空事件夹具不能冒充区分实验",()=>{
  const f=fixture(true),{bundle,state,proposal,grounded,observed}=f;
  const diffRef="diff:changed",structureRef="structure:commercial",path=bundle.changes[0]!.path as string;
  state.review_planning_mode="CAPABILITY_FIRST";
  state.review_cycle={directions:[{proposal_id:proposal.proposal_id,focus:"H:changed",evidence_refs:[diffRef]}]};
  const expression=(start:string,end:string)=>`selected = sum((number(row['units']) for row in expected if start ${start} instant(row['occurred_at']) ${end} end), Decimal(0))`;
  const setSource=(lower:boolean)=>{
    const baseline=expression("<=","<="),candidate=lower?expression("<","<="):expression("<=","<");
    const diff="-"+baseline+"\n+"+candidate;
    Object.assign(bundle.materials[0]!,{content:diff,sha256:sha(diff)});
    Object.assign(bundle.changes[0]!,{source_structure_material_ref:structureRef});
    bundle.materials=bundle.materials.filter(material=>material.material_ref!==structureRef);
    const data=[{schema_version:1},{side:"baseline",changes_truncated:false,changed_source_lines:[18]},
      {scope:"_coverage_units",start_line:10,end_line:22},
      {kind:"ASSIGN",line:18,expression:baseline,expression_truncated:false,enclosing:[]},
      {side:"candidate",changes_truncated:false,changed_source_lines:[18]},
      {scope:"_coverage_units",start_line:10,end_line:22},
      {kind:"ASSIGN",line:18,expression:candidate,expression_truncated:false,enclosing:[]}];
    const content=data.map(row=>JSON.stringify(row)).join("\n"),sha256=sha(content);
    bundle.materials.push({path,title:"结构",kind:"STATIC_SOURCE_STRUCTURE",material_ref:structureRef,
      git_commit:bundle.candidate_sha,sha256,content});
    return {status:"COMPLETED",receipt_ref:"read:structure",candidate_epoch:1,material_ref:structureRef,content,
      git_commit:bundle.candidate_sha,source_sha256:sha256,fragment_sha256:sha256,start_line:1,end_line:data.length};
  };
  const read=setSource(false);
  assert.deepEqual(knownSourceContrastLimits(bundle,state,diffRef,String(capabilityContract.capability_ref)),[]);
  state.read_receipts.push({...read,candidate_epoch:0});
  assert.deepEqual(knownSourceContrastLimits(bundle,state,diffRef,String(capabilityContract.capability_ref)),[]);
  state.read_receipts[1]=read;
  const choice={...proposal,payload:{selection:{...proposal.payload.selection,changed_fields:["occurred_at","end"]}}};
  assert.ok(assessCapabilitySelection(bundle,state,choice,grounded,observed).issues.some(issue=>issue.code==="SELECTION_REQUIRED_CONTRAST_UNAVAILABLE"));
  assert.deepEqual(selectionOptions(bundle,state,grounded),[]);
  assert.ok(allowedReviewActions(bundle,state,grounded).includes("NOVEL_CHECK"));
  assert.ok(!allowedReviewActions(bundle,state,grounded).includes("READ"));
  assert.ok(!allowedReviewActions(bundle,state,grounded).includes("CLARIFY"));
  assert.equal(completeSourceContrastGaps(bundle,state,grounded)[0]?.registered_interface_limits.length,2);
  assert.equal(investigationReadingFocus(bundle,state,grounded).status,"REGISTERED_CONTRAST_UNAVAILABLE");
  const pureLimits=knownSourceContrastLimits(bundle,state,diffRef,String(capabilityContract.capability_ref));
  assert.equal(pureLimits[0]?.input_name,"commercial_source.coverage.expected_events");
  assert.equal(digest(pureLimits),digest(JSON.parse(JSON.stringify(pureLimits))));
  const phase=String(phaseContract.capability_ref);
  const [limit]=knownSourceContrastLimits(bundle,state,diffRef,phase);
  assert.equal(limit?.required_value,"event_at_original_claim");
  const gap={...proposal,action_kind:"NOVEL_CHECK",payload:{objective:"核实恰好在原申请时间的用量行为",capability_gap:"当前两个工况均不等于申请时间",
    gap_spec:{kind:"INPUT_VALUE_UNSUPPORTED",requirement_ref:"R3",hypothesis_ref:"H:changed",diff_ref:diffRef,capability_ref:phase,
      input_name:"case",required_value:"event_at_original_claim",reason:"早或晚都无法区分这两个比较符。"}}} as unknown as
      Extract<ReviewDecisionProposal,{action_kind:"NOVEL_CHECK"}>;
  const receipt=assessCapabilityGap(bundle,state,gap,grounded,observed);
  assert.equal(receipt.status,"INTERFACE_LIMIT_IDENTIFIED");
  assert.equal((receipt.binding?.current_source_contrast_limit as Json|undefined)?.required_contrast,"EVENT_OCCURRED_AT_ORIGINAL_CLAIM");
  assert.equal(receipt.execution_authorized,false);
  state.read_receipts[1]=setSource(true);
  assert.equal(knownSourceContrastLimits(bundle,state,diffRef,phase)[0]?.required_value,"event_at_renewal");
});
const assess = (f: ReturnType<typeof fixture>) => assessCapabilitySelection(f.bundle, f.state, f.proposal, f.grounded, f.observed);
const codes = (f: ReturnType<typeof fixture>) => assess(f).issues.map(issue => issue.code);

/** 缺口与选择使用同一真实安装清单；这里只检验接口限制，不把合成业务理由当成正确需求。 */
function gap(f:ReturnType<typeof fixture>,details:Json) {
  const value={...f.proposal,action_kind:"NOVEL_CHECK",payload:{objective:"为本变化提出所需观察",capability_gap:"核对工具是否具有所需接口。",
    gap_spec:{version:1,requirement_ref:f.grounded[0],hypothesis_ref:"H:changed",diff_ref:"diff:changed",
      capability_ref:phaseContract.capability_ref,...details}}};
  if(details.kind==="NO_REGISTERED_CAPABILITY")delete (value.payload.gap_spec as Json).capability_ref;
  return value as Extract<ReviewDecisionProposal,{action_kind:"NOVEL_CHECK"}>;
}
const assessGap=(f:ReturnType<typeof fixture>,p:ReturnType<typeof gap>)=>assessCapabilityGap(f.bundle,f.state,p,f.grounded,f.observed);

test("原生零聚合与申请窗口零用量有别，两个固定工况均无法隔离账期门槛",()=>{
  const f=fixture(true),path=String(f.bundle.changes[0]!.path),ref="structure:commercial-native-period";
  f.state.review_planning_mode="CAPABILITY_FIRST";
  f.state.review_cycle={directions:[{proposal_id:f.proposal.proposal_id,focus:"H:changed",evidence_refs:["diff:changed"]}]};
  Object.assign(f.bundle.changes[0]!,{source_structure_material_ref:ref});
  const guard="any((not _same_time(reconciliation.get('native_period_' + label), period.get(field)) or not _same_time(link.get('native_period_' + label), period.get(field)) for label, field in (('start', 'from_datetime'), ('end', 'to_datetime'))))";
  const side=(name:string,expression:string)=>[
    {side:name,changes_truncated:false,changed_source_lines:[20]},
    {scope:"_coverage_units",start_line:4,end_line:25},
    {kind:"ASSIGN",line:10,expression:"native = normalized_lago_usage(context, terms['metric_code'], terms['unit'])",expression_truncated:false,enclosing:[]},
    {kind:"IF",line:15,expression:"native is None or (native != total)",expression_truncated:false,enclosing:[]},
    {kind:"IF",line:20,expression,expression_truncated:false,enclosing:[]},
  ];
  const rows=[{schema_version:1},...side("baseline",guard),...side("candidate","native != 0 and "+guard)];
  const content=rows.map(row=>JSON.stringify(row)).join("\n"),sha256=sha(content);
  f.bundle.materials.push({path,title:"结构",kind:"STATIC_SOURCE_STRUCTURE",material_ref:ref,
    git_commit:f.bundle.candidate_sha,sha256,content});
  assert.deepEqual(completeSourceContrastGaps(f.bundle,f.state,f.grounded),[]);
  f.state.read_receipts.push({status:"COMPLETED",receipt_ref:"read:structure",candidate_epoch:1,material_ref:ref,content,
    git_commit:f.bundle.candidate_sha,source_sha256:sha256,fragment_sha256:sha256,start_line:1,end_line:rows.length});
  const [gap]=completeSourceContrastGaps(f.bundle,f.state,f.grounded);
  assert.equal(gap?.required_contrast,"ZERO_NATIVE_USAGE_PERIOD_MISMATCH");
  assert.deepEqual(gap?.registered_interface_limits.map(row=>[row.capability_ref,row.kind]),[
    ["probe.commercial_decision","INPUT_FIELD_MISSING"],["experiment.usage_reassessment","INPUT_VALUE_UNSUPPORTED"]]);
  assert.deepEqual(selectionOptions(f.bundle,f.state,f.grounded),[]);
  assert.ok(allowedReviewActions(f.bundle,f.state,f.grounded).includes("NOVEL_CHECK"));
  assert.ok(!allowedReviewActions(f.bundle,f.state,f.grounded).includes("SELECT_CAPABILITY"));
  const chosen={...f.proposal,payload:{selection:{...f.proposal.payload.selection,capability_ref:String(phaseContract.capability_ref),
    observation_field:"final_eligibility"}}};
  assert.ok(assessCapabilitySelection(f.bundle,f.state,chosen,f.grounded,f.observed).issues
    .some(issue=>issue.code==="SELECTION_REQUIRED_CONTRAST_UNAVAILABLE"));
});

test("阶段观察：同名的重放字段不能测量 J2 可见后的行为",()=>{
  const f=fixture(),original=f.proposal.payload.selection;
  const pick=(observation_field:string,after_stage_ref:string)=>assessCapabilitySelection(
    f.bundle,f.state,{...f.proposal,payload:{selection:{...original,observation_field,after_stage_ref}}},f.grounded,f.observed);
  const catalog=capabilitySelectionCatalog(f.bundle,true).find(row=>row.capability_ref===phaseContract.capability_ref);
  const observations=catalog!.observations as Json[];
  assert.equal(observations.find(row=>row.field==="retry_reused")?.capture_stage,"retry");
  assert.equal(observations.find(row=>row.field==="old_context_unchanged")?.capture_stage,"observe.old");
  assert.equal(pick("retry_reused","observe.j2").issues[0]?.code,"SELECTION_OBSERVATION_TOO_EARLY");
  assert.equal(pick("retry_reused","retry").issues[0]?.code,"SELECTION_OBSERVATION_TOO_EARLY");
  assert.equal(pick("retry_reused","invented").issues[0]?.code,"SELECTION_OBSERVATION_STAGE_UNBOUND");
  assert.deepEqual(pick("old_context_unchanged","observe.j2").binding?.observation_timing,
    {capture_stage:"observe.old",after_stage_ref:"observe.j2"});
  assert.equal(pick("retry_reused","seal").status,"BOUND_CAPABILITY");
  assert.equal(assess(f).status,"BOUND_CAPABILITY","历史提案允许不声明时点");
});

test("阶段缺口：已登记阶段仍可能缺少一个更晚的实际调用",()=>{
  const f=fixture(),detail={kind:"STAGE_MISSING",stage_ref:"retry"};
  const proposal=gap(f,{...detail,after_stage_ref:"observe.j2"});
  assert.doesNotThrow(()=>parseReviewDecisionProposal(proposal));
  const accepted=assessGap(f,proposal);
  assert.equal(accepted.status,"INTERFACE_LIMIT_IDENTIFIED");
  assert.deepEqual(accepted.binding?.stage_scope,{stage_ref:"retry",after_stage_ref:"observe.j2",
    registered_stage_order:phaseContract.stages});
  assert.equal(accepted.execution_authorized,false);
  assert.equal(assessGap(f,gap(f,{...detail,after_stage_ref:"seal"})).issues[0]?.code,"CAPABILITY_GAP_STAGE_ALREADY_SUPPORTED");
  assert.equal(assessGap(f,gap(f,{...detail,after_stage_ref:"invented"})).issues[0]?.code,"CAPABILITY_GAP_STAGE_ORDER_UNBOUND");
});

test("能力缺口：未知结果不能代替具体接口缺项，已有字段、取值、阶段均返回确定性反证",()=>{
  const f=fixture();
  const vague=gap(f,{kind:"OBSERVATION_MISSING",observation_field:"new_job_created"});delete (vague.payload as Json).gap_spec;
  assert.equal(assessGap(f,vague).issues[0]!.code,"CAPABILITY_GAP_SPEC_REQUIRED");
  for(const [details,expected] of [
    [{kind:"INPUT_FIELD_MISSING",input_name:"case"},"CAPABILITY_GAP_INPUT_ALREADY_SUPPORTED"],
    [{kind:"INPUT_VALUE_UNSUPPORTED",input_name:"case",required_value:"late_usage"},"CAPABILITY_GAP_VALUE_ALREADY_SUPPORTED"],
    [{kind:"OBSERVATION_MISSING",observation_field:"new_job_created"},"CAPABILITY_GAP_OBSERVATION_ALREADY_SUPPORTED"],
    [{kind:"STAGE_MISSING",stage_ref:(phaseContract.stages as string[])[0]},"CAPABILITY_GAP_STAGE_ALREADY_SUPPORTED"],
    [{kind:"INVOCATION_MASKS_CHANGE",observation_field:"new_job_created"},"CAPABILITY_GAP_MASKING_NOT_ESTABLISHED"],
    [{kind:"NO_REGISTERED_CAPABILITY",required_operation:"执行当前实验"},"CAPABILITY_GAP_REGISTERED_SCOPE_EXISTS"],
  ] as [Json,string][])assert.ok(assessGap(f,gap(f,details)).issues.some(i=>i.code===expected),expected);
});

test("能力缺口：真实接口限制只生成待审主张，不签发全局缺口、业务必要性或执行权限",()=>{
  const f=fixture(),before=digest(f);
  for(const details of [
    {kind:"INPUT_FIELD_MISSING",input_name:"message_override"},
    {kind:"INPUT_VALUE_UNSUPPORTED",input_name:"case",required_value:"unchanged_facts_new_key"},
    {kind:"OBSERVATION_MISSING",observation_field:"delivery_lag_ms"},
    {kind:"STAGE_MISSING",stage_ref:"explicit_identity_revocation"},
  ]) {
    const result=assessGap(f,gap(f,details));assert.equal(result.status,"INTERFACE_LIMIT_IDENTIFIED");
    assert.equal(result.binding?.contract_digest,digest(phaseContract));
    assert.equal(result.semantic_correctness,"NOT_ESTABLISHED");assert.equal(result.global_capability_gap_confirmed,false);
    assert.equal(result.execution_authorized,false);assert.equal(result.business_executed,false);
  }
  assert.equal(digest(f),before,"接口核对不改动来源、假设或已选工具");
  const unknown=gap(f,{kind:"INPUT_VALUE_UNSUPPORTED",input_name:"nonexistent",required_value:"true"});
  assert.ok(assessGap(f,unknown).issues.some(i=>i.code==="CAPABILITY_GAP_INPUT_NOT_REGISTERED"));
  const pure=fixture(true),freeInput=(capabilityContract.inputs as Json[]).find(i=>!Array.isArray(i.enum))!;
  const free=gap(pure,{kind:"INPUT_VALUE_UNSUPPORTED",capability_ref:capabilityContract.capability_ref,input_name:freeInput.name,required_value:"anything"});
  assert.ok(assessGap(pure,free).issues.some(i=>i.code==="CAPABILITY_GAP_VALUE_LIMIT_NOT_ESTABLISHED"));
});

test("能力缺口：错误规则、假设、diff、漂移合同不能组成可信关联；无注册范围与不可达源码分开",()=>{
  for(const [mutate,code] of [
    [(f:ReturnType<typeof fixture>)=>{f.grounded=[];},"CAPABILITY_GAP_RULE_NOT_GROUNDED"],
    [(f:ReturnType<typeof fixture>)=>{f.state.hypotheses=f.state.hypotheses.map(h=>({...h,evidence_refs:[]}));},"CAPABILITY_GAP_HYPOTHESIS_NOT_GROUNDED"],
    [(f:ReturnType<typeof fixture>)=>{f.observed.clear();},"CAPABILITY_GAP_DIFF_NOT_OBSERVED"],
    [(f:ReturnType<typeof fixture>)=>{f.bundle.planning_contracts=f.bundle.planning_contracts!.map(c=>({...c,id:"drift"}));},"CAPABILITY_GAP_CONTRACT_NOT_APPLICABLE"],
  ] as [(f:ReturnType<typeof fixture>)=>void,string][]) {
    const f=fixture(),p=gap(f,{kind:"OBSERVATION_MISSING",observation_field:"new_signal"});mutate(f);
    assert.ok(assessGap(f,p).issues.some(i=>i.code===code),code);
  }
  const f=fixture();f.bundle.planning_contracts=[];
  const p=gap(f,{kind:"NO_REGISTERED_CAPABILITY",required_operation:"独立观察新的接口"});
  assert.equal(assessGap(f,p).status,"INTERFACE_LIMIT_IDENTIFIED");
  const update=gap(f,{kind:"OBSERVATION_MISSING",observation_field:"new_signal"});
  (update as unknown as Json).hypothesis_updates=[{id:"H:changed",statement:"悄悄改为已验证",status:"SUPPORTED",evidence_refs:[]}];
  assert.ok(assessGap(f,update).issues.some(i=>i.code==="CAPABILITY_GAP_HYPOTHESIS_UPDATE_NOT_ALLOWED"));
});

test("调用前提屏蔽只排除全部相关阶段均无区分力的观察；未读、未知或漂移不能冒充证明",()=>{
  const f=fixture(),change=f.bundle.changes[0]!,path=String(change.path);
  const originals=["baseline","candidate"].map((side,i)=>({material_ref:side+":source",kind:side.toUpperCase()+"_SOURCE",
    title:side,path,git_commit:(i?"b":"a").repeat(40),sha256:sha(side+"\nfixture line 2\nfixture line 3"),content:side+"\nfixture line 2\nfixture line 3"}));
  const callers=["baseline","candidate"].flatMap(side=>Object.entries(invocationPolicy.caller_source_sha256).map(([path,sha256])=>({
    material_ref:`${side}:${path}`,sha256,git_commit:side==="baseline"?f.bundle.baseline_sha:f.bundle.candidate_sha})));
  // 合成元数据只检查绑定门禁；真正 Python 计算与实际 Git 来源另由装配/分析测试验证。
  const row={kind:"INVOCATION_RELEVANCE",schema_version:1,policy_id:invocationPolicy.id,
    policy_sha256:(phaseContract.source_files as Json)["protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json"],
    caller_sources:callers,authority:"CONDITIONAL_EXPRESSION_ANALYSIS_NOT_BUSINESS_VERDICT",status:"ANALYZED",
    profiles:Object.entries(invocationPolicy.profiles).map(([name,bindings])=>({profile:name,argument_bindings:bindings,
      status:name==="reevaluate"?"NOT_ESTABLISHED":"MASKED",edits:[{baseline_line:3,candidate_line:3,
        baseline_expression:"parent_job is not None and facts_changed",candidate_expression:"False",
        status:name==="reevaluate"?"NOT_ESTABLISHED":"MASKED",...(name==="reevaluate"?{}:{equal_expression_value:false})}]}))};
  const header={schema_version:1,parser:"python-ast-structure.v1",authority:"STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF",
    derived_sources:originals.map((m,i)=>({side:i?"candidate":"baseline",material_ref:m.material_ref,git_commit:m.git_commit,sha256:m.sha256}))};
  const content=JSON.stringify(header)+"\n"+JSON.stringify(row)+"\n";
  const structure={material_ref:"structure:changed",kind:"STATIC_SOURCE_STRUCTURE",title:"结构",path,
    git_commit:f.bundle.candidate_sha,sha256:sha(content),content};
  Object.assign(change,{baseline_material_ref:originals[0]!.material_ref,candidate_material_ref:originals[1]!.material_ref,
    source_structure_material_ref:structure.material_ref});
  f.bundle.materials.push(...originals,...callers.map(c=>({...c,kind:c.material_ref.startsWith("baseline:")?"BASELINE_SOURCE":"CANDIDATE_SOURCE",
    path:c.material_ref.slice(c.material_ref.indexOf(":")+1),title:"caller identity fixture",content:"metadata only"})),structure);
  validateSourceStructures(f.bundle);
  assert.deepEqual(invocationRelevance(f.bundle,"diff:changed").excluded_observations,["retry_reused","initial_eligibility"]);
  assert.equal(sourceInvestigation(f.bundle,f.state,"diff:changed").invocation_relevance,undefined,"未读计算产物不注入模型上下文");
  f.state.read_receipts.push({status:"COMPLETED",material_ref:structure.material_ref,source_sha256:structure.sha256,
    git_commit:structure.git_commit,start_line:1,end_line:3,receipt_ref:"read:structure"});
  f.state.review_planning_mode="CAPABILITY_FIRST";f.state.review_cycle={directions:[{
    proposal_id:"initial-direction",focus:"H:changed",evidence_refs:["diff:changed"]}]};
  const allowedFields:string[]=[];
  const visit=(value:unknown):void=>{
    if(!value||typeof value!=="object")return;
    const properties=(value as Json).properties as Json|undefined;
    if((properties?.capability_ref as Json|undefined)?.const===phaseContract.capability_ref&&
      (properties?.diff_ref as Json|undefined)?.const==="diff:changed")
      allowedFields.push(...(properties?.observation_field as {enum:string[]}).enum);
    for(const child of Object.values(value))visit(child);
  };
  visit(reviewModelSchema(f.bundle,f.state,f.grounded));
  assert.deepEqual([...new Set(allowedFields)].sort(),["new_job_created","old_context_unchanged"],"原生模型选择空间和接收门禁保持同一排除范围");
  Object.assign(f.proposal.payload.selection,{observation_field:"retry_reused"});
  assert.ok(codes(f).includes("SELECTION_CHANGE_MASKED_BY_INVOCATION"));
  assert.equal(assessGap(f,gap(f,{kind:"INVOCATION_MASKS_CHANGE",observation_field:"retry_reused"})).status,"INTERFACE_LIMIT_IDENTIFIED");
  assert.ok(assessGap(f,gap(f,{kind:"INVOCATION_MASKS_CHANGE",observation_field:"new_job_created"})).issues.some(i=>i.code==="CAPABILITY_GAP_MASKING_NOT_ESTABLISHED"));
  for(const field of ["new_job_created","old_context_unchanged"]) {
    Object.assign(f.proposal.payload.selection,{observation_field:field});assert.equal(assess(f).status,"BOUND_CAPABILITY");
    assert.equal(assess(f).semantic_correctness,"NOT_ESTABLISHED");
  }
  for(const mutate of [(r:typeof row)=>{r.policy_id="other";},(r:typeof row)=>{r.caller_sources[0]!.sha256="0".repeat(64);},
    (r:typeof row)=>{r.profiles[0]!.argument_bindings={parent_job:"unexpected"};},(r:typeof row)=>{r.profiles[0]!.status="NOT_ESTABLISHED";}]) {
    const changed=structuredClone(row);mutate(changed);
    assert.throws(()=>validateInvocationAnalysis(f.bundle,change,{...structure,content:JSON.stringify(header)+"\n"+JSON.stringify(changed)}),/INVOCATION_ANALYSIS/);
  }
  const contextual=structuredClone(row),edit=contextual.profiles[0]!.edits[0]! as Json;
  edit.context_proof={kind:"ENCLOSING_EXPRESSION",ancestor_depth:1,
    baseline_span:{start_line:2,end_line:3},candidate_span:{start_line:2,end_line:3},
    baseline_expression:"parent_job is not None and facts_changed",
    candidate_expression:"parent_job is not None and not facts_changed"};
  const validate=(value:typeof row)=>validateInvocationAnalysis(f.bundle,change,{...structure,
    content:JSON.stringify(header)+"\n"+JSON.stringify(value)});
  validate(contextual);
  // 不能用别处的源码范围、无界父链或非标量值伪装成有来源的排除条件。
  for(const mutate of [
    (e:Json)=>{(e.context_proof as Json).ancestor_depth=33;},
    (e:Json)=>{(e.context_proof as Json).baseline_span={start_line:1,end_line:2};},
    (e:Json)=>{(e.context_proof as Json).candidate_span={start_line:2,end_line:4};},
    (e:Json)=>{(e.context_proof as Json).kind="BUSINESS_PASS";},
    (e:Json)=>{e.equal_expression_value={value:false};},
    (e:Json)=>{e.equal_expression_value=Number.MAX_SAFE_INTEGER+1;},
    (e:Json)=>{e.status="NOT_ESTABLISHED";},
  ]){
    const wrong=structuredClone(contextual);mutate(wrong.profiles[0]!.edits[0]! as Json);
    assert.throws(()=>validate(wrong),/INVOCATION_(CONTEXT_PROOF|ANALYSIS)_INVALID/);
  }

  // 初次无快照的前提可以排除初次观察，对同键重试和显式重评的调用假设无影响。
  const policy = JSON.parse(readFileSync(new URL(
    "../../../protocols/verify-agent/capabilities/phase-fresh-submit.v1.json", import.meta.url), "utf8")) as Json;
  const pristine = { kind: "FRESH_SUBMIT_RELEVANCE", schema_version: 1, policy_ref: policy.id,
    precondition: policy.precondition, lookup_prefix_sha256: policy.lookup_prefix_sha256,
    sources: originals.map(({ material_ref, sha256, git_commit }) => ({ material_ref, sha256, git_commit })),
    masked_spans: [{ baseline_span: { start_line: 2, end_line: 3 }, candidate_span: { start_line: 3, end_line: 3 } }],
  };
  const unknown = { ...row, profiles: row.profiles.map(profile => ({ ...profile, status: "NOT_ESTABLISHED",
    edits: profile.edits.map(({ equal_expression_value: _value, ...edit }) => ({ ...edit, status: "NOT_ESTABLISHED" })) })) };
  const originalProof = [header, unknown, pristine].map(value => JSON.stringify(value)).join("\n");
  Object.assign(structure, { content: originalProof, sha256: sha(originalProof) });
  validateSourceStructures(f.bundle);
  assert.deepEqual(invocationRelevance(f.bundle, "diff:changed").excluded_observations, ["initial_eligibility"]);
  assert.equal(sourceInvestigation(f.bundle, f.state, "diff:changed").status, "READ_REQUIRED");
  f.state.read_receipts.push({ status: "COMPLETED", material_ref: structure.material_ref, source_sha256: structure.sha256,
    git_commit: structure.git_commit, start_line: 1, end_line: 3, receipt_ref: "read:fresh-submit" });
  Object.assign(f.proposal.payload.selection, { observation_field: "initial_eligibility" });
  assert.ok(codes(f).includes("SELECTION_CHANGE_MASKED_BY_INVOCATION"));
  Object.assign(f.proposal.payload.selection, { observation_field: "new_job_created" });
  assert.equal(assess(f).status, "BOUND_CAPABILITY");
  const foreign = { ...pristine, sources: [pristine.sources[1], pristine.sources[0]] };
  assert.throws(() => validateInvocationAnalysis(f.bundle, change, { ...structure,
    content: [header, unknown, foreign].map(value => JSON.stringify(value)).join("\n") }), /FRESH_SUBMIT_ANALYSIS_BINDING_MISMATCH/);

  const effect = { kind:"ADMISSION_EFFECT", schema_version:1, policy_ref:"phase-admission-effect.v1",
    policy_digest:admissionEffectPolicyDigest, fixture_digest:phaseUsageFixtureDigest, sources:pristine.sources,
    profiles:[{case:"late_usage",baseline:"NEW_JOB",candidate:"NEW_JOB"}, {case:"post_claim_usage",baseline:"NEW_JOB",candidate:"REUSE_JOB"}] };
  const combined = [header, unknown, pristine, effect].map(value => JSON.stringify(value)).join("\n");
  Object.assign(structure, {content:combined,sha256:sha(combined)});
  validateSourceStructures(f.bundle);
  assert.equal(sourceInvestigation(f.bundle,f.state,"diff:changed").invocation_relevance,undefined);
  f.state.read_receipts.push({status:"COMPLETED",material_ref:structure.material_ref,source_sha256:structure.sha256,
    git_commit:structure.git_commit,start_line:1,end_line:4,receipt_ref:"read:admission-effect",
    candidate_epoch:f.state.candidate_epoch,content:combined,fragment_sha256:sha(combined)});
  f.state.working_evidence_focus = "read:admission-effect";
  const evidence = reviewWorkingEvidence(f.bundle,f.state);
  assert.equal(evidence.receipts.at(-1)?.body_status,"OMITTED_RECALL_AVAILABLE");
  assert.equal(evidence.recall_windows.at(-1)?.material_ref,structure.material_ref);
  f.state.latest_feedback = {status:"CACHE_REUSED",result:{receipt_ref:"read:admission-effect"}};
  assert.ok(reviewWorkingEvidence(f.bundle,f.state).receipts.at(-1)?.content ||
    reviewWorkingEvidence(f.bundle,f.state).receipts.at(-1)?.content_view);
  f.state.latest_feedback = null;
  // 重放上轮的边界：读过同一任务内的相邻规则，剩余探索刚好只够一次补读和
  // 选测/起草。原生 Schema 和动作菜单应共同导向缺失的 R6，避免消耗修正池。
  const adjacent=structuredClone(f.bundle);
  adjacent.requirement_refs.push("R3");
  (adjacent.catalog.requirements as Json[]).push({id:"R3",material_ref:"rule:R3"});
  const request=adjacent.review_request!;
  adjacent.review_request={...request,requirements:[...request.requirements,
    {...request.requirements[0]!,id:"R3",material_ref:"rule:R3"}]};
  adjacent.materials.push({...adjacent.materials.find(m=>m.material_ref==="rule:R6")!,material_ref:"rule:R3"});
  const recovered=structuredClone(f.state);
  recovered.read_receipts=recovered.read_receipts.filter(row=>row.material_ref!=="rule:R6");
  recovered.review_cycle!.decisions_completed=4;
  const focus=investigationReadingFocus(adjacent,recovered,["R3"]);
  assert.equal(focus.status,"DIRECT_OBSERVATION_RULE_READ_REQUIRED");
  assert.deepEqual(focus.restricted_material_refs,["rule:R6"]);
  assert.deepEqual([...new Set(investigationReadCatalog(adjacent,recovered,["R3"]).map(row=>row.material_ref))],["rule:R6"]);
  assert.ok(allowedReviewActions(adjacent,recovered,["R3"]).includes("READ"));
  assert.ok(!allowedReviewActions(adjacent,recovered,["R3"]).includes("SELECT_CAPABILITY"));
  const rejectedGap=gap(f,{kind:"OBSERVATION_MISSING",observation_field:"old_context_unchanged"});
  const assessedGap=assessGap(f,rejectedGap);
  assert.equal(assessedGap.registered_observation?.observation_field,"new_job_created");
  assert.equal(assessedGap.issues[0]?.code,"CAPABILITY_GAP_DIRECT_OBSERVATION_AVAILABLE");
  recovered.review_cycle!.decisions_completed++;
  const after=allowedReviewActions(adjacent,recovered,["R3","R6"]);
  assert.ok(after.includes("SELECT_CAPABILITY")&&!after.includes("READ")&&!after.includes("NOVEL_CHECK"));

  Object.assign(f.proposal.payload.selection,{observation_field:"old_context_unchanged"});
  assert.ok(codes(f).includes("SELECTION_DIRECT_OBSERVATION_REQUIRED"));
  allowedFields.length=0;
  visit(reviewModelSchema(f.bundle,f.state,f.grounded));
  assert.deepEqual([...new Set(allowedFields)],["new_job_created"]);
  Object.assign(f.proposal.payload.selection,{observation_field:"new_job_created"});
  assert.equal(assess(f).status,"BOUND_CAPABILITY");
  const selected=assess(f).binding!;
  const normative=f.bundle.materials.find(material=>material.material_ref==="rule:R6")!;
  Object.assign(normative,{content:phaseAssertionPolicy.source_fragment,sha256:phaseAssertionPolicy.source_fragment_sha256});
  f.state.read_receipts[0]={status:"COMPLETED",candidate_epoch:f.state.candidate_epoch,material_ref:normative.material_ref,
    receipt_ref:"read:R6",source_sha256:normative.sha256,git_commit:normative.git_commit,content:normative.content,
    fragment_sha256:normative.sha256,start_line:1,end_line:normative.content.split("\n").length};
  const selectionBasis=reviewPlanBasis(f.bundle,f.state);
  f.state.review_cycle!.selection = { ...selected, ref:"selection:structural-branch",
    digest:digest({basis:selectionBasis,selection:f.proposal.payload.selection,contract_digest:selected.contract_digest}),
    basis_digest:selectionBasis,status:"BOUND_CAPABILITY",proposal:f.proposal };
  // 已读源码只在准确选择上解锁引用。模型仍需填写试验理由，不能覆写来源值。
  const definitions = reviewModelSchema(f.bundle,f.state,f.grounded).$defs as Json;
  const variant = ((definitions.planDraft as Json).oneOf as Json[])[0]!.properties as Json;
  const allowedCase = (field: string) => ((((variant[field] as Json).items as Json).properties as Json).value as Json).const;
  assert.equal(allowedCase("inputs"),"post_claim_usage");
  assert.equal(allowedCase("control_inputs"),"late_usage");
  const forecast=contextView(f.bundle,f.state).admission_forecast_basis as Json;
  assert.deepEqual(variant.source_forecast_axes_ref,{const:forecast.axes_ref});
  assert.equal(variant.expected_candidate,undefined);
  assert.equal(variant.expected_baseline,undefined);
  assert.equal(variant.forecast_relation,undefined);
  assert.equal(variant.control_relation,undefined);
  assert.deepEqual(forecast.main,{case:"post_claim_usage",expected_baseline:"true",expected_candidate:"false",forecast_relation:"DIFFERENT"});
  assert.deepEqual(forecast.normative,{expected_value:"true",source_material_ref:"rule:R6"});
  assert.equal(forecast.business_executed,false);
  const reversed={...f.proposal,action_kind:"PLAN_DRAFT",payload:{draft:{
    capability_ref:phaseContract.capability_ref,requirement_ref:"R6",diff_ref:"diff:changed",changed_fields:["facts_changed"],
    objective:"核对显式重新评估在新事实后是否创建另一 Job。",plan_semantics_version:2,forecast_relation:"DIFFERENT",
    inputs:[{name:"case",value:"post_claim_usage"}],control_inputs:[{name:"case",value:"late_usage"}],
    phase_stages:phaseContract.stages,observation_field:"new_job_created",operator:"EQUALS",
    expected_value:"true",expected_baseline:"false",expected_candidate:"true",control_relation:"SAME",
    control_reason:"保留共同的账单并比较两种事件在申请窗口内的不同贡献。",
    change_reason:"推断改变的 guard 会使候选复用旧 Job。",
  }}} as unknown as Extract<ReviewDecisionProposal,{action_kind:"PLAN_DRAFT"}>;
  const rejected=compilePhasePlan(f.bundle,reversed);
  assert.deepEqual(rejected.issues.map(issue=>[issue.code,issue.path]),[
    ["PHASE_ADMISSION_FORECAST_CONFLICT","/payload/draft/expected_baseline"],
    ["PHASE_ADMISSION_FORECAST_CONFLICT","/payload/draft/expected_candidate"],
  ]);
  assert.equal(rejected.phase_plan,undefined);
  const corrected={...reversed,payload:{draft:{...reversed.payload.draft,expected_baseline:"true",expected_candidate:"false"}}};
  assert.equal(compilePhasePlan(f.bundle,corrected).status,"BOUND_PLAN");
  const {expected_baseline,expected_candidate,forecast_relation,control_relation,...wireDraft}=reversed.payload.draft;
  const wire={...reversed,payload:{draft:{...wireDraft,source_forecast_ref:forecast.forecast_ref}}};
  const expanded=parseReviewDecisionProposal(expandReviewModelBody(wire as Json,f.bundle,f.state));
  assert.equal(expanded.action_kind,"PLAN_DRAFT");
  if(expanded.action_kind!=="PLAN_DRAFT")throw new Error("EXPECTED_PHASE_DRAFT");
  assert.equal(expanded.payload.draft.expected_baseline,"true");
  assert.equal(expanded.payload.draft.expected_candidate,"false");
  assert.equal(expanded.payload.draft.expected_value,"true");
  assert.equal(expanded.payload.draft.forecast_relation,"DIFFERENT");
  assert.equal(expanded.payload.draft.control_relation,"SAME");
  assert.equal("source_forecast_ref" in expanded.payload.draft,false);
  const legacy=compilePhasePlan(f.bundle,expanded);
  assert.equal(legacy.status,"BOUND_PLAN");
  assert.equal(legacy.phase_plan?.phase_control_forecast,undefined);
  const separateWire={...reversed,payload:{draft:{...wireDraft,source_forecast_axes_ref:forecast.axes_ref}}};
  const separate=parseReviewDecisionProposal(expandReviewModelBody(separateWire as Json,f.bundle,f.state));
  if(separate.action_kind!=="PLAN_DRAFT")throw new Error("EXPECTED_PHASE_DRAFT");
  assert.equal(separate.payload.draft.phase_control_forecast_version,1);
  assert.equal(separate.payload.draft.control_relation,"DIFFERENT");
  const compiled=compilePhasePlan(f.bundle,separate);
  assert.equal(compiled.status,"BOUND_PLAN");
  assert.deepEqual(compiled.phase_plan?.phase_control_forecast,
    {schema_version:1,baseline:"SAME",candidate:"DIFFERENT",control_across_versions:"SAME"});
  const wrongAxis={...separate,payload:{draft:{...separate.payload.draft,control_relation:"SAME" as const}}};
  assert.equal(compilePhasePlan(f.bundle,wrongAxis).issues[0]?.code,"PHASE_CONTROL_FORECAST_COMPARISON_MISMATCH");
  f.state.review_cycle!.draft={ref:"plan:scoped-observation",digest:digest(separate),basis_digest:reviewPlanBasis(f.bundle,f.state),
    status:"BOUND_PLAN",compiled:null,proposal:separate,phase_plan:compiled.phase_plan,issues:[]};
  const scope=contextView(f.bundle,f.state).phase_plan_review_scope as Json;
  assert.equal((scope.planned_observation as Json).obligation_ref,"R6:NEW_FACTS_NEW_ASSESSMENT");
  assert.deepEqual(scope.sibling_obligations_without_a_plan,[
    {obligation_ref:"R6:SAME_OPERATION_REUSES_JOB",observation_field:"retry_reused"},
    {obligation_ref:"R6:OLD_SNAPSHOT_IMMUTABLE",observation_field:"old_context_unchanged"},
  ]);
  assert.deepEqual(scope.requirements_awaiting_business_verification,["R6"]);
  assert.equal(scope.experiment_executed,false);
  const stale={...wire,payload:{draft:{...wire.payload.draft,source_forecast_ref:"forecast:"+"f".repeat(64)}}};
  assert.deepEqual((expandReviewModelBody(stale as Json,f.bundle,f.state).payload as Json).draft,stale.payload.draft);
  const mixed={...wire,payload:{draft:{...wire.payload.draft,expected_candidate:"true"}}};
  assert.deepEqual((expandReviewModelBody(mixed as Json,f.bundle,f.state).payload as Json).draft,mixed.payload.draft);
  const badEffect={...effect,fixture_digest:"f".repeat(64)};
  assert.throws(()=>validateInvocationAnalysis(f.bundle,change,{...structure,
    content:[header,unknown,pristine,badEffect].map(value=>JSON.stringify(value)).join("\n")}),/ADMISSION_EFFECT_BINDING_MISMATCH/);
});

test("新任务须完整读取两侧来源绑定的函数结构；失败、跨候选和有缺页的回执不能解锁选择",()=>{
  const f=fixture(),change=f.bundle.changes[0]!, path=String(change.path);
  const originals=["baseline","candidate"].map((side,i)=>({material_ref:side+":source",kind:side.toUpperCase()+"_SOURCE",
    title:side,path,git_commit:(i ? "b" : "a").repeat(40),content:"def run():\n    return "+i,sha256:sha("source:"+side)}));
  Object.assign(change,{baseline_material_ref:originals[0]!.material_ref,candidate_material_ref:originals[1]!.material_ref,
    source_structure_material_ref:"structure:changed"});
  const header={schema_version:1,parser:"python-ast-structure.v1",authority:"STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF",
    derived_sources:originals.map((m,i)=>({side:i ? "candidate" : "baseline",material_ref:m.material_ref,sha256:m.sha256,git_commit:m.git_commit}))};
  const content=JSON.stringify(header)+"\n{}\n{}";
  const material={material_ref:"structure:changed",kind:"STATIC_SOURCE_STRUCTURE",title:"结构",path,git_commit:f.bundle.candidate_sha,content,sha256:sha(content)};
  f.bundle.materials.push(...originals,material);
  validateSourceStructures(f.bundle);
  assert.ok(codes(f).includes("SELECTION_SOURCE_STRUCTURE_READ_REQUIRED"));
  const receipt={status:"COMPLETED",material_ref:material.material_ref,source_sha256:material.sha256,git_commit:material.git_commit,
    start_line:1,end_line:1,receipt_ref:"read:structure:first"};
  f.state.read_receipts.push(receipt,{...receipt,start_line:3,end_line:3});
  assert.equal(sourceInvestigation(f.bundle,f.state,"diff:changed").status,"READ_REQUIRED");
  for(const changed of [{status:"UNKNOWN"},{source_sha256:"0".repeat(64)},{git_commit:f.bundle.baseline_sha}]) {
    f.state.read_receipts.push({...receipt,start_line:2,end_line:2,...changed});
    assert.ok(codes(f).includes("SELECTION_SOURCE_STRUCTURE_READ_REQUIRED"));
  }
  f.state.read_receipts.push({...receipt,start_line:2,end_line:2});
  assert.equal(assess(f).status,"BOUND_CAPABILITY");
  assert.equal(assess(f).semantic_correctness,"NOT_ESTABLISHED");
  originals[0]!.sha256="0".repeat(64);
  assert.throws(()=>validateSourceStructures(f.bundle),/SOURCE_STRUCTURE_ORIGINAL_MISMATCH/);
});

test("差异锚点只来自已展示增删行或已读片段，不能从隐藏尾部和旁边源码补出",()=>{
  const {bundle,state}=fixture();
  const content='--- hidden_header\n+++ hidden_header\n- old_name\n+ visible_name = instant(payment["paid_at"])\n'+(' context\n'.repeat(600))+'+ tail_only\n';
  Object.assign(bundle.materials[0]!,{content,sha256:sha(content)});
  const anchors=visibleDiffAnchors(bundle,state,"diff:changed");
  assert.ok(anchors.includes("visible_name"));assert.ok(anchors.includes("old_name"));
  assert.ok(anchors.includes("paid_at"));assert.ok(anchors.includes("instant"));
  assert.ok(!anchors.includes('visible_name = instant(payment["paid_at"])'),
    "原 diff 仍可阅读，但 Provider grammar 枚举不嵌入整行带引号代码");
  for(const hidden of ["hidden_header","context","tail_only","invented.path"]) assert.ok(!anchors.includes(hidden));
  state.read_receipts.push({status:"COMPLETED",material_ref:"diff:changed",content:"+ tail_only",receipt_ref:"read:tail"});
  assert.ok(visibleDiffAnchors(bundle,state,"diff:changed").includes("tail_only"));
});

test("能力选择绑定准确合同、假设与变化，结果不授予执行或语义正确性", () => {
  const f = fixture(), before = digest(f);
  const result = assess(f);
  assert.equal(result.status, "BOUND_CAPABILITY"); assert.deepEqual(result.issues, []);
  assert.equal(result.binding?.contract_digest, digest(phaseContract));
  assert.equal(result.binding?.baseline_sha, f.bundle.baseline_sha); assert.equal(result.binding?.candidate_sha, f.bundle.candidate_sha);
  assert.equal(result.binding?.source_scope, "DECLARED_PHASE_RELATION");
  assert.equal(result.semantic_correctness, "NOT_ESTABLISHED");
  assert.equal(result.execution_ready, false); assert.equal(result.execution_authorized, false); assert.equal(result.dispatch_qualified, false);
  assert.equal(digest(f), before, "准入不改写模型选择、状态或原件");
});

test("真实观察不能跨规则冒领：Job 身份不证明用量，资格枚举不证明重试",()=>{
  const f=fixture(); Object.assign(f.proposal.payload.selection,{requirement_ref:"R3",observation_field:"new_job_created"});
  assert.ok(codes(f).includes("SELECTION_OBSERVATION_REQUIREMENT_MISMATCH"));
  Object.assign(f.proposal.payload.selection,{requirement_ref:"R6",observation_field:"final_eligibility"});
  assert.ok(codes(f).includes("SELECTION_OBSERVATION_REQUIREMENT_MISMATCH"));
  assert.equal(assess(f).binding,undefined);
});

test("当前重试假设绑定 R6 时，已读的 R3 资格观察不能代替它",()=>{
  const f=fixture();
  const request=f.bundle.review_request!;
  f.bundle.review_request={...request,requirements:[...request.requirements,
    {...request.requirements[0]!,id:"R3",material_ref:"rule:R3"}]};
  f.bundle.requirement_refs.push("R3");
  (f.bundle.catalog.requirements as Json[]).push({id:"R3",material_ref:"rule:R3"});
  f.bundle.materials.push({...f.bundle.materials[1]!,material_ref:"rule:R3"});
  f.grounded.push("R3");
  Object.assign(f.proposal,{requirement_refs:["R3"]});
  Object.assign(f.proposal.payload.selection,{requirement_ref:"R3",observation_field:"final_eligibility"});
  assert.equal(assess(f).status,"BOUND_CAPABILITY");
  f.state.review_cycle={directions:[{proposal_id:"direction:retry",focus:"q:retry",evidence_refs:["diff:changed"],
    requirement_refs:["R3","R6"],focus_requirement_ref:"R6",focus_diff_refs:["diff:changed"]}]};
  assert.ok(codes(f).includes("SELECTION_FOCUS_REQUIREMENT_MISMATCH"));
  assert.ok(selectionOptions(f.bundle,f.state,f.grounded).every(option=>!option.requirements.includes("R3")));
});

test("安装侧与任务合同必须唯一且完全相同；未知、漂移和重复能力不能进入选择", () => {
  for (const change of [(f: ReturnType<typeof fixture>) => { f.bundle.planning_contracts = []; },
    (f: ReturnType<typeof fixture>) => { f.bundle.planning_contracts![1]!.dispatch_enabled = true; },
    (f: ReturnType<typeof fixture>) => { f.bundle.planning_contracts!.push({ ...phaseContract, dispatch_enabled: true }); },
    (f: ReturnType<typeof fixture>) => { Object.assign(f.proposal.payload.selection, { capability_ref: "arbitrary.shell" }); }]) {
    const f = fixture(); change(f);
    assert.ok(codes(f).includes("SELECTION_CAPABILITY_NOT_REGISTERED")); assert.equal(assess(f).binding, undefined);
  }
  const f = fixture(); const forged = { ...phaseContract, supported_requirements: ["R999"] };
  assert.deepEqual(selectableCapabilityDiffs(f.bundle, forged), []);
});

test("要求须已确认并完整读取，且处于所选能力登记的支持范围", () => {
  const unread = fixture(); unread.grounded = [];
  assert.ok(codes(unread).includes("SELECTION_APPLICABLE_RULE_READ_REQUIRED"));
  const pending = fixture(); Object.assign(pending.bundle.review_request!.requirements[0]!, { status: "PENDING" });
  assert.ok(codes(pending).includes("SELECTION_REQUIREMENT_NOT_ELIGIBLE"));
  const wrongScope = fixture(); Object.assign(wrongScope.proposal, { requirement_refs: ["R6", "R3"] });
  assert.ok(codes(wrongScope).includes("SELECTION_REQUIREMENT_SCOPE_MISMATCH"));
  const unsupported = fixture(); Object.assign(unsupported.proposal.payload.selection,
    { capability_ref: capabilityContract.capability_ref, observation_field: "decision.eligibility" });
  assert.ok(codes(unsupported).includes("SELECTION_REQUIREMENT_NOT_SUPPORTED"));
});

test("假设不能由规则引用、非OPEN状态或同次改写替代，且须关联所选diff", () => {
  const changes: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["SELECTION_OPEN_HYPOTHESIS_REQUIRED", f => { Object.assign(f.proposal.payload.selection, { hypothesis_ref: "rule:R6" }); }],
    ["SELECTION_HYPOTHESIS_SCOPE_MISMATCH", f => { Object.assign(f.proposal, { hypothesis_refs: ["rule:R6"] }); }],
    ["SELECTION_OPEN_HYPOTHESIS_REQUIRED", f => { Object.assign(f.state.hypotheses[0]!, { status: "SUPPORTED" }); }],
    ["SELECTION_HYPOTHESIS_NOT_CHANGE_GROUNDED", f => { Object.assign(f.state.hypotheses[0]!, { evidence_refs: ["rule:R6"] }); }],
    ["SELECTION_HYPOTHESIS_UPDATE_NOT_ALLOWED", f => { Object.assign(f.proposal, { hypothesis_updates: f.state.hypotheses }); }],
  ];
  for (const [code, change] of changes) { const f = fixture(); change(f); assert.ok(codes(f).includes(code), code); }
});

test("观察、差异和说明必须真实绑定，不能以未读引用、上下文行或虚构字段替代", () => {
  const changes: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["SELECTION_DIFF_NOT_OBSERVED", f => { f.observed.delete("diff:changed"); }],
    ["SELECTION_DIFF_NOT_OBSERVED", f => { f.bundle.materials[0]!.path = "wrong.py"; }],
    ["SELECTION_CHANGED_FIELD_NOT_IN_DIFF", f => { Object.assign(f.proposal.payload.selection, { changed_fields: ["some_other_symbol"] }); }],
    ["SELECTION_OBSERVATION_NOT_SUPPORTED", f => { Object.assign(f.proposal.payload.selection, { observation_field: "refund_approved" }); }],
    ["SELECTION_RELATION_EXPLANATION_REQUIRED", f => { Object.assign(f.proposal.payload.selection, { discrimination_reason: "相关" }); }],
  ];
  for (const [code, change] of changes) { const f = fixture(); change(f); assert.ok(codes(f).includes(code), code); }
});

test("纯函数的准确入口边界拒绝调用方变化，阶段可选也不证明通用因果可达", () => {
  const pure = fixture(true);
  assert.equal(assess(pure).status, "BOUND_CAPABILITY");
  assert.deepEqual(selectableCapabilityDiffs(pure.bundle, capabilityContract), ["diff:changed"]);
  const callerPath = "services/genai-support-sut/src/genai_support/integrations/persistence.py";
  pure.bundle.changes[0]!.path = callerPath; pure.bundle.materials[0]!.path = callerPath;
  assert.ok(codes(pure).includes("SELECTION_CHANGE_OUTSIDE_CAPABILITY_SOURCE"));
  assert.deepEqual(selectableCapabilityDiffs(pure.bundle, capabilityContract), []);
  assert.deepEqual(selectableCapabilityDiffs(pure.bundle, phaseContract), ["diff:changed"]);
  // 阶段适用性尚未建通用静态调用图：helper 只承诺真实差异身份，不伪装成语义裁决。
  const phase = fixture(); phase.bundle.changes[0]!.path = "unrelated-module.py"; phase.bundle.materials[0]!.path = "unrelated-module.py";
  assert.equal(assess(phase).semantic_correctness, "NOT_ESTABLISHED");
  assert.equal(assess(phase).execution_ready, false);
});

test("能力导航保留真实边界和输出，不暴露fixture答案或让任务文本扩展工具", () => {
  const f = fixture(); const catalog = capabilitySelectionCatalog(f.bundle);
  assert.equal(catalog.length, 2);
  assert.deepEqual(catalog.map(c => c.capability_ref), [capabilityContract.capability_ref, phaseContract.capability_ref]);
  assert.ok((catalog[1]!.observations as Json[]).some(o => o.field === "new_job_created"));
  assert.ok(String(catalog[0]!.observation_scope).includes("cannot observe upstream caller"));
  for (const row of catalog) { assert.equal(row.fixture, undefined); assert.equal(row.expected_value, undefined); assert.equal(row.execution_authorized, false); }
  f.bundle.planning_contracts!.push({ id: "candidate-tool", capability_ref: "arbitrary.shell" });
  assert.equal(capabilitySelectionCatalog(f.bundle).length, 2);
});

test("源码职责导航只给确切模块的规则引用，不读规则、不输出源码正文",()=>{
  const f=fixture(), change=f.bundle.changes[0]!;
  const ref="structure:registered-persistence",path="services/genai-support-sut/src/genai_support/integrations/persistence.py";
  Object.assign(change,{path,source_structure_material_ref:ref});
  f.bundle.materials[0]!.path=path;
  const content=[
    {schema_version:1}, {side:"baseline"}, {scope:"IntegrationStore.operation",changed_lines:[131]},
    {side:"candidate"}, {scope:"IntegrationStore.operation",changed_lines:[132]},
    {kind:"EXPR",expression:"unread_body_marker"},
  ].map(row=>JSON.stringify(row)).join("\n");
  const structure={kind:"STATIC_SOURCE_STRUCTURE" as const,material_ref:ref,path,git_commit:f.bundle.candidate_sha,
    sha256:sha(content),title:"结构",content};
  f.bundle.materials.push(structure);
  const rows=capabilityRuleNavigation(f.bundle,["R3","R6"]);
  assert.equal(rows.length,1);
  assert.equal(rows[0]?.requirement_ref,"R6");
  assert.equal(rows[0]?.authority,"REGISTERED_RESPONSIBILITY_HINT_REQUIRES_RULE_READ");
  assert.doesNotMatch(JSON.stringify(rows),/unread_body_marker/);
  assert.deepEqual(capabilityRuleNavigation(f.bundle,["R3"]),[],"导航不能复活未确认的要求");
  structure.path="different/persistence.py";
  assert.deepEqual(capabilityRuleNavigation(f.bundle,["R3","R6"]),[]);
});
