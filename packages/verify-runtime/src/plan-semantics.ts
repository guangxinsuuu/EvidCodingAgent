import type { PlanDraft } from "@egap/contracts";
import { digest, type Json, type ReleaseBundle } from "./types.js";

/**
 * 两类 Planner 编译器共同调用。需求意图来自冻结委托，预测来自原提案，
 * 断言仍由各能力的规则门禁检查；本模块不读取执行结果，也不推导模型应答。
 * 缺少版本的历史提案保持原语义，由旧编译分支继续验证。
 */
export function assessPlanSemantics(bundle: ReleaseBundle, draft: PlanDraft): {
  issues: { code: string; path: string; message: string }[]; semantics?: Json;
} {
  const issues: { code: string; path: string; message: string }[] = [];
  const add = (code: string, field: string, message: string) => issues.push({code,path:"/payload/draft/"+field,message});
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
    assertion:{operator:draft.operator,value:draft.expected_value},
    observation_status:"NOT_EXECUTED",candidate_pass:false};
  return {issues,...(issues.length ? {} : {semantics})};
}
