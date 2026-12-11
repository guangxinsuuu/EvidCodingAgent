import {assessReviewBasis} from "./review-planning.js";
import {materialReadWindows,readWindowGaps,type ReadWindow} from "./read-windows.js";
import {phaseResultReadStatus} from "./phase-result-source.js";
import {repairRecheckReadStatus} from "./repair-recheck-source.js";
import {completeSourceContrastGaps,directSelectionObservation,registeredContracts,selectableCapabilityDiffs,selectionOptions,
  sourceSummaryForPlanning} from "./capability-selection.js";
import {focusedRequirement,sourceInvestigation} from "./source-investigation.js";
import {digest,type Json,type Material,type ReleaseBundle,type RunState} from "./types.js";
import {reviewWorkingEvidence} from "./working-evidence.js";

/**
 * 主图 → 调查焦点 → READ 的上下文/原生 Schema/接收门禁共用一份策略。
 * 首次调查先取得至少一项适用规则，防止耗尽预算后才发现没有验收依据。
 * 这是取证前提，不是标准实验：哪条规则、哪个假设、何种观察仍由 Agent 选。
 * 历史 DIRECT_DRAFT 不改变；来源有缺项时保留原澄清和停止出口。
 */
export function investigationReadingFocus(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]):Json {
  if(state.review_planning_mode!=="CAPABILITY_FIRST")return {status:"OPEN_INVESTIGATION",restricted_material_refs:null};
  if(bundle.repair_recheck_source) {
    const recheck=repairRecheckReadStatus(bundle,state);
    return {...recheck,restricted_material_refs:recheck.unread_material_refs,
      next_question:"Read the exact C1 and baseline originals for the retained obligation."};
  }
  const phaseResult=phaseResultReadStatus(bundle,state);
  if(phaseResult.purpose==="WORDING_ORIGINAL_LINKS")return {...phaseResult,
    restricted_material_refs:phaseResult.unread_material_refs,
    next_question:"Which observed stage first diverged, and which wording question still requires a semantic reviewer?"};
  const basis=assessReviewBasis(bundle,state.planning_confirmation);
  const requirements = (bundle.catalog.requirements ?? []) as Json[];
  const focused=focusedRequirement(bundle,state);
  // 已选择一个问题的主规则时，先取得该规则正文。读到别的规则不能解锁当前差异下的能力选择。
  if(focused&&basis.eligible_requirement_refs.includes(focused)&&!grounded.includes(focused)) {
    const rule=requirements.find(row=>row.id===focused);
    if(rule&&bundle.materials.some(material=>material.material_ref===rule.material_ref))return {
      status:"FOCUSED_RULE_READ_REQUIRED", requirement_ref:focused, restricted_material_refs:[String(rule.material_ref)],
      next_question:"Read the authority for the selected question. Other applicable requirements remain open for later investigation."};
  }
  if(basis.eligible_requirement_refs.some(ref=>grounded.includes(ref))) {
    const result=phaseResult;
    if(result.status==="PAIRED_RESULTS_READ_REQUIRED")return {...result,restricted_material_refs:result.unread_material_refs,
      next_question:"Read the paired observations, original plan and both QA follow-up materials before choosing another experiment. Keep assertion failures, forecasts and semantic gaps separate."};
    // 结果复核已完成必需取证。规划阶段的结构前提仍由能力选择校验，不能遮住此处的原件回看。
    if(result.status==="PAIRED_RESULTS_READ_COMPLETE")return {status:"PAIRED_RESULTS_REVIEW",restricted_material_refs:null,
      next_question:"Could a specific unresolved fact change the scope of the observed result? Inspect its exact original or record that gap. An unresolved cause can coexist with a scoped finding."};
    const groundedEligible=basis.eligible_requirement_refs.filter(ref=>grounded.includes(ref));
    const diffs=[...new Set((bundle.planning_contracts ?? []).filter(contract=>
      (contract.supported_requirements as string[]).some(ref=>groundedEligible.includes(ref)))
      .flatMap(contract=>selectableCapabilityDiffs(bundle,contract)))];
    const sources=diffs.map(ref=>sourceInvestigation(bundle,state,ref));
    // 与 SELECT_CAPABILITY 的真实前提一致：至少一条可选变化有完整结构依据。
    // 只在所有可选变化都缺此前提时收窄 READ；读哪条仍由模型决定，不强制读完所有文件。
    // 无可用合同或历史包无结构视图时不凭空增加门槛，保留调查/澄清/能力缺项出口。
    if(sources.length && sources.every(source=>source.status==="READ_REQUIRED"))return {
      status:"SOURCE_STRUCTURE_INVESTIGATION_REQUIRED",
      restricted_material_refs:[...new Set(sources.map(source=>String(source.material_ref)))],
      next_question:"Read the remaining changed-function structure for an eligible diff before revising direction or selecting a capability. Choose a diff relevant to your unresolved hypothesis."};
    if (!selectionOptions(bundle, state, grounded).length) {
      // 读过相邻规则不能代替直接观察所需的规则。只定位同一 OPEN 假设关联的变化
      // 且已有充分的结构证据，避免优先阅读一个和当前调查无关的规则或应用通用猜测。
      const priorities = registeredContracts(bundle).flatMap(contract => selectableCapabilityDiffs(bundle, contract).flatMap(diffRef => {
        if (!state.hypotheses.some(h => h.status === "OPEN" && h.evidence_refs.includes(diffRef))) return [];
        const direct = directSelectionObservation(bundle, state, contract, diffRef);
        if (!direct) return [];
        const rule = (bundle.catalog.requirements as Json[]).find(row => row.id === direct.requirement_ref);
        if (!rule || !bundle.materials.some(material => material.material_ref === rule.material_ref)) return [];
        return [{ ...direct, diff_ref: diffRef, capability_ref: contract.capability_ref, material_ref: String(rule.material_ref) }];
      }));
      const required=priorities.filter(row=>!grounded.includes(row.requirement_ref));
      if (required.length) return { status:"DIRECT_OBSERVATION_RULE_READ_REQUIRED", required,
        restricted_material_refs:[...new Set(required.map(row => row.material_ref))],
        next_question:"Read the version-bound rule for this observed source relationship before selecting the experiment. The registered observation can obtain a result; its current outcome is still unknown." };
      const redirect = priorities.filter(row => focused && row.requirement_ref !== focused);
      if (redirect.length) return {
        status: "DIRECT_OBSERVATION_DIRECTION_REQUIRED", required: redirect, restricted_material_refs: [],
        direction_requirement_refs: [...new Set(redirect.map(row => row.requirement_ref))],
        next_question: "Use a direction_requirement_refs value to investigate the directly observed source change first. Other requirements remain open. No current behavior has been observed.",
      };
      const gaps=completeSourceContrastGaps(bundle,state,grounded);
      if(gaps.length){
        // 已读代码和安装工况足以确认这项测试能力缺失。保留其他规则入口，避免花预算重复读同一代码。
        const otherRules=(bundle.catalog.requirements as Json[]).filter(row=>basis.eligible_requirement_refs.includes(String(row.id))&&
          !grounded.includes(String(row.id))&&bundle.materials.some(material=>material.material_ref===row.material_ref));
        return {status:"REGISTERED_CONTRAST_UNAVAILABLE",gaps,
          restricted_material_refs:[...new Set(otherRules.map(row=>String(row.material_ref)))],
          next_question:"These installed interfaces cannot express the required contrast for the grounded rule. Record a precise capability gap, or read a remaining rule for a separate obligation."};
      }
    }
    return {status:"RULE_GROUNDED",restricted_material_refs:null,
      next_question:"Which remaining unknown actually prevents selecting a useful experiment? Reading all source files is not required."};
  }
  const refs=[...new Set(requirements.filter(row=>basis.eligible_requirement_refs.includes(String(row.id)))
    .flatMap(row=>bundle.materials.some(m=>m.material_ref===row.material_ref) ? [String(row.material_ref)] : []))];
  if(!refs.length)return {status:"RULE_SOURCE_GAP",restricted_material_refs:null,
    next_question:"No eligible rule material is available; investigate the authority gap or clarify. Do not invent acceptance criteria."};
  // 只在最近的方向同时引用当前 diff 且仍有对应开放假设时提示优先规则。优先级不改变可读集合。
  const direction=state.review_cycle?.directions.at(-1);
  const linked=direction?.evidence_refs.some(ref=>bundle.changes.some(change=>change.diff_material_ref===ref)&&
    state.hypotheses.some(h=>h.status==="OPEN"&&h.evidence_refs.includes(ref)));
  const ruleScope=direction?.requirement_refs??[];
  const preferred=linked?requirements.filter(row=>refs.includes(String(row.material_ref))&&
    ruleScope.includes(String(row.id))).map(row=>String(row.material_ref)):[];
  return {status:"RULE_GROUNDING_REQUIRED",restricted_material_refs:refs,
    ...(preferred.length?{preferred_material_refs:[...new Set(preferred)],
      next_question:"Read a rule in preferred_material_refs when it answers the current question. That order comes from your last recorded direction; another eligible rule remains available."}:{
      next_question:"Read one applicable version-bound requirement before spending investigation budget on implementation. Use the rule to determine what must remain correct."})};
}

/** 按主图焦点收窄读工具的可选材料；不会更改冻结材料或已读证据。 */
function investigationReadWindows(bundle:ReleaseBundle,state:RunState,material:Material,restricted:string[]|null) {
  return restricted&&!restricted.includes(material.material_ref) ? [] : materialReadWindows(bundle,state,material);
}

/**
 * material_index 已提供完整路径；窗口只重复版本侧、函数和行范围，降低工具枚举的上下文开销。
 * 标签仅帮助导航，截短或同名不会改变身份：V2 指纹仍包含完整材料、候选、Run 和窗口。
 * expandReviewModelBody 精确查当前目录，绝不从标签反解路径或授予读取权限。
 */
function windowLabel(material:Material,window:ReadWindow):string {
  const side=material.kind==="BASELINE_SOURCE" ? "B" : material.kind==="CANDIDATE_SOURCE" ? "C"
    : material.kind==="STATIC_SOURCE_STRUCTURE" ? "STRUCTURE" : material.kind==="REGISTERED_RULE_EXCERPT" ? "RULE"
    : material.kind==="UNTRUSTED_DIFF" ? "DIFF" : "MATERIAL";
  const scope=Array.from(window.scope ?? "lines").slice(0,80).join("");
  return `${side}:${scope}@${window.start_line}-${window.end_line}`;
}

/**
 * reviewContext/reviewModelSchema/expandReviewModelBody 共用的模型读取目录。
 * window_ref 把模型选中的函数和范围机械展开为共享 READ 协议；它不是工具执行授权。
 * 标识绑定 Run、候选及材料内容；已读的新读取窗口、越过调查前提或其他候选的窗口不能复用。
 * 已读但当轮省略的正文另有绑定原回执的 RECALL_RECEIPT 窗口。
 * 达到 READ 上限后只保留原回执回看，避免模型拿到永远无法派发的新读取选项。
 * 完整显示的 diff 不重复提供读取动作，截断 diff 仍保留剩余读取能力。
 */
export function investigationReadCatalog(bundle:ReleaseBundle,state:RunState,grounded:readonly string[],
  focus=investigationReadingFocus(bundle,state,grounded)):
  (ReadWindow&{material_ref:string;window_ref:string;receipt_ref?:string})[] {
  const restricted=focus.restricted_material_refs as string[]|null;
  const preferred=new Set(focus.preferred_material_refs as string[]|undefined);
  // 精确回看由 Runtime 重新授权并命中原操作，保留已读回执与计划依据。
  const recall=reviewWorkingEvidence(bundle,state,sourceSummaryForPlanning(bundle,state)).recall_windows
    .filter(w=>!restricted||restricted.includes(w.material_ref));
  if(state.reads_used>=state.limits.reads)return recall;
  let remaining=12_000;
  const visibleDiffs=new Set<string>();
  for(const change of bundle.changes) {
    const material=bundle.materials.find(m=>m.material_ref===change.diff_material_ref);
    const size=Math.min(material?.content.length ?? 0,4000,remaining);remaining-=size;
    if(material && material.content.length<=size)visibleDiffs.add(material.material_ref);
  }
  const fresh=bundle.materials.flatMap(material=>visibleDiffs.has(material.material_ref) ? [] :
    investigationReadWindows(bundle,state,material,restricted).map(window=>({
      ...window,material_ref:material.material_ref,
      window_ref:`${windowLabel(material,window)}#${digest({
        encoding:"REVIEW_READ_WINDOW_V2",run_id:state.run_id,candidate_epoch:state.candidate_epoch,
        baseline:bundle.baseline_sha,candidate:bundle.candidate_sha,material_ref:material.material_ref,
        git_commit:material.git_commit,source_sha256:material.sha256,window}).slice(0,32)}`,
    })));
  // 稳定排序只影响模型先看见的窗口，窗口指纹、回看与接收端的权限校验仍来自同一目录。
  return [...fresh.filter(window=>preferred.has(window.material_ref)),
    ...fresh.filter(window=>!preferred.has(window.material_ref)),...recall];
}

/**
 * 模型已选调查方向后，Runtime 可取唯一且完整的前置窗口。
 * 继续和模型共用目录。多份材料、多个窗口、历史回看及原件有无法读取的行都保留人工或 Agent 的选择。
 */
export function singlePlanningPrerequisite(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]) {
  const focus=investigationReadingFocus(bundle,state,grounded);
  const kind=focus.status==="FOCUSED_RULE_READ_REQUIRED" ? "REGISTERED_RULE_EXCERPT"
    : focus.status==="SOURCE_STRUCTURE_INVESTIGATION_REQUIRED" ? "STATIC_SOURCE_STRUCTURE" : null;
  if(!kind||!Array.isArray(focus.restricted_material_refs)||focus.restricted_material_refs.length!==1)return null;
  const windows=investigationReadCatalog(bundle,state,grounded,focus);
  const window=windows[0];
  if(windows.length!==1||!window||window.purpose==="RECALL_RECEIPT")return null;
  const material=bundle.materials.find(m=>m.material_ref===window.material_ref);
  if(!material||material.kind!==kind||readWindowGaps(material).length)return null;
  return { focus:String(focus.status), window };
}

/**
 * 大目录中，模型 Schema 和材料索引会各发送一遍窗口 ID。短引用只省去重复的人类标签及部分摘要；
 * 版本侧、路径、函数、用途和范围仍由材料及窗口字段提供。回看 ID 保留给已读原件的引用。
 * 有歧义时使用原目录，保证同一响应只有一个可展开的坐标。
 */
export function modelReadWindows(catalog:ReturnType<typeof investigationReadCatalog>) {
  if(catalog.length<20)return catalog;
  const compact=catalog.map(window=>window.purpose==="RECALL_RECEIPT"?window:{
    ...window,window_ref:"w:"+window.window_ref.slice(-32,-16),
  });
  return new Set(compact.map(window=>window.window_ref)).size===catalog.length?compact:catalog;
}
