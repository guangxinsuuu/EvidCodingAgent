import type {ReviewableEvidenceInput} from "@egap/contracts";
import {baselineHistoryProfile,observedBaselineHistory} from "./business-packs/saas-baseline-history.js";
import {keyProbeProfile,observedKeyProbe} from "./business-packs/saas-key-probe.js";
import type {RunState} from "./types.js";

/** 同一主图的只读入口只负责登记实际取得的材料。两种协议各自规定来源、结算依据及结论范围。 */
export function evidenceIntake(profile:unknown) {
  if(profile===baselineHistoryProfile)return {
    scope:"LOCAL_PLAN_FORECAST_REVIEW",origin:"BASELINE_HISTORY_INTAKE",read:"BASELINE_HISTORY_READ",closed:"BASELINE_HISTORY_RECORDED",
    confirmed:"HISTORICAL_BASELINE_OBSERVED",missing:"HISTORICAL_BASELINE_NOT_CONFIRMED",budgetError:"BASELINE_HISTORY_READ_ONLY_BUDGET_REQUIRED",
    observe:(b:ReviewableEvidenceInput,s:RunState)=>b.scope==="LOCAL_PLAN_FORECAST_REVIEW"?observedBaselineHistory(b,s):undefined,
  } as const;
  if(profile===keyProbeProfile)return {
    scope:"LOCAL_COMPONENT_OBSERVATION",origin:"MATCHED_KEY_PROBE_INTAKE",read:"MATCHED_KEY_PROBE_READ",closed:"MATCHED_KEY_PROBE_RECORDED",
    confirmed:"MATCHED_KEY_PROBE_OBSERVED",missing:"MATCHED_KEY_PROBE_NOT_CONFIRMED",budgetError:"MATCHED_KEY_PROBE_READ_ONLY_BUDGET_REQUIRED",
    observe:(b:ReviewableEvidenceInput,s:RunState)=>b.scope==="LOCAL_COMPONENT_OBSERVATION"?observedKeyProbe(b,s):undefined,
  } as const;
}
