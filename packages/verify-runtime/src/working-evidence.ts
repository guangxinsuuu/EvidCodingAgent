import {compactStructureReceipt} from "./structure-context.js";
import {primaryAdmissionEffect,uniqueAdmissionContrast} from "./business-packs/saas-support-admission-effect.js";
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
    : material.kind==="STATIC_SOURCE_STRUCTURE" ? "STRUCTURE" : "DIFF";
  return {purpose:"RECALL_RECEIPT",material_ref:material.material_ref,start_line:start,end_line:end,
    receipt_ref:String(receipt.receipt_ref),window_ref:`RECALL:${side}@${start}-${end}#${digest({
      encoding:"REVIEW_RECEIPT_RECALL_V1",run_id:state.run_id,candidate_epoch:state.candidate_epoch,
      baseline:bundle.baseline_sha,candidate:bundle.candidate_sha,material_ref:material.material_ref,
      receipt_ref:receipt.receipt_ref,git_commit:material.git_commit,source_sha256:material.sha256,
      fragment_sha256:receipt.fragment_sha256,start_line:start,end_line:end,
    }).slice(0,32)}`};
}

/**
 * 主图工作记忆：规则、当前业务观察和无法安全回放的记录始终保留；
 * 其余正文优先保留最近明确阅读/回看的材料，再按新到旧填充软预算。
 * 只有可精确回放的源码/结构正文可移出当轮上下文；留存身份、行号和回看入口，
 * 不生成模型摘要，不把“已观察但本轮未展示”改写成事实否定或新观察。
 * 焦点只影响模型视图/context_ref，不属于 reviewPlanBasis；回看不使计划失效。
 */
export function reviewWorkingEvidence(bundle:ReleaseBundle,state:RunState):{
  receipts:Json[]; recall_windows:RecallWindow[]; memory:Json|null;
} {
  const entries=state.read_receipts.map(receipt=>{
    const material=bundle.materials.find(m=>m.material_ref===receipt.material_ref);
    const valid=verifiedReadReceipt(bundle,state,receipt);
    return {receipt,material,valid,view:planningReceiptContext(receipt,material),
      pageable:Boolean(valid&&pageableKinds.has(valid.kind))};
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
  const alreadyProjected = (entry: typeof entries[number]): boolean => Boolean(contrast && entry.pageable &&
    entry.material?.material_ref === investigated?.material_ref && entry.receipt.receipt_ref !== explicitlyRecalled);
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
    return {...identity,body_status:"OMITTED_RECALL_AVAILABLE",recall_window_ref:window.window_ref,
      original_content_ref:String(entry.receipt.receipt_ref)+".content"};
  });
  return {receipts,recall_windows:windows,memory:{version:1,policy:"PIN_RULES_AND_OBSERVATIONS_RECENCY_WITH_EXACT_RECALL",
    limit_kind:"SOFT_RECEIPT_VIEW_BYTES_NOT_TOKEN_CONTEXT_LIMIT",soft_bytes_limit:workingEvidenceBytes,
    retained_body_receipt_bytes:used,projected_receipt_bytes:bytes(receipts),
    status:used>workingEvidenceBytes ? "PINNED_BODIES_EXCEED_SOFT_LIMIT" : "WITHIN_SOFT_LIMIT",
    active_receipt_ref:focus&&retained.has(focus)?focus.receipt.receipt_ref:null,omitted_receipt_refs:windows.map(w=>w.receipt_ref),
    ...(contrast ? {projected_structure_material_ref:investigated?.material_ref} : {}),
    qualification:"Omitted originals remain in the ledger. Recall exact bytes before relying on their details; metadata is not a content summary. Recall consumes a model decision, rechecks current access and adds no new evidence or READ reservation."}};
}
