import type {ReviewDecisionProposal} from "@egap/contracts";
import {directSelectionObservation,knownSourceContrastLimits,registeredContracts,selectableCapabilityDiffs,sourceInputContrast} from "./capability-selection.js";
import {assessReviewBasis} from "./review-planning.js";
import {focusedRequirement,sourceInvestigation} from "./source-investigation.js";
import {digest,type Json,type ReleaseBundle,type RunState} from "./types.js";

type GapProposal=Extract<ReviewDecisionProposal,{action_kind:"NOVEL_CHECK"}>;
type Issue={code:string;path:string;message:string};
const strings=(v:unknown):string[]=>Array.isArray(v)?v.filter((x):x is string=>typeof x==="string"):[];
const rows=(v:unknown):Json[]=>Array.isArray(v)?v as Json[]:[];

/** 只看本机构建已安装、当前规则和真实 diff 范围内的合同；目录文字不能安装能力。 */
function scopedContracts(bundle:ReleaseBundle,requirement:string,diff:string):Json[] {
  return registeredContracts(bundle).filter(c=>strings(c.supported_requirements).includes(requirement)&&
    selectableCapabilityDiffs(bundle,c).includes(diff));
}

/** 完整对照必须属于本规则和工具，且至少一个注册观察能解释它。其他规则的接口缺项仍可调查。 */
function contrastObservationFields(bundle:ReleaseBundle,state:RunState,contract:Json,requirement:string,diff:string):string[] {
  const contrast=sourceInputContrast(bundle,state,diff,String(contract.capability_ref));
  if(!contrast||contrast.requirement_ref!==requirement)return [];
  return rows(contract.outputs).filter(output=>typeof output.field==="string"&&
    contrast.observation_fields.includes(output.field)&&
    (!Array.isArray(output.requirement_refs)||output.requirement_refs.includes(requirement))).map(output=>String(output.field));
}

/** 每个缺口候选都对应同一条规则、变化和已安装接口。未注册范围有独立分支。 */
function gapScopes(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]) {
  const eligible=assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs.filter(r=>grounded.includes(r));
  if(!eligible.length||!state.hypotheses.some(h=>h.status==="OPEN"))return [];
  return bundle.changes.flatMap(change=>{
    const diff=String(change.diff_material_ref),source=sourceInvestigation(bundle,state,diff);
    const focused=focusedRequirement(bundle,state,diff);
    const scopes:{diff:string;requirement:string;contract:Json|null;excluded:string[]}[]=[];
    for(const requirement of eligible) {
      if(focused&&requirement!==focused)continue;
      const applicable=scopedContracts(bundle,requirement,diff);
      if(!applicable.length)scopes.push({diff,requirement,contract:null,excluded:[]});
      if(source.status==="READ_REQUIRED")continue;
      // 缺口是当前变化与规则的问题。已有合同能表达已读原件中的主组和对照时，
      // 另一个接口缺少同一字段不能让该问题提前结束。其他规则和变化各自保留入口。
      if(applicable.some(contract=>contrastObservationFields(bundle,state,contract,requirement,diff).length))continue;
      for(const contract of applicable) {
        // 静态未知、等价、被调用前提屏蔽时仍可核对接口限制。
        if(directSelectionObservation(bundle,state,contract,diff))continue;
        const invocation=source.invocation_relevance as Json|undefined;
        scopes.push({diff,requirement,contract,excluded:invocation?.capability_ref===contract.capability_ref?
          strings(invocation?.excluded_observations):[]});
      }
    }
    return scopes;
  });
}

/** 动作菜单与模型分支以同一可用范围为准。 */
export function canDeclareCapabilityGap(bundle:ReleaseBundle,state:RunState,grounded:readonly string[]):boolean {
  return gapScopes(bundle,state,grounded).length>0;
}

/**
 * Runtime.submit → 此接口核对 → 有限修正或待审查缺口。只证明声明与接口清单的关系，
 * 不证明新增能力的业务必要性、其他工具无法替代，更不把模型解释升级成业务事实。
 * “尚未执行”“没有结果”“需要授权”不属于任何接口缺项类型。
 */
export function assessCapabilityGap(bundle:ReleaseBundle,state:RunState,p:GapProposal,
  grounded:readonly string[],observed:ReadonlySet<string>) {
  const issues:Issue[]=[],add=(code:string,field:string,message:string)=>issues.push({code,path:"/payload/gap_spec"+field,message});
  const spec=p.payload.gap_spec;
  let binding:Json|undefined;
  let registered_observation:Json|undefined;
  let stageScope:Json|undefined;
  const finish=()=>({status:issues.length ? "NEEDS_REVISION" as const : "INTERFACE_LIMIT_IDENTIFIED" as const,issues,
    ...(binding&&!issues.length?{binding}:{}),semantic_correctness:"NOT_ESTABLISHED",global_capability_gap_confirmed:false,
    ...(registered_observation?{registered_observation}:{}),
    execution_authorized:false,business_executed:false});
  if(!spec) {
    add("CAPABILITY_GAP_SPEC_REQUIRED","","必须指出真实合同缺少的输入字段、枚举值、观察或阶段。已有工具尚未执行、结果未知或未获执行授权，不是能力缺口；可继续形成实验计划。");
    return finish();
  }
  if(!assessReviewBasis(bundle,state.planning_confirmation).eligible_requirement_refs.includes(spec.requirement_ref)||!grounded.includes(spec.requirement_ref))
    add("CAPABILITY_GAP_RULE_NOT_GROUNDED","/requirement_ref","先读取并绑定本任务已确认的适用规则，不能凭工具名称声明业务需要。");
  if(p.requirement_refs.length!==1||p.requirement_refs[0]!==spec.requirement_ref||p.hypothesis_refs.length!==1||p.hypothesis_refs[0]!==spec.hypothesis_ref)
    add("CAPABILITY_GAP_SCOPE_MISMATCH","","外层要求与假设范围必须与缺口声明一致。");
  const focused=focusedRequirement(bundle,state,spec.diff_ref);
  if(focused&&focused!==spec.requirement_ref)
    add("CAPABILITY_GAP_FOCUS_REQUIREMENT_MISMATCH","/requirement_ref","先核对当前问题的主规则和已登记接口，再登记这一范围的缺口。");
  const hypothesis=state.hypotheses.find(h=>h.id===spec.hypothesis_ref&&h.status==="OPEN");
  if(!hypothesis||!hypothesis.evidence_refs.includes(spec.diff_ref))
    add("CAPABILITY_GAP_HYPOTHESIS_NOT_GROUNDED","/hypothesis_ref","引用已有 OPEN 假设，并先让该假设关联当前实际 diff。");
  if(p.hypothesis_updates.length)add("CAPABILITY_GAP_HYPOTHESIS_UPDATE_NOT_ALLOWED","/hypothesis_ref","声明缺口时不能同时改写假设；先单独更新方向。");
  const change=bundle.changes.find(c=>c.diff_material_ref===spec.diff_ref);
  const material=bundle.materials.find(m=>m.material_ref===spec.diff_ref&&m.kind==="UNTRUSTED_DIFF");
  if(!change||!material||material.path!==change.path||!observed.has(spec.diff_ref)||!p.evidence_refs.includes(spec.diff_ref))
    add("CAPABILITY_GAP_DIFF_NOT_OBSERVED","/diff_ref","必须引用本候选已观察的真实代码差异。");
  const source=sourceInvestigation(bundle,state,spec.diff_ref);
  // 注册范围为空可由安装清单直接核对，不强迫读完尚无法执行的源码来证明“未安装”。
  if(spec.kind!=="NO_REGISTERED_CAPABILITY"&&source.status==="READ_REQUIRED")add("CAPABILITY_GAP_SOURCE_READ_REQUIRED","/diff_ref","先读取这处变化的结构依据，再判断操作和观察是否缺失。");
  const applicable=scopedContracts(bundle,spec.requirement_ref,spec.diff_ref);
  if(spec.kind==="NO_REGISTERED_CAPABILITY") {
    if(applicable.length)add("CAPABILITY_GAP_REGISTERED_SCOPE_EXISTS","/kind","当前规则和变化范围存在已安装合同。检查其具体输入、观察和阶段限制，不能把未知执行结果解释成没有工具。");
    binding={kind:spec.kind,requirement_ref:spec.requirement_ref,diff_ref:spec.diff_ref,
      checked_contracts:registeredContracts(bundle).map(c=>({capability_ref:c.capability_ref,digest:digest(c)})),
      limitation:"No contract declares this exact requirement/source scope; the proposed new operation still needs human review."};
    return finish();
  }
  const contract=applicable.find(c=>c.capability_ref===spec.capability_ref);
  if(!contract) {add("CAPABILITY_GAP_CONTRACT_NOT_APPLICABLE","/capability_ref","绑定本机构建已安装且支持该要求与 diff 范围的同一合同；漂移、未登记或范围不匹配的文字不是接口依据。");return finish();}
  const direct=directSelectionObservation(bundle,state,contract,spec.diff_ref);
  if(direct) {
    add("CAPABILITY_GAP_DIRECT_OBSERVATION_AVAILABLE","/kind","已读结构和登记工况给出了可区分的主观察。先读对应规则，绑定已有能力，再设计实验。");
    registered_observation={...direct,capability_ref:contract.capability_ref,contract_digest:digest(contract),
      diff_ref:spec.diff_ref,hypothesis_ref:spec.hypothesis_ref,phase_preconditions:contract.preconditions??contract.stage_prerequisites};
    return finish();
  }
  const inputs=rows(contract.inputs),outputs=rows(contract.outputs);
  const observationScope=(output:Json,owner:Json=contract):Json=>({capability_ref:owner.capability_ref,contract_digest:digest(owner),
    diff_ref:spec.diff_ref,hypothesis_ref:spec.hypothesis_ref,observation_field:output.field,
    requirement_refs:output.requirement_refs??owner.supported_requirements,
    phase_preconditions:owner.preconditions??owner.stage_prerequisites});
  const contrastFields=contrastObservationFields(bundle,state,contract,spec.requirement_ref,spec.diff_ref);
  if(contrastFields.length) {
    // 同一变化已有登记的主输入、稳定对照及观察。回放旧缺口提案或另一个规则仍开放
    // NOVEL_CHECK 时也要按当前精确范围复核，避免再次把尚未执行报成接口缺项。
    const requested=spec.kind==="OBSERVATION_MISSING"?spec.observation_field:state.review_cycle?.selection?.observation_field;
    const field=contrastFields.find(name=>name===requested)??contrastFields[0]!;
    registered_observation=observationScope(outputs.find(output=>output.field===field)!);
    add("CAPABILITY_GAP_REGISTERED_CONTRAST_AVAILABLE","/kind","当前规则已有可表达主组、稳定对照与结果字段。用具体工况起草或审查实验，保留其它未决问题。");
    return finish();
  }
  if(spec.kind==="OBSERVATION_MISSING") {
    const alternative=applicable.find(other=>other!==contract&&
      contrastObservationFields(bundle,state,other,spec.requirement_ref,spec.diff_ref).includes(spec.observation_field));
    if(alternative) {
      registered_observation=observationScope(rows(alternative.outputs).find(output=>output.field===spec.observation_field)!,alternative);
      add("CAPABILITY_GAP_ALTERNATE_CONTRAST_AVAILABLE","/observation_field",
        "同一变化和规则已有另一个已登记能力可表达该观察与主对照。请使用对应能力继续起草或审查。");
      return finish();
    }
  }
  switch(spec.kind) {
    case "INPUT_FIELD_MISSING":
      if(inputs.some(i=>i.name===spec.input_name))add("CAPABILITY_GAP_INPUT_ALREADY_SUPPORTED","/input_name","该输入字段已存在。需要特定枚举值时说明其值限制；仅尚未提供输入或运行不构成缺口。");
      break;
    case "INPUT_VALUE_UNSUPPORTED": {
      const input=inputs.find(i=>i.name===spec.input_name);
      if(!input)add("CAPABILITY_GAP_INPUT_NOT_REGISTERED","/input_name","所引用输入不存在；字段缺失与已有字段的取值限制是不同主张。");
      else if(!Array.isArray(input.enum))add("CAPABILITY_GAP_VALUE_LIMIT_NOT_ESTABLISHED","/required_value","该输入没有登记有限枚举，不能据此证明所需值不可表达。其他类型或组合限制需要具体来源，不能猜测。");
      else if(input.enum.map(String).includes(spec.required_value))add("CAPABILITY_GAP_VALUE_ALREADY_SUPPORTED","/required_value","该值已经在真实接口枚举内。未知结果应由实验取得，不能登记为输入能力缺口。");
      break;
    }
    case "OBSERVATION_MISSING": {
      const output=outputs.find(o=>o.field===spec.observation_field);
      if(output) {
        add("CAPABILITY_GAP_OBSERVATION_ALREADY_SUPPORTED","/observation_field","该观察已由合同返回。尚未观察其实际取值不是缺少观察能力；为当前假设设计实验或继续调查具体前提。");
        registered_observation=observationScope(output);
      }
      break;
    }
    case "STAGE_MISSING": {
      if(state.review_planning_mode==="CAPABILITY_FIRST"&&contract.execution_mode==="PURE_FIXTURE"){
        // 单次纯函数的阶段来自固定入口。模型无法用自拟的内部步骤名证明接口缺少一次业务操作。
        // 将已绑定的同范围观察交回主图。gapRepairPlanningAction 重验原选择和证据，沿用原修正预算。
        const selected=state.review_cycle?.selection;
        const output=selected?.status==="BOUND_CAPABILITY"&&selected.contract_digest===digest(contract)&&
          selected.diff_ref===spec.diff_ref&&selected.requirement_ref===spec.requirement_ref&&selected.hypothesis_ref===spec.hypothesis_ref
          ? outputs.find(row=>row.field===selected.observation_field):undefined;
        if(output)registered_observation=observationScope(output);
        if(spec.stage_ref===contract.stage_ref)
          add("CAPABILITY_GAP_STAGE_ALREADY_SUPPORTED","/stage_ref","该纯函数阶段已经登记。用确定的输入和已支持的观察形成实验。");
        else add("CAPABILITY_GAP_PURE_STAGE_UNBOUND","/stage_ref","纯函数由已登记的单次评估阶段执行。请绑定能区分行为的输入与观察；若接口确有缺项，请指出具体缺少的输入或观察。");
        break;
      }
      const stages=strings(contract.stages), requiredIndex=stages.indexOf(spec.stage_ref);
      if(spec.after_stage_ref===undefined) {
        if(requiredIndex>=0||contract.stage_ref===spec.stage_ref)
          add("CAPABILITY_GAP_STAGE_ALREADY_SUPPORTED","/stage_ref","该阶段已经登记；尚未执行、前提尚未满足或缺少执行授权不是阶段能力缺口。");
        break;
      }
      // 同名阶段的早期调用不能代替所需的后续调用。原合同顺序比模型给出的描述优先。
      const afterIndex=stages.indexOf(spec.after_stage_ref);
      if(afterIndex<0||requiredIndex<0&&contract.stage_ref===spec.stage_ref)
        add("CAPABILITY_GAP_STAGE_ORDER_UNBOUND","/after_stage_ref","引用有明确顺序的已登记前置阶段。无法核对先后关系时保留为待调查。");
      else if(requiredIndex>afterIndex)
        add("CAPABILITY_GAP_STAGE_ALREADY_SUPPORTED","/stage_ref","该阶段已登记且晚于所引用的前置阶段。");
      else stageScope={stage_ref:spec.stage_ref,after_stage_ref:spec.after_stage_ref,registered_stage_order:stages};
      break;
    }
    case "INVOCATION_MASKS_CHANGE": {
      const relevance=source.invocation_relevance as Json|undefined;
      if(!outputs.some(o=>o.field===spec.observation_field)||relevance?.capability_ref!==spec.capability_ref||
          !strings(relevance.excluded_observations).includes(spec.observation_field))
        add("CAPABILITY_GAP_MASKING_NOT_ESTABLISHED","/observation_field","只有已读、已绑定的调用前提分析明确排除该观察，才能提出此类限制。NOT_ESTABLISHED 或未执行不能被解释成被屏蔽。");
      break;
    }
  }
  const contrast=knownSourceContrastLimits(bundle,state,spec.diff_ref,spec.capability_ref).find(row=>
    row.requirement_ref===spec.requirement_ref&&(spec.kind==="INPUT_FIELD_MISSING"||spec.kind==="INPUT_VALUE_UNSUPPORTED")&&
    row.kind===spec.kind&&row.input_name===spec.input_name&&
    (spec.kind!=="INPUT_VALUE_UNSUPPORTED"||row.required_value===spec.required_value));
  binding={kind:spec.kind,capability_ref:spec.capability_ref,contract_ref:contract.id,contract_digest:digest(contract),
    requirement_ref:spec.requirement_ref,diff_ref:spec.diff_ref,baseline_sha:bundle.baseline_sha,candidate_sha:bundle.candidate_sha,
    ...(stageScope?{stage_scope:stageScope}:{}),
    alternatives_to_assess:applicable.filter(c=>c.capability_ref!==spec.capability_ref).map(c=>c.capability_ref),
    ...(contrast?{current_source_contrast_limit:contrast}:{}),
    limitation:"Interface limitation only; business necessity and alternative tools remain unverified."};
  return finish();
}

/**
 * reviewModelSchema 的生成约束。仅提供真实引用和可提出的限制类型，不给候选答案或标准实验。
 * 对“字段不存在”等否定主张仍由上面的确定性门禁核对；Schema 本身不能证明业务适用性。
 */
export function capabilityGapModelSchema(bundle:ReleaseBundle,state:RunState,grounded:readonly string[],template:Json):Json|undefined {
  const scopes=gapScopes(bundle,state,grounded);
  const hypotheses=state.hypotheses.filter(h=>h.status==="OPEN").map(h=>h.id);
  if(!scopes.length)return;
  // 先按要求和接口分组，再聚合具有相同屏蔽状态的 diff，避免跨变化拼接
  // 合法字段的笛卡尔积，也避免给大批同类文件重复展开同一 Schema。
  const groups=new Map<string,{scope:typeof scopes[number];diffs:string[]}>();
  for(const scope of scopes) {
    const key=JSON.stringify([scope.requirement,scope.contract?.capability_ref??null,scope.excluded]);
    const group=groups.get(key)??{scope,diffs:[]};
    group.diffs.push(scope.diff);groups.set(key,group);
  }
  const variants=rows(template.oneOf).flatMap(original=>{
    const kind=((original.properties as Json).kind as Json).const;
    return [...groups.values()].flatMap(({scope,diffs})=>{
      if((kind==="NO_REGISTERED_CAPABILITY")!==(scope.contract===null))return [];
      const branch=structuredClone(original),props=branch.properties as Json;
      props.requirement_ref={const:scope.requirement};props.hypothesis_ref={enum:hypotheses};props.diff_ref={enum:diffs};
      if(scope.contract)props.capability_ref={const:scope.contract.capability_ref};
      if(kind==="INPUT_VALUE_UNSUPPORTED") {
        const enums=rows(scope.contract!.inputs).filter(input=>Array.isArray(input.enum)).map(input=>input.name);
        if(!enums.length)return [];
        props.input_name={enum:enums};
      }
      if(kind==="INVOCATION_MASKS_CHANGE") {
        if(!scope.excluded.length)return [];
        props.observation_field={enum:scope.excluded};
      }
      if(kind==="STAGE_MISSING") {
        if(scope.contract?.execution_mode==="PURE_FIXTURE")return [];
        const stages=strings(scope.contract?.stages);
        if(stages.length)props.after_stage_ref={type:"string",enum:stages};
        else delete props.after_stage_ref;
      }
      return [branch];
    });
  });
  return variants.length ? {oneOf:variants} : undefined;
}
