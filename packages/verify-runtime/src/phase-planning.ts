import type { ReviewDecisionProposal } from "@egap/contracts";
import { phaseContract } from "./business-packs/saas-support-contracts.js";
import { phaseUsageFixtureDigest } from "./business-packs/saas-support-phase-fixtures.js";
import { admissionControlForecast, admissionForecastFields, primaryAdmissionEffect, uniqueAdmissionContrast } from "./business-packs/saas-support-admission-effect.js";
import { freshSubmitPolicyDigest, invocationRelevance } from "./invocation-relevance.js";
import { bindPhaseAssertion } from "./phase-assertions.js";
import { compileProfiledPhasePlan } from "./profiled-phase-planning.js";
import type { PlanDraftCompilation } from "./review-planning.js";
import type { PlanningConfirmation } from "./planning-confirmation.js";
import type { Json, ReleaseBundle } from "./types.js";

/** 客服业务编译器由安装侧注册。阶段合同和独立断言来源分别注入通用编译器。 */
export function compilePhasePlan(bundle: ReleaseBundle,
  proposal: Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>, confirmation?: PlanningConfirmation): PlanDraftCompilation {
  const result = compileProfiledPhasePlan(bundle, proposal, phaseContract, bindPhaseAssertion, confirmation, true);
  const draft = proposal.payload.draft;
  // 直接起草与交接重编译也执行同一屏障。这两个入口未必先经过 SELECT_CAPABILITY。
  if (result.phase_plan && draft.diff_ref && draft.observation_field) {
    const relevance = invocationRelevance(bundle, draft.diff_ref);
    const issue=(code:string,field:string,message:string)=>({code,path:"/payload/draft/"+field,message});
    const rejectIssues=(issues:PlanDraftCompilation["issues"]):PlanDraftCompilation=>{
      const { phase_plan: _unbound, ...rest } = result;
      return { ...rest, status:"NEEDS_REVISION",issues };
    };
    const reject=(code:string,field:string,message:string)=>rejectIssues([issue(code,field,message)]);
    if ((relevance.excluded_observations as string[]).includes(draft.observation_field)) {
      return reject("PHASE_OBSERVATION_MASKED_BY_INVOCATION", "observation_field",
        "调用阶段的已登记前提会绕过这处源码变化。按 invocation_relevance 选择能够观察该变化的阶段。");
    }
    const direct = primaryAdmissionEffect(bundle, relevance.admission_effect as Json | undefined, confirmation);
    if(draft.phase_control_forecast_version && !direct)
      return reject("PHASE_CONTROL_FORECAST_SOURCE_REQUIRED","phase_control_forecast_version","须有已读取且绑定本规则的源码工况预测");
    if (direct) {
      if (draft.observation_field !== direct.observation_field)
        return reject("PHASE_DIRECT_OBSERVATION_REQUIRED", "observation_field", "先验证源码预测直接影响的 Job 分配。");
      const main=admissionForecastFields(direct,result.phase_plan.main_case);
      const control=admissionForecastFields(direct,result.phase_plan.control_case);
      if (main?.forecast_relation !== "DIFFERENT") {
        const contrast = uniqueAdmissionContrast(direct);
        return reject("PHASE_ADMISSION_MAIN_NOT_DISCRIMINATING", "inputs", contrast
          ? `已读源码预测 ${contrast.main} 的 B/C 分支不同，${contrast.control} 相同。请分别放入 inputs 和 control_inputs。`
          : "按已读分支预测，以已知 B/C 不同的工况为主组。");
      }
      const conflicts=(["expected_baseline","expected_candidate"] as const).filter(field=>draft[field]!==main[field])
        .map(field=>issue("PHASE_ADMISSION_FORECAST_CONFLICT",field,
          `工况 ${main.case} 的已读源码预测 ${field} = "${main[field]}"。expected_value 仍绑定独立业务规则。`));
      if(conflicts.length)return rejectIssues(conflicts);
      if(draft.phase_control_forecast_version) {
        const contrast=uniqueAdmissionContrast(direct);
        if(!control||contrast?.main!==main.case||contrast.control!==control.case)
          return reject("PHASE_CONTROL_FORECAST_SCOPE_MISMATCH","control_inputs","两条比较维度须绑定到同一个主组和对照");
        const axes=admissionControlForecast(main,control);
        if(draft.control_relation!==axes.candidate)
          return reject("PHASE_CONTROL_FORECAST_COMPARISON_MISMATCH","control_relation","使用候选版本内主组与对照的关系");
        result.phase_plan.phase_control_forecast=axes;
      } else if(control&&draft.control_relation!==control.forecast_relation) {
        // 原准入计划仍可逐字重编译。历史字段在该来源上表达的是对照跨版本关系。
        return reject("PHASE_ADMISSION_CONTROL_CONFLICT", "control_relation", "对照组关系须与已读的 B/C 源码预测一致。");
      }
      result.phase_plan.admission_effect_digest = direct.effect_digest;
    }
  }
  // 只在编译产物绑定已安装输入身份。实际执行两侧的 seed 由许可入口独立核对。
  if (result.phase_plan) {
    result.phase_plan.fixture_digest = phaseUsageFixtureDigest;
    result.phase_plan.first_submit_policy_digest = freshSubmitPolicyDigest;
  }
  return result;
}
