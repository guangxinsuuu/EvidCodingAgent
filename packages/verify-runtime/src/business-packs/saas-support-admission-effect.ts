import { readFileSync } from "node:fs";
import { assessReviewBasis } from "../review-planning.js";
import type { PlanningConfirmation } from "../planning-confirmation.js";
import { digest, requireThat, type Json, type ReleaseBundle } from "../types.js";
import { phaseUsageFixtureDigest, phaseUsageInputsView } from "./saas-support-phase-fixtures.js";

const policy = JSON.parse(readFileSync(new URL(
  "../../../../protocols/verify-agent/capabilities/phase-admission-effect.v1.json", import.meta.url), "utf8")) as {
  schema_version: number; id: string; invocation_policy_ref: string; fresh_submit_policy_ref: string;
  fixture_digest: string; observation_field: string; requirement_ref: string;
};
export const admissionEffectPolicyDigest = digest(policy);
const branches = ["NEW_JOB", "REUSE_JOB", "NOT_ESTABLISHED"] as const;
type Branch = typeof branches[number];
type Profile = { case: string; baseline: Branch; candidate: Branch };

/** Runtime 启动时校验已登记工况；更换输入必须同时发布相应版本的分析政策。 */
export function validateAdmissionEffectPolicy(): void {
  phaseUsageInputsView();
  requireThat(policy.schema_version === 1 && policy.id === "phase-admission-effect.v1" &&
    policy.fixture_digest === phaseUsageFixtureDigest && policy.observation_field === "new_job_created" &&
    policy.requirement_ref === "R6", "ADMISSION_EFFECT_POLICY_MISMATCH");
}

/** 入库时将静态分支预测绑定到同一调用分析、首次提交前提和 B/C 原件。 */
export function validateAdmissionEffect(row: Json, fresh: Json, invocation: Json): void {
  const profiles = row.profiles as Profile[];
  const cases = (phaseUsageInputsView().profiles as Json[]).map(profile => profile.case);
  requireThat(row.schema_version === policy.schema_version && row.policy_ref === policy.id &&
    row.policy_digest === admissionEffectPolicyDigest && row.fixture_digest === policy.fixture_digest &&
    policy.fixture_digest === phaseUsageFixtureDigest && invocation.policy_id === policy.invocation_policy_ref &&
    fresh.policy_ref === policy.fresh_submit_policy_ref && digest(row.sources) === digest(fresh.sources) &&
    Array.isArray(profiles) && profiles.length === cases.length &&
    profiles.every((profile, index) => profile && Object.keys(profile).length === 3 &&
      profile.case === cases[index] && branches.includes(profile.baseline) && branches.includes(profile.candidate)),
  "ADMISSION_EFFECT_BINDING_MISMATCH", 400);
}

const comparable = (row: Profile): boolean => row.baseline !== "NOT_ESTABLISHED" && row.candidate !== "NOT_ESTABLISHED";

/** 结构原件 READ 完成后提供给 Agent；预测是正常受理分支，没有执行 Job 或签发业务判定。 */
export function admissionEffectView(row: Json): Json {
  const profiles = row.profiles as Profile[];
  return { basis: "FROZEN_SOURCE_AND_REGISTERED_FIXTURE", effect_digest: digest(row),
    stage: "explicit reevaluation", requirement_ref: policy.requirement_ref,
    observation_field: policy.observation_field,
    preconditions: "Completed original Job and OPEN snapshot, same invoice and message, new operation key, matching revision, registered event observed and coverage SEALED.",
    profiles: profiles.map(profile => ({ ...profile,
      forecast_relation: !comparable(profile) ? "NOT_ESTABLISHED" : profile.baseline === profile.candidate ? "SAME" : "DIFFERENT" })),
    scope: "Job allocation is the direct observation. Eligibility depends on the Job later read and has a separate rule.",
    business_executed: false };
}

/** 主实验有直接且可区分的观察时先安排它。未登记 R6 或结果续查仍可验证独立的下游要求。 */
export function primaryAdmissionEffect(bundle: ReleaseBundle, view: Json | undefined,
  confirmation?: PlanningConfirmation): Json | undefined {
  if (!view || bundle.phase_result_source ||
      !assessReviewBasis(bundle, confirmation).eligible_requirement_refs.includes(policy.requirement_ref)) return undefined;
  const profiles = view.profiles as Json[];
  return profiles.some(row => row.forecast_relation === "DIFFERENT") ? view : undefined;
}

/** 两组均有充分静态依据、且只有一组有区分力时，才给生成器固定组别。 */
export function uniqueAdmissionContrast(view: Json | undefined): { main: string; control: string } | undefined {
  if (!view) return undefined;
  const profiles = view.profiles as Json[];
  const main = profiles.find(row => row.forecast_relation === "DIFFERENT");
  const control = profiles.find(row => row.forecast_relation === "SAME");
  if (profiles.length === 2 && typeof main?.case === "string" && typeof control?.case === "string")
    return { main: main.case, control: control.case };
  return undefined;
}

/** 统一把已读源码里的两侧分支映射到计划字段。未知分支没有预测值，不能落成 false。 */
export function admissionForecastFields(view:Json,caseId:unknown) {
  const row=(view.profiles as Profile[]).find(profile=>profile.case===caseId);
  if(!row||!comparable(row))return undefined;
  const expected_baseline=String(row.baseline==="NEW_JOB"),expected_candidate=String(row.candidate==="NEW_JOB");
  return {case:row.case,expected_baseline,expected_candidate,
    forecast_relation:row.baseline===row.candidate?"SAME" as const:"DIFFERENT" as const};
}

/** 固定工况的两种比较维度来自同一四格预测。只用于预测与原件复核。 */
export function admissionControlForecast(main:NonNullable<ReturnType<typeof admissionForecastFields>>,
  control:NonNullable<ReturnType<typeof admissionForecastFields>>) {
  return {schema_version:1,baseline:main.expected_baseline===control.expected_baseline?"SAME":"DIFFERENT",
    candidate:main.expected_candidate===control.expected_candidate?"SAME":"DIFFERENT",
    control_across_versions:control.forecast_relation} as const;
}
