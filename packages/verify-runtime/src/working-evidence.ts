import {compactStructureReceipt} from "./structure-context.js";
import {primaryAdmissionEffect,uniqueAdmissionContrast} from "./business-packs/saas-support-admission-effect.js";
import {bindMlLeaseSettlementFinding} from "./business-packs/ml-lease-settlement-evidence.js";
import {saasWordingReviewProfile} from "./phase-result-source.js";
import {sourceInvestigation} from "./source-investigation.js";
import {digest,sha,type Json,type Material,type ReleaseBundle,type RunState} from "./types.js";
import type {ReadWindow} from "./read-windows.js";

/** 这是当轮回执正文的软预算，不是 tokenizer，也不保证整个模型请求装得进上下文。 */
export const workingEvidenceBytes = 14_000;
export interface RecallWindow extends ReadWindow {
  material_ref:string; window_ref:string; receipt_ref:string;
}
const pageableKinds=new Set(["BASELINE_SOURCE","CANDIDATE_SOURCE","STATIC_SOURCE_STRUCTURE","UNTRUSTED_DIFF"]);
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));

/**
 * contextView → 模型专用回执投影。原正文只作可逐字还原的结构表编码；
 * 重复来源授权记录仅给摘要。历史授权不代替 Runtime 使用前的实时再授权。
 * 本函数与分页均不修改 Store、原件或业务证据资格。
 */
export function planningReceiptContext(receipt:Json,material:Material|undefined):Json {
  const {source_authorization,...rest}=receipt;
  const projected=Array.isArray(source_authorization) ? {...rest,source_authorization_summary:{
    receipt_digest:digest(source_authorization),source_refs:(source_authorization as Json[]).map(row=>row.source_ref),
    original_receipt_ref:receipt.receipt_ref,qualification:"HISTORICAL_CHECK_ONLY_REAUTHORIZE_BEFORE_USE",
  }} : receipt;
  return compactStructureReceipt(projected,material);
}

/**
 * 只为当前 Run 中已完成且原文完整匹配冻结材料的回执开放回看。
 * UNKNOWN、旧 epoch、错原件/片段摘要、错行号、重复身份都不能变成可回放证据。
 * Runtime 缓存命中时也用它核验焦点；真正权限仍由 sourceAccess 再检查。
 */
export function verifiedReadReceipt(bundle:ReleaseBundle,state:RunState,receipt:Json):Material|undefined {
  const material=bundle.materials.find(m=>m.material_ref===receipt.material_ref);
  // 实验结果 JSON 并非 Git 文件。phase-result-task 的 git_commit 只是材料接口
  // 兼容字段，实际 READ 保存的是父 Run/permit/配对版本等 provenance。
  // 只对已登记的此类材料采用完整来源绑定，不能因缺 Git 字段拒绝真实 MCP 回执，
  // 也不能让普通内存读取通过填一个 candidate_sha 冒充实际结果。
  const sourceTransport=material?.kind==="CURRENT_PHASE_RESULT" ? "MCP_PHASE_RESULT" :
    material?.kind==="CURRENT_REPAIR_RECHECK" ? "MCP_REPAIR_RECHECK" : undefined;
  const sourceMatches=sourceTransport ?
    receipt.transport===sourceTransport&&material?.provenance!==undefined&&
      digest(receipt.provenance??null)===digest(material.provenance) : receipt.git_commit===material?.git_commit;
  if(!material || receipt.status!=="COMPLETED" || typeof receipt.receipt_ref!=="string" ||
    state.read_receipts.filter(r=>r.receipt_ref===receipt.receipt_ref).length!==1 ||
    receipt.candidate_epoch!==state.candidate_epoch || receipt.source_sha256!==material.sha256 ||
    !sourceMatches || sha(material.content)!==material.sha256 ||
    typeof receipt.content!=="string" || sha(receipt.content)!==receipt.fragment_sha256 ||
    !Number.isSafeInteger(receipt.start_line)||!Number.isSafeInteger(receipt.end_line))return;
  const start=Number(receipt.start_line),end=Number(receipt.end_line),lines=material.content.split("\n");
  if(start<1 || end<start || end>lines.length || end-start>=200 ||
    Buffer.byteLength(receipt.content)>16_384 || lines.slice(start-1,end).join("\n")!==receipt.content)return;
  return material;
}

function recallWindow(bundle:ReleaseBundle,state:RunState,receipt:Json,material:Material):RecallWindow {
  const start=Number(receipt.start_line),end=Number(receipt.end_line);
  const side=material.kind==="BASELINE_SOURCE" ? "B" : material.kind==="CANDIDATE_SOURCE" ? "C"
    : material.kind==="STATIC_SOURCE_STRUCTURE" ? "STRUCTURE" : material.kind==="CURRENT_PHASE_RESULT" ? "OBSERVATION" : "DIFF";
  return {purpose:"RECALL_RECEIPT",material_ref:material.material_ref,start_line:start,end_line:end,
    receipt_ref:String(receipt.receipt_ref),window_ref:`RECALL:${side}@${start}-${end}#${digest({
      encoding:"REVIEW_RECEIPT_RECALL_V1",run_id:state.run_id,candidate_epoch:state.candidate_epoch,
      baseline:bundle.baseline_sha,candidate:bundle.candidate_sha,material_ref:material.material_ref,
      receipt_ref:receipt.receipt_ref,git_commit:material.git_commit,source_sha256:material.sha256,
      fragment_sha256:receipt.fragment_sha256,start_line:start,end_line:end,
    }).slice(0,32)}`};
}

const record=(value:unknown):value is Json=>!!value&&typeof value==="object"&&!Array.isArray(value);
const stableName=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9_.:-]{1,150}$/.test(value);
const boolPair=(value:unknown):value is {main:boolean;control:boolean}=>record(value)&&
  Object.keys(value).length===2&&typeof value.main==="boolean"&&typeof value.control==="boolean";

/**
 * 对本次已逐页核验的四份结果原件抽取模型需要的比较事实。只支持完整、绑定的布尔
 * 对照；不完整或未知形状沿用原件投影。此摘要不能新增覆盖、归因或 Finding。
 */
function observedPhaseSummary(bundle:ReleaseBundle,state:RunState):Json|undefined {
  const source=bundle.phase_result_source;
  if(!source||source.review_run_id!==state.run_id||state.candidate_epoch!==1)return;
  const materials=source.materials.map(entry=>bundle.materials.find(m=>m.material_ref===entry.material_ref&&m.sha256===entry.sha256));
  const originals=materials.map(material=>{
    if(!material)return;
    const rows=state.read_receipts.filter(row=>row.material_ref===material.material_ref&&
      row.read_origin==="PHASE_RESULT_INTAKE"&&verifiedReadReceipt(bundle,state,row))
      .sort((left,right)=>Number(left.start_line)-Number(right.start_line));
    let through=0;
    for(const row of rows){
      if(Number(row.start_line)>through+1)return;
      through=Math.max(through,Number(row.end_line));
    }
    if(through===material.content.split("\n").length)return {material,receipts:rows.map(row=>row.receipt_ref)};
  });
  if(originals.some(row=>!row))return;
  const ready=originals as NonNullable<(typeof originals)[number]>[];
  try {
    const [envelope,plan,baselineQa,candidateQa]=ready.map(row=>JSON.parse(row.material.content) as unknown);
    if(!record(envelope)||!record(plan)||
      !record(envelope.comparison)||!record(envelope.sides))return;
    const comparison=envelope.comparison,sides=envelope.sides;
    if(!stableName(plan.requirement_ref)||!stableName(plan.obligation_ref)||!stableName(plan.observation_field)||
      !stableName(plan.main_case)||!stableName(plan.control_case)||!["true","false"].includes(String(plan.expected_value)))return;
    const originals=ready.map(row=>({material_ref:row.material.material_ref,receipt_refs:row.receipts}));
    const scope={expected_in_retained_plan:String(plan.expected_value),requirement_ref:plan.requirement_ref,
      obligation_ref:plan.obligation_ref,observation_field:plan.observation_field,main_case:plan.main_case,control_case:plan.control_case,
      baseline_sha:bundle.baseline_sha,candidate_sha:bundle.candidate_sha,originals,
      full_coverage:false,attribution:"REQUIRES_SEPARATE_DIAGNOSIS"};
    if(source.review_profile===saasWordingReviewProfile&&record(envelope.wording_review)&&record(baselineQa)&&record(candidateQa)) {
      // READ 账本已校验 MCP 字节。模型取得逐阶段的关系与 QA 待审项，省略重复的文本指纹。
      // 这条路径不使用 R6 的布尔判定解释文案语义。
      const observations=[];
      for(const [side,qa] of [["baseline",baselineQa],["candidate",candidateQa]] as const) {
        const wording=qa.wording_review,original=sides[side];
        if(!record(wording)||!Array.isArray(wording.cases)||!record(original)||!record(original.qa_receipt)||
          wording.candidate_sha!==(side==="baseline"?bundle.baseline_sha:bundle.candidate_sha)||
          wording.independent_qa!==qa.original_ref||qa.original_ref!=="qa:"+String(original.qa_receipt.attempt_id)||
          qa.output_sha256!==original.qa_receipt.output_sha256)return;
        const cases=[];
        for(const trial of wording.cases) {
          if(!record(trial)||!record(trial.stages))return;
          const stages:Json={};
          for(const stage of ["initial","after_seal"]) {
            const reading=trial.stages[stage];
            if(!record(reading)||reading.semantic_verdict!=="NOT_EVALUATED")return;
            stages[stage]={decision:reading.decision,provider_text_equals_stored:reading.provider_text_equals_stored,
              stored_text_in_private_note:reading.stored_text_in_private_note,qa_review_items:reading.qa_review_items,gaps:reading.gaps};
          }
          cases.push({case:trial.case,reevaluation_reused_initial_job:trial.reevaluation_reused_initial_job,
            reevaluation_reused_initial_snapshot:trial.reevaluation_reused_initial_snapshot,stages});
        }
        observations.push({side,independent_qa:qa.original_ref,cases});
      }
      return {status:"CURRENT_WORDING_ORIGINAL_LINKS",baseline_sha:bundle.baseline_sha,candidate_sha:bundle.candidate_sha,
        wording_evidence_digest:envelope.wording_review.wording_evidence_digest,originals,observations,
        semantic_verdict:"NOT_EVALUATED",full_coverage:false};
    }
    if(comparison.status==="INCOMPLETE_PAIR"&&bundle.product_binding?.product_id==="ml-inference"&&
      record(envelope.settlement_review)&&record(baselineQa)&&record(candidateQa)) {
      const qa=[baselineQa,candidateQa];
      const contract=bundle.planning_contracts?.find(entry=>entry.id===plan.contract_ref&&digest(entry)===plan.contract_digest);
      const witness=bindMlLeaseSettlementFinding(source,plan,envelope.settlement_review,comparison,qa,contract?.fixture);
      if(!witness||!qa.every((row,index)=>{
        const side=index===0?"baseline":"candidate",original=sides[side];
        return record(original)&&original.candidate_sha===(index===0?bundle.baseline_sha:bundle.candidate_sha)&&
          record(original.qa_receipt)&&row.original_ref==="qa:"+String(original.qa_receipt.attempt_id)&&
          row.output_sha256===original.qa_receipt.output_sha256;
      }))return;
      const observed=qa.map((row,index)=>{
        const facts=(row.observation as Json).facts as Json;
        return {side:index===0?"baseline":"candidate",original_qa_ref:row.original_ref,scoped_result:"INCOMPLETE",
          observed_job_status:facts.original_job_status,original_entry_pending:facts.original_entry_pending,
          observed_seconds_after_loss:facts.observed_seconds_after_loss,healthy_control_completed:facts.fresh_done};
      });
      // 只为这条已绑定的见证省略重复正文。原 QA 未定、观察时限和原条目状态一起展示。
      return {status:"CURRENT_PAIRED_SETTLEMENT_WITNESS",...scope,original_pair_status:comparison.status,
        original_qa_verdict:comparison.independent_verdict,deadline_seconds:witness.deadline_seconds,
        witness_digest:witness.witness_digest,observations:observed};
    }
    if(comparison.status!=="OBSERVED_PAIR"||!record(comparison.actual)||
      !boolPair(comparison.actual.baseline)||!boolPair(comparison.actual.candidate))return;
    const originalFailures=[];
    for(const [side,sha,qa] of [["baseline",bundle.baseline_sha,baselineQa],["candidate",bundle.candidate_sha,candidateQa]] as const){
      const result=sides[side];
      if(!record(result)||result.candidate_sha!==sha||!record(result.qa_receipt)||!record(result.plan_observations)||
        result.plan_observations.status!=="OBSERVED"||result.plan_observations.observation_field!==plan.observation_field||
        digest(result.plan_observations.actual??null)!==digest(comparison.actual[side])||!record(qa)||
        qa.original_ref!=="qa:"+String(result.qa_receipt.attempt_id)||qa.output_sha256!==result.qa_receipt.output_sha256||
        !Array.isArray(qa.failed_checks)||qa.failed_checks.length>32||!Array.isArray(qa.findings)||
        !Array.isArray(qa.incomplete_cases)||qa.incomplete_cases.length>0)return;
      const checks=qa.failed_checks as unknown[];
      if(checks.some(check=>!record(check)||check.status!=="FAIL"||![check.label,check.stage,check.name].every(stableName)))return;
      originalFailures.push({side,checks:(checks as Json[]).map(({label,stage,name})=>({label,stage,name})),
        semantic_review_count:qa.findings.length});
    }
    return {status:"CURRENT_PAIRED_OBSERVATIONS",...scope,
      actual:{baseline:comparison.actual.baseline,candidate:comparison.actual.candidate},original_qa:originalFailures};
  } catch {return;}
}

/**
 * 主图工作记忆保留规则和无法安全回放的记录。正文优先展示最近明确阅读/回看材料。
 * 已完整验收的配对传入可用确定性字段投影，并保留原件与精确回看入口。其余可分页
 * 源码按新到旧填充软预算。省略正文不改变观测，不生成模型摘要或新事实。
 * 焦点只影响模型视图/context_ref，不属于 reviewPlanBasis；回看不使计划失效。
 */
export function reviewWorkingEvidence(bundle:ReleaseBundle,state:RunState):{
  receipts:Json[]; recall_windows:RecallWindow[]; memory:Json|null; phase_summary?:Json;
} {
  const phase=observedPhaseSummary(bundle,state);
  const compactOriginals=new Set((phase?.originals as Json[]|undefined)?.map(row=>row.material_ref)??[]);
  const entries=state.read_receipts.map(receipt=>{
    const material=bundle.materials.find(m=>m.material_ref===receipt.material_ref);
    const valid=verifiedReadReceipt(bundle,state,receipt);
    return {receipt,material,valid,view:planningReceiptContext(receipt,material),
      pageable:Boolean(valid&&(pageableKinds.has(valid.kind)||compactOriginals.has(valid.material_ref)))};
  });
  if(bundle.schema_version!==2 || state.review_planning_mode!=="CAPABILITY_FIRST")
    return {receipts:entries.map(e=>e.view),recall_windows:[],memory:null};
  const diff = bundle.changes.length === 1 ? bundle.changes[0]!.diff_material_ref : undefined;
  const investigated = typeof diff === "string" ? sourceInvestigation(bundle,state,diff) : undefined;
  const relevance = investigated?.invocation_relevance as Json | undefined;
  const contrast = uniqueAdmissionContrast(primaryAdmissionEffect(bundle,
    relevance?.admission_effect as Json | undefined,state.planning_confirmation));
  const explicitlyRecalled = state.latest_feedback?.status === "CACHE_REUSED"
    ? (state.latest_feedback.result as Json | undefined)?.receipt_ref : undefined;
  // 只有已读结构同时支持唯一主组和等价对照时，才用已投影的分支证明替代重复结构正文。
  // 当前 diff、适用规则、分支证明和原回执引用继续给模型。明确回看时仍返回逐字原件。
  const alreadyProjected = (entry: typeof entries[number]): boolean => Boolean(entry.pageable&&
    entry.receipt.receipt_ref!==explicitlyRecalled&&(compactOriginals.has(entry.material?.material_ref)||
      contrast&&entry.material?.material_ref===investigated?.material_ref));
  const focus=entries.find(e=>e.pageable&&e.receipt.receipt_ref===state.working_evidence_focus)
    ?? [...entries].reverse().find(e=>e.pageable);
  const retained=new Set(entries.filter(e=>!e.pageable||e===focus&&!alreadyProjected(e)));
  let used=[...retained].reduce((sum,e)=>sum+bytes(e.view),0);
  for(const entry of [...entries].reverse())if(!retained.has(entry)&&!alreadyProjected(entry)&&used+bytes(entry.view)<=workingEvidenceBytes) {
    retained.add(entry);used+=bytes(entry.view);
  }
  const windows:RecallWindow[]=[];
  const receipts=entries.map(entry=>{
    if(retained.has(entry))return entry.view;
    const window=recallWindow(bundle,state,entry.receipt,entry.valid!);windows.push(window);
    // 去掉的仅是本轮正文及其编码声明；摘要仍指向原始字节，不能冒称原文已展示。
    const {content:_content,content_view:_view,content_preservation:_preservation,...identity}=entry.view;
    // 已验证的原件在 task/paired summary 中已经有全局身份。每份回执保留看哪几行及
    // 如何逐字召回；重复的来源凭证按原回执追溯。未汇总或显式召回的正文仍沿用原视图。
    const {provenance,source_authorization_summary,...location}=identity;
    const receiptIdentity=compactOriginals.has(entry.material?.material_ref) ? {...location,
      provenance_digest:digest(provenance??null),provenance_ref:String(entry.receipt.receipt_ref)+".provenance"} : identity;
    return {...receiptIdentity,body_status:"OMITTED_RECALL_AVAILABLE",recall_window_ref:window.window_ref,
      original_content_ref:String(entry.receipt.receipt_ref)+".content"};
  });
  return {receipts,recall_windows:windows,...(phase?{phase_summary:phase}:{}),memory:{version:1,policy:"PIN_RULES_AND_OBSERVATIONS_RECENCY_WITH_EXACT_RECALL",
    limit_kind:"SOFT_RECEIPT_VIEW_BYTES_NOT_TOKEN_CONTEXT_LIMIT",soft_bytes_limit:workingEvidenceBytes,
    retained_body_receipt_bytes:used,projected_receipt_bytes:bytes(receipts),
    status:used>workingEvidenceBytes ? "PINNED_BODIES_EXCEED_SOFT_LIMIT" : "WITHIN_SOFT_LIMIT",
    active_receipt_ref:focus&&retained.has(focus)?focus.receipt.receipt_ref:null,omitted_receipt_refs:windows.map(w=>w.receipt_ref),
    ...(contrast ? {projected_structure_material_ref:investigated?.material_ref} : {}),
    qualification:"Omitted originals remain in the ledger. Recall exact bytes before relying on their details; metadata is not a content summary. Recall consumes a model decision, rechecks current access and adds no new evidence or READ reservation."}};
}
