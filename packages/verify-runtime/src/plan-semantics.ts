import type { PlanDraft } from "@egap/contracts";
import { parseFixtureValue } from "./check-binding.js";
import { digest, type Json, type ReleaseBundle } from "./types.js";

/** 同一组预测值供生成展开和草案编译复用。关系计算沿用 fixture 的输出类型，保持空值和数组顺序。 */
export function fixtureForecastRelations(output: Json,
  draft: Pick<PlanDraft, "expected_baseline" | "expected_candidate" | "control_forecasts">) {
  const encoded = [draft.expected_baseline, draft.expected_candidate, draft.control_forecasts?.baseline, draft.control_forecasts?.candidate];
  if (typeof output.type !== "string" || !encoded.every((value): value is string => typeof value === "string")) return;
  const field = { ...output, type: output.type };
  const observations = encoded.map(value => parseFixtureValue(value, field));
  if (!observations.every(result => result.ok)) return;
  const [baseline, candidate, baselineControl, candidateControl] = observations.map(result => result.value);
  const relation = (first: unknown, second: unknown) => digest(first) === digest(second) ? "SAME" as const : "DIFFERENT" as const;
  const controls = {
    baseline_primary_to_control: relation(baseline, baselineControl),
    candidate_primary_to_control: relation(candidate, candidateControl),
    control_between_versions: relation(baselineControl, candidateControl),
  };
  return {
    forecast_relation: relation(baseline, candidate), control_relation: controls.candidate_primary_to_control,
    control_comparisons: controls, decoded_controls: { baseline: baselineControl!, candidate: candidateControl! },
  };
}

/**
 * 编译器已发现预测内部矛盾时，给出可定位反馈。只解释模型自己填的值，
 * 不提供业务正确答案、不改写预测；纯函数类型绑定器可传入解析后的相等关系。
 */
export function forecastConflictMessage(draft: PlanDraft, same: boolean): string {
  const shown=(value: unknown)=>JSON.stringify(value)?.slice(0,160) ?? "missing";
  return `当前 expected_baseline=${shown(draft.expected_baseline)}，expected_candidate=${shown(draft.expected_candidate)}，`+
    `按观察类型比较为 ${same ? "SAME" : "DIFFERENT"}，却填写 forecast_relation=${shown(draft.forecast_relation)}。`+
    "请保留有依据的预测并修正关系，或依据来源修订预测后保持三者一致；这里没有提供 B/C 的实际结果。PRESERVE 是要求意图，不表示预测一定相同。";
}

/**
 * 两类 Planner 编译器共同调用。需求意图来自冻结委托，预测来自原提案，
 * 断言仍由各能力的规则门禁检查；本模块不读取执行结果，也不推导模型应答。
 * 缺少版本的历史提案保持原语义，由旧编译分支继续验证。
 */
export function assessPlanSemantics(bundle: ReleaseBundle, draft: PlanDraft,
  options: { phaseControlForecast?: boolean; pureControlComparisons?: boolean } = {}): {
  issues: { code: string; path: string; message: string }[]; semantics?: Json;
} {
  const issues: { code: string; path: string; message: string }[] = [];
  const add = (code: string, field: string, message: string) => issues.push({code,path:"/payload/draft/"+field,message});
  if (draft.phase_control_forecast_version !== undefined &&
      (!options.phaseControlForecast || draft.plan_semantics_version !== 2 || draft.phase_control_forecast_version !== 1))
    add("PLAN_PHASE_CONTROL_FORECAST_UNSUPPORTED","phase_control_forecast_version","此来源和计划版本未安装分开的对照维度");
  const controls = draft.control_comparisons;
  if (draft.control_forecasts && (!options.pureControlComparisons || draft.plan_semantics_version !== 2 || !controls))
    add("PLAN_CONTROL_FORECAST_UNBOUND", "control_forecasts", "对照预测值只属于带完整关系的 v2 纯函数计划。");
  if (controls) {
    if (!options.pureControlComparisons || draft.plan_semantics_version !== 2 || controls.candidate_primary_to_control !== draft.control_relation)
      add("PLAN_CONTROL_COMPARISONS_UNBOUND", "control_comparisons", "本组关系必须来自同一个 v2 纯函数计划，且与候选的主组/对照关系一致。");
    const sides = [draft.forecast_relation, controls.baseline_primary_to_control,
      controls.candidate_primary_to_control, controls.control_between_versions];
    // 四个观测形成闭合比较。任意三个关系均相等时，余下的关系也必须相等。
    if (sides.filter(side => side === "SAME").length === 3 && sides.includes("DIFFERENT"))
      add("PLAN_CONTROL_COMPARISONS_CONFLICT", "control_comparisons", "主组 B/C 以及两版内主组/对照和对照 B/C 的四条关系无法同时成立。");
  }
  if (draft.plan_semantics_version === undefined) {
    if (draft.forecast_relation !== undefined) add("PLAN_SEMANTICS_VERSION_REQUIRED","plan_semantics_version","显式声明预测语义版本；不能把新字段按旧 claim 解释");
    return {issues};
  }
  if (draft.plan_semantics_version !== 2 || draft.claim !== undefined)
    add("PLAN_SEMANTICS_MIXED","plan_semantics_version","v2 使用 forecast_relation，不能混入历史 claim 或未知版本");
  const requirement = bundle.review_request?.requirements.find(r=>r.id === draft.requirement_ref);
  if (!requirement || !["NEW","PRESERVE"].includes(requirement.kind))
    add("PLAN_REQUIREMENT_INTENT_UNBOUND","requirement_ref","新增/保留意图须来自准确的冻结审查要求，不由模型猜测");
  if (!["SAME","DIFFERENT"].includes(draft.forecast_relation ?? ""))
    add("PLAN_FORECAST_RELATION_REQUIRED","forecast_relation","声明 SAME 或 DIFFERENT，描述 B/C 预测关系而非规则要求");
  const semantics = {version:2, requirement_intent:{requirement_ref:requirement?.id,kind:requirement?.kind,
    material_ref:requirement?.material_ref,request_digest:digest(bundle.review_request ?? null)},
    forecast:{baseline:draft.expected_baseline,candidate:draft.expected_candidate,relation:draft.forecast_relation},
    ...(controls ? { control_comparisons: controls } : {}),
    ...(draft.control_forecasts ? { control_forecasts: draft.control_forecasts } : {}),
    assertion:{operator:draft.operator,value:draft.expected_value},
    observation_status:"NOT_EXECUTED",candidate_pass:false};
  return {issues,...(issues.length ? {} : {semantics})};
}
