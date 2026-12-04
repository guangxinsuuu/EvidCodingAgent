import {assessReviewBasis} from "./review-planning.js";
import {materialReadWindows} from "./read-windows.js";
import {phaseResultReadStatus} from "./phase-result-source.js";
import type {Json,Material,ReleaseBundle,RunState} from "./types.js";

/**
 * 主图 → 调查焦点 → READ 的上下文/原生 Schema/接收门禁共用一份策略。
 * 首次调查先取得至少一项适用规则，防止耗尽预算后才发现没有验收依据。
 * 这是取证前提，不是标准实验：哪条规则、哪个假设、何种观察仍由 Agent 选。
 * 历史 DIRECT_DRAFT 不改变；来源有缺项时保留原澄清和停止出口。
 */
export function investigationReadingFocus(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]):Json {
  if(state.review_planning_mode!=="CAPABILITY_FIRST")return {status:"OPEN_INVESTIGATION",restricted_material_refs:null};
  const basis=assessReviewBasis(bundle,state.planning_confirmation);
  if(basis.eligible_requirement_refs.some(ref=>grounded.includes(ref))) {
    const result=phaseResultReadStatus(bundle,state);
    if(result.status==="PAIRED_RESULTS_READ_REQUIRED")return {...result,restricted_material_refs:result.unread_material_refs,
      next_question:"Read the paired observations, original plan and both QA follow-up materials before choosing another experiment. Keep assertion failures, forecasts and semantic gaps separate."};
    return {status:"RULE_GROUNDED",restricted_material_refs:null,
      next_question:"Which remaining unknown actually prevents selecting a useful experiment? Reading all source files is not required."};
  }
  const refs=[...new Set((bundle.catalog.requirements as Json[]).filter(row=>basis.eligible_requirement_refs.includes(String(row.id)))
    .flatMap(row=>bundle.materials.some(m=>m.material_ref===row.material_ref) ? [String(row.material_ref)] : []))];
  if(!refs.length)return {status:"RULE_SOURCE_GAP",restricted_material_refs:null,
    next_question:"No eligible rule material is available; investigate the authority gap or clarify. Do not invent acceptance criteria."};
  return {status:"RULE_GROUNDING_REQUIRED",restricted_material_refs:refs,
    next_question:"Read one applicable version-bound requirement before spending investigation budget on implementation. It establishes what must remain correct, not which test or prediction to select."};
}

/** 按主图焦点收窄读工具的可选材料；不会更改冻结材料或已读证据。 */
export function investigationReadWindows(bundle:ReleaseBundle,state:RunState,material:Material,grounded:readonly string[]) {
  const refs=investigationReadingFocus(bundle,state,grounded).restricted_material_refs as string[]|null;
  return refs && !refs.includes(material.material_ref) ? [] : materialReadWindows(bundle,state,material);
}
