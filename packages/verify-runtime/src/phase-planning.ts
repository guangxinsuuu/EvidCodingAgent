import type { ReviewDecisionProposal } from "@egap/contracts";
import { phaseContract } from "./business-packs/saas-support-contracts.js";
import { phaseUsageFixtureDigest } from "./business-packs/saas-support-phase-fixtures.js";
import { bindPhaseAssertion } from "./phase-assertions.js";
import { compileProfiledPhasePlan } from "./profiled-phase-planning.js";
import type { PlanDraftCompilation } from "./review-planning.js";
import type { PlanningConfirmation } from "./planning-confirmation.js";
import type { ReleaseBundle } from "./types.js";

/** 客服业务编译器由安装侧注册。阶段合同和独立断言来源分别注入通用编译器。 */
export function compilePhasePlan(bundle: ReleaseBundle,
  proposal: Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>, confirmation?: PlanningConfirmation): PlanDraftCompilation {
  const result = compileProfiledPhasePlan(bundle, proposal, phaseContract, bindPhaseAssertion, confirmation);
  // 只在编译产物绑定已安装输入身份。实际执行两侧的 seed 由许可入口独立核对。
  if (result.phase_plan) result.phase_plan.fixture_digest = phaseUsageFixtureDigest;
  return result;
}
