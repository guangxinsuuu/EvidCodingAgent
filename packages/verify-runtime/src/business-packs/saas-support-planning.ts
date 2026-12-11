import { readFileSync } from "node:fs";
import { invocationPolicy } from "../invocation-relevance.js";
import { observationDefinitionView } from "../observation-definitions.js";
import { compilePhasePlan } from "../phase-planning.js";
import { bindPhaseAssertion } from "../phase-assertions.js";
import { PlanningCapabilityRegistry, type SourceRuleNavigation } from "../planning-capability-registry.js";
import { compilePlanDraft } from "../review-planning.js";
import { assessCommercialFixtureReachability } from "./saas-commercial-fixture-reachability.js";
import { requireThat, sha, type Json } from "../types.js";
import { capabilityContract, commercialBaselineReview, phaseContract } from "./saas-support-contracts.js";
import { phaseUsageInputsView } from "./saas-support-phase-fixtures.js";
import { usageClaimEndpointImpact,usageCoverageReturnImpact,usageZeroPeriodGuardImpact } from "./saas-usage-source-impact.js";
import { contractBooleanGuardImpact, coverageStatusMembershipImpact, invoiceKindMembershipImpact, paymentAmountComparisonPreservation,
  paymentStatusMembershipImpact, paymentTimeBoundaryImpact, reconciliationGuardImpact } from "./saas-commercial-source-impact.js";
import { comparedSource } from "../source-structure-sides.js";
import { saasPostReevaluationPlanning } from "./saas-post-reevaluation-planning.js";

const root = new URL("../../../../", import.meta.url);
const integrationPath="services/genai-support-sut/src/genai_support/integrations/";
const ruleResponsibilities:readonly (SourceRuleNavigation & {file:string})[] = [
  {file:"persistence.py",scope:"IntegrationStore.operation",requirement_ref:"R6",
    relationship:"Resolves an existing operation key to the original assessment and Job."},
  {file:"persistence.py",scope:"IntegrationStore.admit",requirement_ref:"R6",
    relationship:"Chooses reuse or a new assessment and persists its revision, parent and frozen context."},
  {file:"persistence.py",scope:"assessment_facts_digest",requirement_ref:"R6",
    relationship:"Defines which stable facts count as a change when determining whether an assessment needs a new revision."},
  {file:"persistence.py",scope:"ExternalSnapshotTools.collect",requirement_ref:"R6",
    relationship:"Reads the frozen context for the requested assessment revision."},
  {file:"workflow.py",scope:"DisputeService.reevaluate",requirement_ref:"R6",
    relationship:"Resolves the parent and scopes the explicit reevaluation request."},
  {file:"commercial.py",scope:"_coverage_units",requirement_ref:"R3",
    relationship:"Determines which events and coverage facts support the claim-scoped usage measurement."},
];

/** 纯函数只接受固定上下文上的覆写。导航发布默认输入，业务规律和实验结果另由原件提供。 */
function commercialPlanningView(): Json {
  const fixture = capabilityContract.fixture as Json;
  const inputs = capabilityContract.inputs as Json[];
  const defaults = Object.fromEntries(inputs.map(input => {
    let value: unknown = fixture.context;
    for (const key of String(input.name).split(".")) value = (value as Json)[key];
    return [String(input.name), value];
  }));
  return { ...structuredClone(capabilityContract),
    observation_scope: "Calls commercial_decision on one frozen context. Observes eligibility and reasons within that pure evaluator.",
    does_not_observe: ["IntegrationStore.admit or Job identity", "retry, reevaluation, queue or delivery transitions", "how a changed upstream caller constructs or refreshes the context"],
    input_semantics: { mode: "OVERRIDES_ON_TWO_INDEPENDENT_FROZEN_FIXTURE_COPIES",
      omitted_fields: "Retain fixture defaults; do not resubmit all defaults as if they were required inputs.",
      experimental_control: "Provide at least one same input field in both groups with different values to test a concrete business relation. A baseline/candidate forecast is not the main/control input distinction.",
      default_values_are: "Inputs only, never observed results or a suggested passing test." },
    fixture: { id: fixture.id, sha256: fixture.sha256, defaults, meaning: "SYNTHETIC_INPUT_ONLY_NOT_AN_EXPECTED_RESULT" },
  };
}

/** 只有登记的纯函数夹具本身使用相同账期，且无任何独立账期覆写，才标记缺口。 */
function fixedNativePeriod() {
  const {context}=capabilityContract.fixture as {context:Json};
  const invoice=context.invoice_period as Json|undefined, source=context.commercial_source as Json|undefined;
  const link=source?.invoice_link as Json|undefined,coverage=source?.coverage as Json|undefined;
  const reconciliation=coverage?.reconciliation as Json|undefined;
  const anchors=[["native_period_start","from_datetime"],["native_period_end","to_datetime"]] as const;
  const samePeriod=anchors.every(([key,field])=>{
    const instant=invoice?.[field];
    return typeof instant==="string"&&Number.isFinite(Date.parse(instant))&&link?.[key]===instant&&reconciliation?.[key]===instant;
  });
  const paths=anchors.flatMap(([key,field])=>["invoice_period."+field,"commercial_source.invoice_link."+key,
    "commercial_source.coverage.reconciliation."+key]);
  const editable=(capabilityContract.inputs as Json[]).some(input=>paths.some(path=>{
    const name=String(input.name);
    return name===path||name.startsWith(path+".")||path.startsWith(name+".");
  }));
  return samePeriod&&!editable;
}

/** 首个已安装规划包。客服相关的工具可见范围、测量定义以及编译函数集中登记。 */
export const saasSupportPlanning = new PlanningCapabilityRegistry([
  {
    contract: capabilityContract,
    sourceScope: "FROZEN_ENTRYPOINT_MODULE",
    legacyDefault: true,
    verifyInstalledSource() {
      const entrypoint = capabilityContract.entrypoint as { path: string };
      const source = readFileSync(new URL(entrypoint.path, root), "utf8");
      requireThat(sha(source) === capabilityContract.source_sha256, "CAPABILITY_SOURCE_DRIFT");
    },
    describeObservation() {
      return { observation_scope: "Calls the frozen commercial_decision module with a supplied context; cannot observe upstream caller, Job admission or queue transitions." };
    },
    describeSourceImpact(structure,bundle){
      const guard=invoiceKindMembershipImpact(structure,bundle)??contractBooleanGuardImpact(structure,bundle)??
        reconciliationGuardImpact(structure,bundle)??coverageStatusMembershipImpact(structure,bundle)??
        paymentStatusMembershipImpact(structure,bundle)??paymentTimeBoundaryImpact(structure,bundle)??paymentAmountComparisonPreservation(structure,bundle);
      if(guard)return guard;
      const period=usageZeroPeriodGuardImpact(structure);
      if(period)return {...period,...(fixedNativePeriod()?{known_contrast_limit:{kind:"INPUT_FIELD_MISSING",
        input_name:"commercial_source.coverage.reconciliation.native_period_start",
        proof:"The installed pure fixture has the same invoice, binding and reconciled periods, with no accepted override for these period coordinates."}}:{})};
      const impact=usageClaimEndpointImpact(structure);
      if(!impact)return;
      const name="commercial_source.coverage.expected_events",inputs=capabilityContract.inputs as Json[];
      const context=(capabilityContract.fixture as {context:{commercial_source:{coverage:{expected_events:unknown[]}}}}).context;
      const fixedEmpty=context.commercial_source.coverage.expected_events.length===0&&
        !inputs.some(input=>String(input.name)===name||String(input.name).startsWith(name+".")||name.startsWith(String(input.name)+"."));
      return {...impact,...(fixedEmpty?{known_contrast_limit:{kind:"INPUT_FIELD_MISSING",input_name:name,
        proof:"The installed pure fixture has zero events and no override for the event list or its timestamps."}}:{})};
    },
    planningView: commercialPlanningView,
    assessCompiledReachability: assessCommercialFixtureReachability,
    compileDraft(bundle, proposal, confirmation) {
      return compilePlanDraft(bundle, proposal, capabilityContract, confirmation,commercialBaselineReview);
    },
  },
  {
    contract: phaseContract,
    sourceScope: "DECLARED_PHASE_RELATION",
    // PhaseExecution.run_case → project_case。字段的测量时点由最后一个取值动作决定。
    // retry_reused 读取的是 reevaluate 之前的 retry，不能代表 J2 已存在后的原键重放。
    observationStages: {
      initial_eligibility: "observe.j1",
      retry_reused: "retry",
      new_job_created: "reevaluate",
      final_eligibility: "observe.j2",
      old_context_unchanged: "observe.old",
    },
    describeRuleNavigation(structure) {
      // 先核对确切模块，再用 AST 的变化范围匹配登记职责。这里只向模型给出查证方向，
      // 不展开未读原件，也不限制其它适用规则或推断候选已破坏对应行为。
      const responsibilities=ruleResponsibilities.filter(row=>integrationPath+row.file===structure.path);
      if(!responsibilities.length)return [];
      const source=comparedSource(structure);
      if(!source)return [];
      const scopes=new Set([...source.base,...source.head].flatMap(row=>
        typeof row.scope==="string"&&Array.isArray(row.changed_lines)&&row.changed_lines.length>0?[row.scope]:[]));
      return responsibilities.filter(row=>scopes.has(row.scope))
        .map(({scope,requirement_ref,relationship})=>({scope,requirement_ref,relationship}));
    },
    describeSourceImpact(structure){
      const period=usageZeroPeriodGuardImpact(structure);
      if(period) {
        // 申请窗口内可为零，受控原生账期的目标聚合量仍为正。用两个固定工况不能隔离零聚合的分支。
        const profiles=phaseUsageInputsView().profiles as Json[];
        const positive=profiles.length>0&&profiles.every(profile=>Number(profile.native_period_units_target_after_delivery)>0);
        return {...period,...(positive?{known_contrast_limit:{kind:"INPUT_VALUE_UNSUPPORTED",input_name:"case",
          required_value:"zero_native_usage_period_mismatch",
          proof:"Both registered cases target nonzero native-period usage before the SEALED result. Zero claim-window usage is a different measurement."}}:{})};
      }
      const impact=usageClaimEndpointImpact(structure);
      if(!impact)return usageCoverageReturnImpact(structure);
      const inputs=phaseUsageInputsView(),profiles=inputs.profiles as Json[];
      const renew=impact.required_contrast==="EVENT_OCCURRED_AT_RENEWAL";
      const endpoint=renew?0:(inputs.shared as Json).claim_offset_seconds_from_billing_start;
      const noEquality=profiles.length>0&&Number.isSafeInteger(endpoint)&&profiles.every(row=>
        Number.isSafeInteger(row.selected_event_offset_seconds_from_billing_start)&&row.selected_event_offset_seconds_from_billing_start!==endpoint);
      return {...impact,...(noEquality?{known_contrast_limit:{kind:"INPUT_VALUE_UNSUPPORTED",input_name:"case",
        required_value:renew?"event_at_renewal":"event_at_original_claim",
        proof:"None of the installed event offsets equals the changed endpoint."}}:{})};
    },
    verifyInstalledSource() {
      for (const [path, expected] of Object.entries(phaseContract.source_files as Json)) {
        requireThat(sha(readFileSync(new URL(path, root), "utf8")) === expected, "PHASE_CAPABILITY_SOURCE_DRIFT");
      }
      observationDefinitionView(phaseContract);
    },
    describeObservation() {
      return {
        observation_scope: "Observes registered before/after Job, retry and context relationships through the fixed phase runner; not an arbitrary scenario runner.",
        observation_definition: observationDefinitionView(phaseContract),
        fixture_inputs: phaseUsageInputsView(),
        invocation_profiles: { target: structuredClone(invocationPolicy.target), profiles: structuredClone(invocationPolicy.profiles),
          observation_profiles: structuredClone(invocationPolicy.observation_profiles),
          meaning: "Registered call assumptions, not expected outcomes. Exact caller source is required; inspect source_investigation before selecting." },
      };
    },
    planningView() {
      return { ...structuredClone(phaseContract), observation_definition: observationDefinitionView(phaseContract),
        fixture_inputs: phaseUsageInputsView() };
    },
    compileDraft: compilePhasePlan,
    bindAssertion: bindPhaseAssertion,
  },
  saasPostReevaluationPlanning,
]);
