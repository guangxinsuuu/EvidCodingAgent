import { readFileSync } from "node:fs";
import { freezeInstalledContract } from "../planning-capability-registry.js";
import { digest, requireThat, type Json } from "../types.js";
import { phaseContract } from "./saas-support-contracts.js";

const recipe = freezeInstalledContract(JSON.parse(readFileSync(new URL(
  "../../../../protocols/verify-agent/capabilities/phase-usage-fixtures.v1.json", import.meta.url), "utf8")) as Json);
export const phaseUsageFixtureDigest = digest(recipe);

/**
 * Python fresh_usage_specs 按此登记件建真实 seed；这里投影同一批实验输入。
 * 位于原申请窗口内的预登记用量和原生账期的目标聚合量来自不同范围。
 * 投影给主图核对修改后的表达式，实际 B/C 结果仍须经原件观察与独立 QA。
 */
function installFixtureProjection(): Json {
  const common = recipe.common as Json;
  const admittedCases = ((phaseContract.inputs as Json[])[0]!.enum as string[]);
  const cases = recipe.cases as { label: string; usage_events: Json[] }[];
  const offset = common?.claim_offset_seconds as number;
  const isOffset = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 28 * 86_400;
  requireThat(recipe.schema_version === 1 && recipe.id === "phase-usage-fixtures.v1" &&
    recipe.contract_ref === phaseContract.id && common?.send_during_prepare === false && isOffset(offset) &&
    typeof common.tenant_id === "string" && /^tenant-[ab]$/.test(common.tenant_id) &&
    Number.isSafeInteger(common.distractor_units) && Number(common.distractor_units) >= 0 &&
    Number(common.distractor_units) <= 10_000 && Array.isArray(cases) &&
    digest(cases.map(row => row.label)) === digest(admittedCases) && cases.length === 2 &&
    cases.every(row => row.usage_events.length === 1), "PHASE_USAGE_FIXTURE_INVALID");

  const [before, after] = cases.map(row => row.usage_events[0]!);
  requireThat(before && after && typeof before.units === "string" && /^(?:[1-9]\d{0,3}|10000)$/.test(before.units) &&
    before.units === after.units && isOffset(before.business_offset_seconds) && isOffset(after.business_offset_seconds) &&
    Number(before.business_offset_seconds) < offset && offset < Number(after.business_offset_seconds),
    "PHASE_USAGE_FIXTURE_CONTRAST_INVALID");

  return freezeInstalledContract({
    fixture_ref: recipe.id,
    fixture_digest: phaseUsageFixtureDigest,
    authority: "REGISTERED_INPUTS_AND_SOURCE_PRECONDITIONS",
    shared: {
      claim_offset_seconds_from_billing_start: offset,
      unrelated_metric_units: common.distractor_units,
      stage_conditions: "J1 precedes primary event delivery (OPEN). Explicit reevaluation uses a new key and the original claim after successful aggregate reconciliation and sealing (SEALED). Same-key retry uses its own replay path.",
      native_aggregate_scope: "commercial_source.coverage.native_expected_units is planned selected-metric units across the native billing period. Actual Lago aggregation requires its own observation.",
      claim_units_scope: "commercial_source.coverage.units is planned expected-event units within the closed original claim interval. OPEN leaves pending delivery; successful SEALED requires zero pending events and a matched reconciliation.",
    },
    profiles: cases.map(({ label, usage_events: [event] }) => {
      const occurrence = Number(event!.business_offset_seconds);
      return {
        case: label,
        selected_event_offset_seconds_from_billing_start: occurrence,
        event_time_vs_original_claim: occurrence < offset ? "BEFORE" : "AFTER",
        native_period_units_target_after_delivery: event!.units,
        claim_window_units_in_registered_coverage: occurrence <= offset ? event!.units : "0",
      };
    }),
    results: "Profiles describe configured inputs to exercise source guards. No B/C operation results or acceptance conclusions are supplied.",
  });
}

// 原件验证由 ReleaseBundle 调用，可能早于能力合同完成模块初始化。安装校验在服务启动时触发。
let fixtureProjection: Json | undefined;
export function phaseUsageInputsView(): Json {
  return structuredClone(fixtureProjection ??= installFixtureProjection());
}
