import {projectReevaluationAdmission} from "./business-packs/saas-reevaluation-admission-evidence.js";
import {sha,type Json} from "./types.js";
import {actionNameAliases,modelActionEncoding,capabilityGapModelName,capabilityGapLedgerName,runtimeActionName} from "./model-action-names.js";
import {saasR6DiagnosticContextVersion} from "./repair-recheck-source.js";

interface PromptScope {
  actions:ReadonlySet<string>; mode:string|null; selected:boolean; tables:boolean; recall:boolean; invocation:boolean;
}
interface Section {id:string;prefix:string;include:(scope:PromptScope)=>boolean}
const always=()=>true;
const action=(...names:string[])=>(scope:PromptScope)=>names.some(name=>scope.actions.has(name));
const knownActions=new Set(["UPDATE_DIRECTION","READ","SELECT_CAPABILITY","PLAN_DRAFT","ACCEPT_PLAN","REOPEN_PLANNING","NOVEL_CHECK","CLARIFY","STOP","REPORT_FINDING"]);

/**
 * 完整政策仍在 review-profile.capabilityFirstPrompt；本表只定义何时需要它的某段接口说明。
 * 按明确前缀匹配，而不依赖行号。新增/重复/无法识别的段落会退回完整政策，不能静默丢规则。
 * authority、调查前提、身份绑定、决策产品及预算规则每轮保留；可执行权限仍由 Runtime 判定。
 */
const sections:Section[]=[
  {id:"authority",prefix:"You are EGAP's evidence-driven Test Agent.",include:always},
  {id:"evidence_boundaries",prefix:"Use the actual B/C diff,",include:always},
  {id:"impact",prefix:"Start UPDATE_DIRECTION:",include:action("UPDATE_DIRECTION")},
  // 选择主规则只发生在方向更新。后续轮次从已保存的方向读取，不重复发送填写说明。
  {id:"direction_rule_focus",prefix:"When UPDATE_DIRECTION asks for focus_requirement_ref,",include:action("UPDATE_DIRECTION")},
  {id:"investigation_prerequisites",prefix:"READ the applicable rule fully.",include:always},
  {id:"select_capability",prefix:"After grounding a rule, SELECT_CAPABILITY:",include:action("SELECT_CAPABILITY")},
  {id:"capability_gap",prefix:"NOVEL_CHECK requires gap_spec",include:action("NOVEL_CHECK")},
  {id:"invocation_relevance",prefix:"When source_investigation includes invocation_relevance,",include:s=>s.invocation},
  {id:"structure_encoding",prefix:"Some read_receipts use content_view",include:s=>s.tables},
  {id:"read_window",prefix:"For READ, select exactly one window_ref",include:action("READ")},
  {id:"working_evidence",prefix:"working_evidence separates the full ledger",include:s=>s.recall},
  {id:"wire_binding",prefix:"For SELECT_CAPABILITY omit outer",include:always},
  {id:"literal_anchors",prefix:"For changed_fields copy literal anchors",include:action("SELECT_CAPABILITY")},
  {id:"plan_draft",prefix:"After CAPABILITY_SELECTED, PLAN_DRAFT",include:action("PLAN_DRAFT")},
  {id:"plan_review_and_invalidation",prefix:"A new READ receipt or hypothesis change",include:s=>s.selected||action("ACCEPT_PLAN","REOPEN_PLANNING")(s)},
  {id:"phase_plan_review_scope",prefix:"When phase_plan_review_scope is present,",
    include:s=>s.mode==="DECLARED_PHASE_SEQUENCE"&&s.actions.has("ACCEPT_PLAN")},
  {id:"clarification_scope",prefix:"CLARIFY follows clarification_policy:",include:s=>s.selected||action("CLARIFY")(s)},
  {id:"normative_assertions",prefix:"When normative_assertions is present,",include:action("PLAN_DRAFT","ACCEPT_PLAN")},
  {id:"pure_fixture_inputs",prefix:"For PURE_FIXTURE, use input_encoding=",include:s=>s.mode==="PURE_FIXTURE"&&action("PLAN_DRAFT")(s)},
  {id:"typed_assertions",prefix:"For boolean and enumerated behavior outputs,",include:action("PLAN_DRAFT","ACCEPT_PLAN")},
  {id:"decision_frame",prefix:"Use decision_frame to name",include:always},
  {id:"scoped_finding",prefix:"REPORT_FINDING is available only",include:action("REPORT_FINDING")},
  {id:"budget_and_closure",prefix:"Discovery, shared finite repair",include:always},
];

export interface DecisionPromptProjection {
  text:string;
  receipt:{version:1;status:"ACTION_SCOPED"|"FULL_POLICY_FALLBACK";policy_sha256:string;prompt_sha256:string;
    included_sections:readonly string[];omitted_sections:readonly string[];reason:string|null;action_name_encoding:string|null};
}

export const boundPlanCloseContextVersion = "BOUND_PLAN_CLOSE_V2";
export const investigationContextVersion = "INVESTIGATION_NAVIGATION_V1";
export const capabilityChoiceContextVersion = "CAPABILITY_CHOICE_NAVIGATION_V1";
export const purePlanContextVersion = "PURE_PLAN_SELECTED_MEASUREMENT_V1";
export const phaseResultContextVersion = "BOUND_PHASE_RESULT_CONTEXT_V2";
export const scopedFindingContextVersion = "BOUND_SCOPED_FINDING_CONTEXT_V1";
export const saasAdmissionFindingContextVersion = "BOUND_SAAS_ADMISSION_FINDING_CONTEXT_V1";
export const saasAdmissionClosureContextVersion = "BOUND_SAAS_ADMISSION_CLOSURE_CONTEXT_V1";
export const repairRecheckContextVersion = "BOUND_REPAIR_RECHECK_CONTEXT_V1";
export const wordingReviewContextVersion = "BOUND_WORDING_REVIEW_CONTEXT_V1";
const phaseResultActions=new Set(["UPDATE_DIRECTION","READ","REPORT_FINDING","CLARIFY","STOP"]);
const investigationActions=new Set(["UPDATE_DIRECTION","READ","CLARIFY","STOP"]);
const purePlanningActions = new Set(["PLAN_DRAFT","ACCEPT_PLAN","REOPEN_PLANNING","CLARIFY","STOP"]);

function capabilityNavigation(row:Json):Json {
  const {fixture_inputs,observation_definition,invocation_profiles,...refs}=row;
  return refs;
}

/**
 * Runtime.decide 的选测前调查视图。当前还不能选实验时，只发送接口导航。
 * 原件、可读窗口、规则关联、可用动作和时序仍在当轮。开放选测或缺口登记后恢复完整
 * 输入工况、取数源码和调用假设。账本 context_ref 与动作 Schema 使用原权威投影。
 */
export function projectInvestigationContext(view:Json) {
  const actions=view.allowed_actions,catalog=view.capability_catalog;
  if((view.planning_stage!=="ANALYZE_CHANGE"&&view.planning_stage!=="INVESTIGATE_OR_SELECT")||
    !Array.isArray(actions)||!actions.some(action=>action==="READ"||action==="UPDATE_DIRECTION")||
    actions.some(action=>!investigationActions.has(action))||!Array.isArray(catalog)||!catalog.length||
    view.phase_result_review||view.candidate_recheck||view.current_selection||
    catalog.some(row=>!row||typeof row!=="object"||Array.isArray(row)))return null;
  const navigation=catalog.map(capabilityNavigation);
  const projected={...view,model_context_projection:investigationContextVersion,capability_catalog:navigation};
  const fullBytes=Buffer.byteLength(JSON.stringify(view)),projectedBytes=Buffer.byteLength(JSON.stringify(projected));
  return projectedBytes<fullBytes?{view:projected,receipt:{version:investigationContextVersion,
    full_bytes:fullBytes,projected_bytes:projectedBytes}}:null;
}

/**
 * Runtime 的选测视图以同一 `selectionOptions` 为准。当前可选能力保留完整工况；
 * 其余能力保留身份、阶段、观察及前提。已核实工况缺失时保留精确缺口依据。
 * 材料窗口、证据回执、备选动作和原账本不变，改换调查方向后按新状态重新投影。
 */
export function projectCapabilityChoiceContext(view:Json,selectable:ReadonlySet<string>) {
  const actions=view.allowed_actions,catalog=view.capability_catalog;
  if(view.planning_stage!=="INVESTIGATE_OR_SELECT"||view.phase_result_review||view.candidate_recheck||view.current_selection||
    !Array.isArray(actions)||!Array.isArray(catalog)||!catalog.length||
    catalog.some(row=>!row||typeof row!=="object"||typeof row.capability_ref!=="string"))return null;
  const choosing=actions.includes("SELECT_CAPABILITY")&&selectable.size>0;
  const focus=view.investigation_focus as Json|undefined;
  const gaps=focus?.status==="REGISTERED_CONTRAST_UNAVAILABLE"&&Array.isArray(focus.gaps)?focus.gaps as Json[]:[];
  const gapReview=!choosing&&gaps.length>0&&(actions.includes(capabilityGapModelName)||actions.includes(capabilityGapLedgerName));
  if(!choosing&&!gapReview)return null;
  if(choosing&&[...selectable].some(ref=>!catalog.some(row=>row.capability_ref===ref)))return null;
  // 确定性限制仅来自原上下文的已核对事实。只有精确匹配同一能力和冻结合同才可省去重复工况。
  const limits=gapReview?gaps.flatMap(gap=>
    Array.isArray(gap.registered_interface_limits)?gap.registered_interface_limits as Json[]:[]):[];
  const navigation=catalog.map((row:Json)=>{
    const keep=choosing?selectable.has(String(row.capability_ref)):
      !limits.some(limit=>limit.capability_ref===row.capability_ref&&limit.contract_digest===row.contract_digest);
    return keep?row:capabilityNavigation(row);
  });
  const projected:Json={...view,model_context_projection:capabilityChoiceContextVersion,capability_catalog:navigation};
  const fullBytes=Buffer.byteLength(JSON.stringify(view)),projectedBytes=Buffer.byteLength(JSON.stringify(projected));
  return projectedBytes<fullBytes?{view:projected,receipt:{version:capabilityChoiceContextVersion,
    full_bytes:fullBytes,projected_bytes:projectedBytes}}:null;
}

/**
 * Runtime.decide 仅在已预留的收口调用使用此模型视图。保留完整草案、差异、选中的
 * 能力、独立断言、已读回执和未决项。有限的人员澄清同样使用投影，保留完整澄清范围。
 * READ、重开等动作需要导航，仍使用完整视图。账本另存实际发送的字节和投影回执。
 */
export function projectBoundPlanCloseContext(view: Json) {
  const actions = Array.isArray(view.allowed_actions) ? view.allowed_actions.map(runtimeActionName) : view.allowed_actions;
  const clarify = Array.isArray(actions) && actions.includes("CLARIFY");
  const clarification = view.clarification_policy as Json|undefined;
  if (view.planning_stage !== "REVIEW_BOUND_PLAN" || !Array.isArray(actions) ||
      actions.length !== (clarify ? 3 : 2) || !actions.includes("ACCEPT_PLAN") || !actions.includes("STOP") ||
      (clarify && (clarification?.available!==true || !Array.isArray(clarification.targets) ||
        !Array.isArray(clarification.requirement_refs)))) return null;

  const { capability_catalog, material_index, catalog, reopen_targets, reopening_allowance, ...basis } = view;
  if (!Array.isArray(material_index) || !catalog || typeof catalog !== "object" || Array.isArray(catalog)) return null;
  const { capabilities, scenarios, sources, ...requirementCatalog } = catalog as Json;
  const materialGaps = material_index.filter(material => Array.isArray(material.read_window_gaps) && material.read_window_gaps.length);
  const projected: Json = {
    ...basis,
    model_context_projection: boundPlanCloseContextVersion,
    catalog: requirementCatalog,
    material_index: materialGaps,
  };
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected));
  const fullBytes = Buffer.byteLength(JSON.stringify(view));
  if (projectedBytes >= fullBytes) return null;
  return {
    view: projected,
    receipt: { version: boundPlanCloseContextVersion, full_bytes: fullBytes, projected_bytes: projectedBytes,
      material_gaps_retained: materialGaps.length,clarification_retained:clarify },
  };
}

/**
 * 已选纯函数只留当前输出和必要输入定义。默认夹具、源变化、规则回执、重开及澄清范围保持可见。
 * 需要发现新能力、读取新材料时保留完整视图。原 Schema、context_ref 和账本均沿用完整权威状态。
 */
export function projectPurePlanContext(view: Json) {
  const actions = Array.isArray(view.allowed_actions) ? view.allowed_actions.map(name=>String(runtimeActionName(name))) : view.allowed_actions;
  const contracts = view.planning_contracts, current = view.current_selection as Json | undefined;
  if (!["DRAFT_SELECTED_CAPABILITY", "REVIEW_BOUND_PLAN"].includes(String(view.planning_stage)) ||
      !Array.isArray(actions) || !actions.some(action => action === "PLAN_DRAFT" || action === "ACCEPT_PLAN") ||
      actions.some(action => !purePlanningActions.has(action)) || !Array.isArray(contracts) || contracts.length !== 1 || !current) return null;
  const [contract] = contracts as Json[];
  if (!contract || contract.execution_mode !== "PURE_FIXTURE" || contract.capability_ref !== current.capability_ref ||
      !Array.isArray(contract.inputs) || !Array.isArray(contract.outputs)) return null;
  const measurement = (contract.outputs as Json[]).find(output => output.field === current.observation_field);
  if (!measurement) return null;

  const investigation = Array.isArray(view.source_investigation) ? (view.source_investigation as Json[])
    .find(row => row.diff_ref === current.diff_ref) : undefined;
  const provenImpact = Array.isArray(investigation?.impact_signals) ? (investigation.impact_signals as Json[])
    .find(row => row.capability_ref === current.capability_ref && row.requirement_ref === current.requirement_ref) : undefined;
  const contrast = provenImpact?.plan_input_contrast as Json | undefined;
  const targeted = contrast?.preserve_fixture_defaults === true && Array.isArray(contrast.observation_fields) &&
    contrast.observation_fields.includes(current.observation_field)
    ? (contract.inputs as Json[]).find(input => input.name === contrast.input_name) : undefined;
  const provenance = contract.fixture_provenance as Json | undefined;
  const { fixture_provenance: _provenance, ...selectedContract } = contract;
  const projected: Json = { ...view, model_context_projection: purePlanContextVersion, planning_contracts: [{ ...selectedContract,
    outputs: [measurement], ...(targeted ? { inputs: [targeted] } : {}),
    ...(provenance ? { fixture_provenance: { authority_scope: provenance.authority_scope, source_commit: provenance.source_commit } } : {}) }] };
  const fullBytes = Buffer.byteLength(JSON.stringify(view)), projectedBytes = Buffer.byteLength(JSON.stringify(projected));
  return projectedBytes < fullBytes ? { view: projected, receipt: { version: purePlanContextVersion,
    full_bytes: fullBytes, projected_bytes: projectedBytes } } : null;
}

/**
 * 四份原件均已收妥、当前没有设计实验动作时，模型先核对这一轮的结果。
 * 保留可读窗口、适用规则、回执、差异与请求。省略不可操作的实验能力目录。
 * 之后如果主图开放规划动作，自动回到包含能力资料的完整模型视图。
 */
export function projectPhaseResultContext(view:Json) {
  const actions=view.allowed_actions,observations=view.current_paired_observations as Json|undefined;
  const phase=view.phase_result_review as Json|undefined;
  if(phase?.purpose==="WORDING_ORIGINAL_LINKS"&&Array.isArray(actions)&&!actions.some(action=>action!=="READ"&&action!=="STOP")) {
    const projected:Json={model_context_projection:wordingReviewContextVersion,task:view.task,phase_result_review:phase,
      allowed_actions:actions,investigation_focus:view.investigation_focus,material_index:view.material_index,
      current_paired_observations:observations??null,finding_assessment:view.finding_assessment,
      allowed_evidence_refs:view.allowed_evidence_refs,latest_feedback:view.latest_feedback,
      current_candidate_coverage:view.current_candidate_coverage,final_eligibility:view.final_eligibility};
    const fullBytes=Buffer.byteLength(JSON.stringify(view)),modelBytes=Buffer.byteLength(JSON.stringify(projected));
    if(modelBytes<fullBytes)return {view:projected,receipt:{version:wordingReviewContextVersion,full_bytes:fullBytes,
      projected_bytes:modelBytes,paired_originals_retained:observations?.status==="CURRENT_WORDING_ORIGINAL_LINKS"}};
  }
  const settlement=((view.finding_assessment as Json|undefined)?.basis as Json|undefined)?.independent_settlement_witness;
  if(!Array.isArray(actions)||!actions.length||actions.some(action=>!phaseResultActions.has(action))||
    (observations?.status!=="CURRENT_PAIRED_OBSERVATIONS"&&!settlement)||view.current_selection||!view.phase_result_review||
    !view.finding_assessment||!Array.isArray(view.read_receipts))return null;
  const {capability_catalog,planning_contracts,reopen_targets,reopening_allowance,catalog,...basis}=view;
  if(!catalog||typeof catalog!=="object"||Array.isArray(catalog))return null;
  const {capabilities,scenarios,...requirementCatalog}=catalog as Json;
  const projected:Json={...basis,model_context_projection:phaseResultContextVersion,catalog:requirementCatalog,
    finding_assessment:projectFindingEvidence(view.finding_assessment as Json)};
  const scoped=projectScopedFindingContext(projected);
  const modelView=scoped??projected;
  const fullBytes=Buffer.byteLength(JSON.stringify(view)),modelBytes=Buffer.byteLength(JSON.stringify(modelView));
  if(modelBytes>=fullBytes)return null;
  return {view:modelView,receipt:{version:modelView.model_context_projection,
    full_bytes:fullBytes,projected_bytes:modelBytes,
    paired_originals_retained:true}};
}

/**
 * 独立门禁已核对规则与双侧原件时，把本轮模型任务收窄为审查这个反例或继续读证。
 * basis 与可用窗口完整保留。省略重复的任务目录和配对摘要，数据库及准入继续使用全量上下文。
 */
function projectScopedFindingContext(view:Json):Json|null {
  const {finding_assessment:assessment,task,allowed_actions:actions,read_receipts:reads}=view;
  const finding=assessment as Json|undefined,basis=finding?.basis as Json|undefined;
  if(finding?.status!=="SCOPED_FAILURE_SUPPORTED"||typeof basis?.ref!=="string"||!Array.isArray(basis.evidence_material_refs)||
    !Array.isArray(basis.read_receipt_refs)||!Array.isArray(actions)||!actions.includes("REPORT_FINDING")||
    !task||typeof task!=="object"||Array.isArray(task)||!Array.isArray(reads))return null;
  const {goal,scope,task_mode,baseline_sha,candidate_sha,result_review_goal,product_binding}=task as Json;
  const paired=view.current_paired_observations as Json|undefined;
  const admission=basis.independent_admission_witness as Json|undefined;
  const subject={goal,scope,task_mode,baseline_sha,candidate_sha,result_review_goal,product_id:(product_binding as Json|undefined)?.product_id};
  if(Array.isArray(admission?.observations)&&actions.length===2&&actions.includes("STOP")) {
    const {original_qa,...proof}=basis;
    const originals=Array.isArray(original_qa)?original_qa.map(row=>({side:row.side,qa_receipt:row.qa_receipt,scoped_result:row.scoped_result})):original_qa;
    // 限定补评只需有业务区分力的四组事实。精确原件引用继续绑定裁决，完整正文仍由 Runtime 保管。
    return {model_context_projection:saasAdmissionClosureContextVersion,task:subject,allowed_actions:actions,
      review_question:"Should the current candidate's explicit reevaluation after sealed new facts be recorded as a scoped behavior conflict?",
      observed_precondition:"All four cases sealed their source facts before the reevaluation request.",
      unresolved_scope:["Implementation cause","Behavior when facts are unsealed","Wording quality and other product obligations"],
      finding_assessment:{...finding,basis:{...proof,original_qa:originals}},planning_stage:view.planning_stage,
      latest_feedback:view.latest_feedback,allowed_evidence_refs:basis.evidence_material_refs,model_action_encoding:view.model_action_encoding,
      current_candidate_coverage:view.current_candidate_coverage,final_eligibility:view.final_eligibility};
  }
  // 只给含四组经核验受理事实的模型视图使用新版标识，历史观察保持逐字段兼容。
  const version=Array.isArray(admission?.observations)?saasAdmissionFindingContextVersion:scopedFindingContextVersion;
  const projected:Json={model_context_projection:version,
    task:subject,
    allowed_actions:actions,finding_assessment:finding,phase_result_review:view.phase_result_review,
    ...(paired?.status==="CURRENT_PAIRED_SETTLEMENT_WITNESS"?{current_paired_observations:paired}:{}),
    changes:view.changes,requirement_refs:view.requirement_refs,review_request:view.review_request,known_gaps:view.known_gaps,
    hypotheses:view.hypotheses,review_cycle:view.review_cycle,latest_feedback:view.latest_feedback,epistemic_rules:view.epistemic_rules,
    current_candidate_coverage:view.current_candidate_coverage,final_eligibility:view.final_eligibility,
    clarification_policy:view.clarification_policy,investigation_focus:view.investigation_focus,review_basis:view.review_basis,
    source_investigation:view.source_investigation,
    // 保留逐字回看的窗口和引用；此次少发的是导航字段，不会对原件作生成式摘要。
    read_receipts:reads.map(item=>{
      const row=item as Json;
      if(row?.body_status!=="OMITTED_RECALL_AVAILABLE"||typeof row.recall_window_ref!=="string")return row;
      const {receipt_ref,material_ref,source_sha256,fragment_sha256,start_line,end_line,transport,provenance_ref,
        recall_window_ref,original_content_ref,body_status}=row;
      return {receipt_ref,material_ref,source_sha256,fragment_sha256,start_line,end_line,transport,provenance_ref,
        recall_window_ref,original_content_ref,body_status};
    }),
    material_index:view.material_index,read_navigation:view.read_navigation,working_evidence:view.working_evidence,
    allowed_evidence_refs:view.allowed_evidence_refs,model_action_encoding:view.model_action_encoding,
    planning_stage:view.planning_stage,review_repair:view.review_repair,repair_focus:view.repair_focus};
  return Buffer.byteLength(JSON.stringify(projected))<Buffer.byteLength(JSON.stringify(view))?projected:null;
}

/**
 * C1 原件已读齐时只开放 STOP。发送三版本、差异、完整执行状态或 QA 回执、已知缺口
 * 及上轮反馈。通用规划目录留在原上下文，不挤占本轮解释原件的额度。
 */
export function projectRepairRecheckContext(view:Json) {
  const {allowed_actions:actions,repair_recheck_read_status:status,candidate_recheck:scope,read_receipts:reads}=view;
  if(!Array.isArray(actions)||actions.length!==1||actions[0]!=="STOP"||
    (status as Json|undefined)?.status!=="REPAIR_RECHECK_READ_COMPLETE"||!scope||!Array.isArray(reads))return null;
  const {execution_diagnostic:diagnostic,...readStatus}=status as Json;
  const version=diagnostic?saasR6DiagnosticContextVersion:repairRecheckContextVersion;
  // 原件都留在 Runtime 账本。C1 的在途问题已有结构化指向，精简发送视图只需原件引用。
  const receiptContext=diagnostic?reads.map(({receipt_ref,material_ref,start_line,end_line,status})=>
    ({receipt_ref,material_ref,start_line,end_line,status})):reads;
  const projected={model_context_projection:version,task:view.task,candidate_recheck:scope,
    repair_recheck_read_status:readStatus,allowed_actions:actions,requirement_refs:view.requirement_refs,
    ...(diagnostic?{execution_diagnostic:diagnostic}:{}),
    known_gaps:view.known_gaps,changes:view.changes,read_receipts:receiptContext,allowed_evidence_refs:view.allowed_evidence_refs,
    latest_feedback:view.latest_feedback,current_candidate_coverage:view.current_candidate_coverage,
    final_eligibility:view.final_eligibility};
  const fullBytes=Buffer.byteLength(JSON.stringify(view)),projectedBytes=Buffer.byteLength(JSON.stringify(projected));
  if(projectedBytes>=fullBytes)return null;
  return {view:projected,receipt:{version,full_bytes:fullBytes,projected_bytes:projectedBytes,
    recheck_originals_retained:!diagnostic,...(diagnostic?{diagnostic_status_refs_retained:true}:{})}};
}

/** 给模型保留可提交的精确 basis 及双侧 QA 身份。大体积原完成回执仍按材料/READ 引用回看。 */
function projectFindingEvidence(assessment:Json):Json {
  const basis=assessment.basis as Json|undefined,originals=basis?.original_qa;
  if(assessment.status!=="SCOPED_FAILURE_SUPPORTED"||!basis||!Array.isArray(originals)||originals.length!==2||
    !originals.every(row=>row&&typeof row==="object"&&!Array.isArray(row)&&typeof row.side==="string"&&row.qa_receipt&&
      Array.isArray(row.failed_checks)&&Array.isArray(row.semantic_review_items)))return assessment;
  const admission=basis.independent_admission_witness as Json|undefined;
  // 本机原件中保留五步回执；模型先获得独立见证、对照及原 QA 缺项，可按精确坐标回看。
  const projectedAdmission=admission?projectReevaluationAdmission(admission):undefined;
  return {...assessment,basis:{...basis,...(projectedAdmission?{independent_admission_witness:projectedAdmission}:{}),
    original_qa:originals.map(row=>({
    side:row.side,qa_binding_digest:row.qa_binding_digest,qa_receipt:row.qa_receipt,scoped_result:row.scoped_result,
    failed_checks:row.failed_checks,semantic_review_count:row.semantic_review_items.length,
    ...(Array.isArray(row.incomplete_cases)?{incomplete_cases:row.incomplete_cases}:{}),
  })),qa_projection:"Original QA completion and semantic review bodies remain in the exact evidence_material_refs."}};
}

/**
 * Runtime.decide 先冻结本轮 contextView，再调用本函数选取适用说明，并把实际文本存入 request_text。
 * 只读实际上下文的合法动作、已选合同和已展示的回执形状；不读评分表、不挑业务答案，
 * 不改变 Schema、动作集合、规则、原材料或任何预算。返回 receipt 可进入事件账本解释提示差异。
 */
export function projectDecisionPrompt(policy:string,view:Json):DecisionPromptProjection {
  const encoded=view.model_action_encoding===modelActionEncoding;
  // 仅替换受信政策中的动作标识；不对业务材料、模型理由或历史记录做字符串改写。
  // fallback 也使用同一名称投影，避免完整政策退回后提示一个当前 Schema 不接受的动作。
  const result=(original:string,included:string[],omitted:string[],reason:string|null):DecisionPromptProjection=>{
    const text=encoded?actionNameAliases.reduce((body,alias)=>body.replaceAll(alias.ledger_name,alias.model_name),original):original;
    return {text,receipt:{
    version:1,status:reason ? "FULL_POLICY_FALLBACK" : "ACTION_SCOPED",policy_sha256:sha(policy),prompt_sha256:sha(text),
    included_sections:included,omitted_sections:omitted,reason,action_name_encoding:encoded?modelActionEncoding:null}};
  };
  const full=(reason:string)=>result(policy,["FULL_POLICY"],[],reason);
  const lines=policy.split("\n"),matched=lines.map(line=>sections.filter(s=>line.startsWith(s.prefix)));
  if(matched.some(matches=>matches.length!==1)||new Set(matched.map(m=>m[0]!.id)).size!==sections.length||lines.length!==sections.length)
    return full("POLICY_SECTION_SET_CHANGED");
  if(!Array.isArray(view.allowed_actions)||!view.allowed_actions.length||
    view.allowed_actions.some(a=>typeof a!=="string"||!knownActions.has(String(encoded?runtimeActionName(a):a))))return full("ACTION_SCOPE_UNRECOGNIZED");
  const actions=new Set((view.allowed_actions as string[]).map(a=>String(encoded?runtimeActionName(a):a))),selected=view.current_selection as Json|null|undefined;
  const contracts=Array.isArray(view.planning_contracts) ? view.planning_contracts as Json[] : [];
  const contract=selected ? contracts.find(c=>c.capability_ref===selected.capability_ref) : undefined;
  const mode=typeof contract?.execution_mode==="string" ? contract.execution_mode : null;
  if(selected&&(!contract||!["PURE_FIXTURE","DECLARED_PHASE_SEQUENCE"].includes(mode??"")))return full("SELECTED_CONTRACT_SCOPE_UNRECOGNIZED");
  if(actions.has("PLAN_DRAFT")&&!selected)return full("DRAFT_WITHOUT_SELECTED_CONTRACT");
  const receipts=Array.isArray(view.read_receipts) ? view.read_receipts as Json[] : [];
  const investigations=Array.isArray(view.source_investigation) ? view.source_investigation as Json[] : [];
  const scope:PromptScope={actions,mode,selected:Boolean(selected),
    tables:receipts.some(r=>(r.content_view as Json|undefined)?.encoding==="ORDERED_JSONL_TABLES_V1"),
    recall:receipts.some(r=>r.body_status==="OMITTED_RECALL_AVAILABLE")||(view.latest_feedback as Json|undefined)?.status==="CACHE_REUSED",
    invocation:investigations.some(s=>s.invocation_relevance!==undefined)};
  const included:string[]=[],omitted:string[]=[],parts:string[]=[];
  matched.forEach(([section],i)=>{
    if(section!.include(scope)){included.push(section!.id);parts.push(lines[i]!);}else omitted.push(section!.id);
  });
  return result(parts.join("\n"),included,omitted,null);
}
