import { validateConfirmation } from "./planning-confirmation.js";
import { allowedReviewActions, capabilityFirst, capabilityFirstPrompt, canUseReviewClosure, currentSelection, currentPlanReady, canReviewRetainedPlan, expandReviewModelBody, phasePlanReviewScope, reviewPrompt, reviewProposalError, reviewPlanBasis, reviewObservationBasis } from "./review-profile.js";
import { assessCapabilitySelection,assessDraftSourceContrast,completeSourceContrastGaps,selectionOptions } from "./capability-selection.js";
import {assessCapabilityGap} from "./capability-gap.js";
import { phaseAssertionPolicyDigest, validatePhaseAssertionPolicy } from "./phase-assertions.js";
import {assessPhaseFinding,phaseFindingPolicyDigest,validatePhaseFindingPolicy} from "./phase-finding.js";
import {mlQueueCapacityFindingPolicyDigest,mlQueueCapacityPreserved} from "./business-packs/ml-queue-capacity-finding.js";
import {mlLeaseSettlementPolicyDigest} from "./business-packs/ml-lease-settlement-evidence.js";
import {saasReevaluationAdmissionPolicyDigest} from "./business-packs/saas-reevaluation-admission-evidence.js";
import {isSaasAdmissionFollowupProfile,isSaasAdmissionProfile,isSaasPhaseResultReviewProfile,phaseResultRequestId,
  requireUnresolvedSaasModelCall,saasAdmissionRecoveryProfile,saasAdmissionReviewProfile,
  validatePhaseResultParent,validateSaasAdmissionFollowupPredecessor,
  type PhaseResultReviewBundle} from "./phase-result-source.js";
import {mlInvalidImageRecheckVerdict,saasR6RecheckVerdict,repairRecheckPrompt,repairRecheckDiagnosticPrompt,repairRecheckReadStatus,
  repairRecheckDiagnosticRequestId,isRepairRecheckDiagnostic,isSaasRepairRecheckResult,saasR6DiagnosticContextVersion,saasR6DiagnosticPrompt,
  saasFollowUpRecheckPrompt,
  type RepairRecheckReviewBundle} from "./repair-recheck-source.js";
import { assessReviewBasis } from "./review-planning.js";
import { buildEvidenceResponse, componentEvidencePrompt, evidenceProposalError, evidenceProfilePrompt, evidenceShapeHint,
  expandJobFollowupAnswer,expandLookupAnswer,nativeReplayResponseIssues, observedComponent, observedNativeReplay } from "./evidence-profile.js";
import { nativeReplayEvidencePrompt } from "./business-packs/saas-native-replay-evidence.js";
import { caseFollowupPrompt, caseMatrixPrompt, replayCaseFollowup, replayCaseMatrixProfile, replayCaseProfile, replayCasePrompt } from "./business-packs/saas-replay-case-evidence.js";
import { jobGapProfile, jobGapPrompt } from "./business-packs/saas-replay-job-gap.js";
import { isJobFollowupKind,keyProbeKind,lookupComponentKind,nativeJobGapKind } from "@egap/contracts";
import {componentSystemPrompt,isLookupProfile,lookupControlProfile,lookupIssues,lookupShapeHint} from "./business-packs/saas-lookup-component.js";
import {jobFollowupProfile,jobFollowupPrompt} from "./business-packs/saas-job-followup.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { parseReviewDecisionProposal, reviewDecisionProposalSchema, reviewRequestSchema, reviewTaskSchema, DecisionProposalError, decisionProposalSchema, parseDecisionProposal, type DecisionProposal, parseEvidenceReviewInput, parseComponentEvidenceReviewInput, parseNativeReplayEvidenceReviewInput, parseEvidenceDecisionProposal, evidenceDecisionProposalSchema } from "@egap/contracts";
import { Store, type RunRow } from "./store.js";
import { contextRef, contextView, evidenceRefs, finalEligibility, groundedRequirements, modelBodySchema, modelShapeHint } from "./context.js";
import {verifiedReadReceipt} from "./working-evidence.js";
import {componentReadRecovery,componentRecoveryBudget,recoverableReadBlock,recoverComponentRead} from "./component-read-recovery.js";
import {forecastProfile,forecastCatalogProfile,forecastPolicyPrompt,buildForecastTask,assessForecastFollowup} from "./business-packs/saas-forecast-followup.js";
import {baselineHistoryProfile,buildBaselineHistoryTask} from "./business-packs/saas-baseline-history.js";
import {buildKeyProbeTask,keyProbeProfile} from "./business-packs/saas-key-probe.js";
import {httpReplayKind} from "@egap/contracts";
import {assessHttpChoice,buildHttpReplayTask,httpReplayProfile,httpReplayPrompt,observedHttpReplay} from "./business-packs/saas-http-replay.js";
import {evidenceIntake} from "./registered-evidence-intake.js";
import {parseForecastReviewInput} from "@egap/contracts";
import {materialReadWindows,readWindowGaps} from "./read-windows.js";
import {singlePlanningPrerequisite} from "./investigation-reading.js";
import { boundPlanCloseContextVersion, phaseResultContextVersion, projectBoundPlanCloseContext, projectDecisionPrompt,
  projectPhaseResultContext, projectRepairRecheckContext, repairRecheckContextVersion, scopedFindingContextVersion,
  saasAdmissionClosureContextVersion,saasAdmissionFindingContextVersion,projectInvestigationContext,investigationContextVersion,
  projectCapabilityChoiceContext,capabilityChoiceContextVersion,projectPurePlanContext,purePlanContextVersion } from "./decision-prompt.js";
import {runtimeActionName,modelActionEncoding} from "./model-action-names.js";
import {observationDefinitionDigest} from "./observation-definitions.js";
import { phaseUsageFixtureDigest } from "./business-packs/saas-support-phase-fixtures.js";
import { commercialBaselineReviewDigest } from "./business-packs/saas-support-contracts.js";
import { commercialContrastPolicyDigest } from "./business-packs/saas-commercial-assertions.js";
import { admissionEffectPolicyDigest, validateAdmissionEffectPolicy } from "./business-packs/saas-support-admission-effect.js";
import { freshSubmitPolicyDigest } from "./invocation-relevance.js";
import { ProjectReviewAdmission } from "./registered-review.js";
import { invokeLocalModel, validateModelConfig, ModelInvocationError, type ModelTransportObservation } from "./model.js";
import {cancelReservedModels,ModelDispatchPreparation,type PreparationFailure} from "./model-dispatch.js";
import { assessCheckQuality } from "./check-quality.js";
import { assessCheckBinding } from "./check-binding.js";
import { capabilityContract, capabilityContractDigest, phaseContract, planningForProduct, planningForBundle,
  validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import { canonical, digest, requireThat, RuntimeError, sha, validateBundle,
  type Json, type Limits, type ReleaseBundle, type RuntimeConfig, type RunState, type RuntimeProposal,type ReviewRepairAction } from "./types.js";

interface CallRow {
  id: string; run_id: string; command_id: string; basis: number; status: string; context_ref: string;
  request: Json; request_text: string | null; proposal: RuntimeProposal | null; applied: boolean; deadline: Date | null;
  transport_observation: ModelTransportObservation | null;
}
type CallSnapshot = CallRow & { run_status: RunState["status"] };
type BoundOriginalOrigin = "PHASE_RESULT_INTAKE" | "REPAIR_RECHECK_INTAKE";
/** 把同一版提示词用于实际调用和运行身份的摘要，避免恢复时换用别的审查协议。 */
function replayReviewPrompt(profile: string) {
  if (profile===jobFollowupProfile) return jobFollowupPrompt;
  if (profile === jobGapProfile) return jobGapPrompt;
  if (profile === replayCaseMatrixProfile) return caseMatrixPrompt;
  if (profile === replayCaseFollowup) return caseFollowupPrompt;
  return profile === replayCaseProfile ? replayCasePrompt : nativeReplayEvidencePrompt;
}
type DecisionCommand = { command_id:string; based_on_decision_revision:number };
type IntakeRead = {
  proposal_id:string;candidate_epoch:number;action_kind:"READ";
  payload:{material_ref:string;start_line:number;end_line:number};
} & ({origin:BoundOriginalOrigin} | ({origin:"BASELINE_HISTORY_INTAKE"|"MATCHED_KEY_PROBE_INTAKE"|"MATCHED_HTTP_ORIGINAL"} & DecisionCommand) |
  ({origin:"PLANNING_PREREQUISITE"; window_ref:string; focus:string} & DecisionCommand));
interface OperationRow { id: string; proposal: RuntimeProposal|IntakeRead; status: string; result: Json | null }
// 准备阶段只查权限，允许崩溃后有界重领。写入 DISPATCHED 后只能等回执或按原 ID 对账。
const maxReadPreparations=3;
type ReadPreparation={id:string;token:string;epoch:number};

/** 丢弃的原件只留给私有审计。兼容历史行，工作台和 Graph 都只收到原因与摘要。 */
function visibleReceipt(result:Json|null):Json|null {
  if(!result||!Object.hasOwn(result,"discarded_receipt"))return result;
  return {status:result.status,error_code:result.error_code,discarded_receipt_sha256:digest(result.discarded_receipt)};
}

/** 权限失效不抹掉 Provider 已报告的消耗；非法或缺失计数保留 null，不能记成零。 */
function observedLocalUsage(raw:string):Json|null {
  try {
    const receipt=JSON.parse(raw) as Json;
    if(!receipt||typeof receipt!=="object"||Array.isArray(receipt))return null;
    const count=(key:string)=>Number.isSafeInteger(receipt[key])&&Number(receipt[key])>=0 ? receipt[key] : null;
    return {prompt_tokens:count("prompt_eval_count"),output_tokens:count("eval_count"),cost:null,cost_basis:"LOCAL_NO_PROVIDER_BILL"};
  } catch {return null;}
}

/**
 * Python LangGraph → HTTP RuntimePort → 本服务 → Store/PostgreSQL → 本地 ModelPort。
 * V0.1 只授权受控读取与计划。所有模型文字仍是提案，不进入业务证据或覆盖。
 * 以 run 行锁串行准入；独立 event_seq 和 decision_basis_revision 避免记账使提案自我过期。
 */
export class Runtime {
  readonly store: Store;
  readonly configDigest: string;
  readonly identities: Json;
  private readonly project: ProjectReviewAdmission | undefined;
  constructor(readonly config: RuntimeConfig) {
    validateModelConfig(config.model);
    const githubResult = config.githubPhaseResultBinding;
    requireThat(githubResult === undefined || config.registeredProject?.repository.kind === "GITHUB_PULL_REQUEST" &&
      config.registeredRunFence && config.phaseResultSource?.identity.binding_digest === githubResult,
    "GITHUB_PHASE_RESULT_REQUIRES_CURRENT_REVIEW_FENCE", 400);
    const githubRepair = config.githubRepairRecheckBinding;
    requireThat(githubRepair === undefined || githubResult === undefined &&
      config.registeredProject?.repository.kind === "GITHUB_PULL_REQUEST" &&
      config.registeredProject.product_id === "evid-support" && /^[a-f0-9]{64}$/.test(githubRepair) &&
      config.repairRecheckSource?.identity.binding_digest === githubRepair &&
      config.repairRecheckClosure === "SCOPED_NATIVE_QA_V1",
    "GITHUB_REPAIR_RECHECK_REQUIRES_SCOPED_ORIGINALS", 400);
    this.project = config.registeredProject ? new ProjectReviewAdmission(config.registeredProject, githubResult) : undefined;
    const productId = this.project?.profile.product_id;
    verifyCapabilitySource(productId);
    validatePhaseAssertionPolicy(phaseContract);
    validatePhaseFindingPolicy();
    validateAdmissionEffectPolicy();
    requireThat(config.reviewPlanningMode === undefined || ["CAPABILITY_FIRST","DIRECT_DRAFT"].includes(config.reviewPlanningMode),"INVALID_REVIEW_PLANNING_MODE",400);
    requireThat(config.planningPrerequisiteReads===undefined||config.planningPrerequisiteReads==="SINGLE_WINDOW_V1"&&
      config.reviewPlanningMode!=="DIRECT_DRAFT","INVALID_PLANNING_PREREQUISITE_READ_POLICY",400);
    requireThat(config.model.seed === undefined || Number.isSafeInteger(config.model.seed) && config.model.seed >= 0 && config.model.seed <= 2147483647, "INVALID_MODEL_SEED", 400);
    requireThat(!config.registeredRunFence || this.project, "REGISTERED_RUN_FENCE_REQUIRES_PROJECT", 400);
    requireThat(config.phaseResultIntake===undefined||config.phaseResultSource&&
      ["BOUND_ORIGINALS_V1","BOUND_ORIGINALS_AND_RULE_V1"].includes(config.phaseResultIntake),
      "PHASE_INTAKE_REQUIRES_CURRENT_RESULT_SOURCE",400);
    requireThat(config.phaseResultClosure===undefined||
      ["NATIVE_LEASE_PRESERVATION_V1","NATIVE_QUEUE_CAPACITY_PRESERVATION_V1"].includes(config.phaseResultClosure)&&
      config.phaseResultIntake==="BOUND_ORIGINALS_AND_RULE_V1","PHASE_CLOSURE_REQUIRES_ORIGINALS_AND_RULE",400);
    requireThat(config.repairRecheckIntake===undefined||config.repairRecheckIntake==="BOUND_ORIGINALS_V1"&&config.repairRecheckSource,
      "REPAIR_RECHECK_INTAKE_REQUIRES_SOURCE",400);
    requireThat(config.repairRecheckClosure===undefined||config.repairRecheckClosure==="SCOPED_NATIVE_QA_V1"&&
      config.repairRecheckIntake==="BOUND_ORIGINALS_V1","REPAIR_RECHECK_CLOSURE_REQUIRES_INTAKE",400);
    requireThat(!config.componentEvidenceReview || !this.project && config.evidenceReadPort && config.assertEvidenceDispatchAllowed &&
      /^[a-f0-9-]{36}$/.test(config.componentEvidenceReview.runId) && /^[a-f0-9]{64}$/.test(config.componentEvidenceReview.inputSha256),
      "COMPONENT_EVIDENCE_REVIEW_REQUIRES_BOUND_READER",400);
    requireThat(!config.nativeReplayEvidenceReview || !this.project && !config.componentEvidenceReview &&
      config.evidenceReadPort && config.assertEvidenceDispatchAllowed &&
      /^[a-f0-9-]{36}$/.test(config.nativeReplayEvidenceReview.runId) && /^[a-f0-9]{64}$/.test(config.nativeReplayEvidenceReview.inputSha256),
      "NATIVE_REPLAY_EVIDENCE_REQUIRES_BOUND_READER",400);
    requireThat(config.componentReadReceiptRecovery===undefined || config.componentReadReceiptRecovery===componentReadRecovery &&
      config.componentEvidenceReview && (isLookupProfile(config.plannerPrompt)||config.plannerPrompt===keyProbeProfile||config.plannerPrompt===httpReplayProfile) && config.evidenceReadPort?.lookupReceipt &&
      config.assertEvidenceDispatchAllowed,"READ_RECOVERY_REQUIRES_BOUND_COMPONENT_READER",400);
    requireThat(![keyProbeProfile,httpReplayProfile].includes(config.plannerPrompt)||config.componentReadReceiptRecovery===componentReadRecovery,
      "MATCHED_KEY_PROBE_REQUIRES_RECOVERABLE_READER",400);
    this.store = new Store(config.databaseUrl);
    requireThat(!config.forecastEvidenceReview || !this.project&&!config.componentEvidenceReview&&!config.nativeReplayEvidenceReview&&
      [forecastProfile,forecastCatalogProfile,baselineHistoryProfile].includes(config.plannerPrompt??"")&&config.assertEvidenceDispatchAllowed&&config.evidenceReadPort?.lookupReceipt&&
      /^[a-f0-9-]{36}$/.test(config.forecastEvidenceReview.runId)&&/^[a-f0-9]{64}$/.test(config.forecastEvidenceReview.inputSha256),
      "FORECAST_REVIEW_REQUIRES_BOUND_READER",400);
    const modules = Object.fromEntries(["runtime.js", "store.js", "context.js", "model.js", "model-dispatch.js", "server.js", "types.js", "product-authority.js", "source-authority.js", "upstream-inputs.js", "planning-confirmation.js", "check-quality.js", "check-binding.js", "capability-authority.js",
      "evidence-profile.js", "review-profile.js", "review-planning.js", "phase-planning.js", "phase-assertions.js", "plan-semantics.js", "capability-selection.js", "source-investigation.js", "read-windows.js", "investigation-reading.js", "phase-result-source.js", "paired-inputs.js", "../../contracts/dist/review-request.js", "../../contracts/dist/review-decision.js", "../../contracts/dist/evidence-review.js", "../../contracts/dist/verify.js"].map(path => [path, sha(readFileSync(new URL(path, import.meta.url), "utf8"))]));
    modules["invocation-relevance.js"]=sha(readFileSync(new URL("invocation-relevance.js",import.meta.url),"utf8"));
    modules["structure-context.js"]=sha(readFileSync(new URL("structure-context.js",import.meta.url),"utf8"));
    modules["capability-gap.js"]=sha(readFileSync(new URL("capability-gap.js",import.meta.url),"utf8"));
    modules["working-evidence.js"]=sha(readFileSync(new URL("working-evidence.js",import.meta.url),"utf8"));
    if(config.forecastEvidenceReview)
      modules["business-packs/saas-forecast-followup.js"]=sha(readFileSync(new URL("business-packs/saas-forecast-followup.js",import.meta.url),"utf8"));
    if(evidenceIntake(config.plannerPrompt))
      modules["registered-evidence-intake.js"]=sha(readFileSync(new URL("registered-evidence-intake.js",import.meta.url),"utf8"));
    if(config.plannerPrompt===httpReplayProfile)
      modules["business-packs/saas-http-replay.js"]=sha(readFileSync(new URL("business-packs/saas-http-replay.js",import.meta.url),"utf8"));
    if(config.plannerPrompt===keyProbeProfile||config.plannerPrompt===httpReplayProfile)
      modules["business-packs/saas-key-probe.js"]=sha(readFileSync(new URL("business-packs/saas-key-probe.js",import.meta.url),"utf8"));
    if(config.plannerPrompt===baselineHistoryProfile)
      modules["business-packs/saas-baseline-history.js"]=sha(readFileSync(new URL("business-packs/saas-baseline-history.js",import.meta.url),"utf8"));
    if(config.componentReadReceiptRecovery||config.forecastEvidenceReview)
      modules["component-read-recovery.js"]=sha(readFileSync(new URL("component-read-recovery.js",import.meta.url),"utf8"));
    modules["decision-prompt.js"]=sha(readFileSync(new URL("decision-prompt.js",import.meta.url),"utf8"));
    modules["phase-finding.js"]=sha(readFileSync(new URL("phase-finding.js",import.meta.url),"utf8"));
    if(config.phaseResultClosure==="NATIVE_QUEUE_CAPACITY_PRESERVATION_V1")
      modules["business-packs/ml-queue-capacity-finding.js"]=sha(readFileSync(new URL("business-packs/ml-queue-capacity-finding.js",import.meta.url),"utf8"));
    modules["repair-recheck-source.js"]=sha(readFileSync(new URL("repair-recheck-source.js",import.meta.url),"utf8"));
    modules["model-action-names.js"]=sha(readFileSync(new URL("model-action-names.js",import.meta.url),"utf8"));
    modules["observation-definitions.js"]=sha(readFileSync(new URL("observation-definitions.js",import.meta.url),"utf8"));
    for (const path of ["planning-capability-registry.js", "profiled-phase-planning.js",
      "business-packs/saas-support-contracts.js", "business-packs/saas-support-planning.js",
      "source-structure-sides.js", "business-packs/saas-usage-source-impact.js", "business-packs/saas-commercial-source-impact.js",
      "business-packs/saas-commercial-fixture-reachability.js",
      "business-packs/saas-commercial-assertions.js", "business-packs/saas-commercial-decimal.js",
      "business-packs/saas-post-reevaluation-planning.js",
      "business-packs/saas-native-replay-evidence.js",
      "business-packs/saas-replay-case-evidence.js",
      "business-packs/saas-replay-job-gap.js",
      "business-packs/saas-support-phase-fixtures.js", "business-packs/saas-reevaluation-admission-evidence.js",
      "business-packs/saas-support-admission-effect.js", "business-packs/ml-inference-planning.js",
      "business-packs/ml-lease-recovery-finding.js", "business-packs/ml-lease-settlement-evidence.js",
      "business-packs/ml-invalid-image-finding.js",
      "registered-review.js", "business-pack-installation.js", "../../contracts/dist/review-task.js"]) {
      modules[path] = sha(readFileSync(new URL(path, import.meta.url), "utf8"));
    }
    this.identities = { runtime_build_sha256: digest(modules), module_sha256: modules,
      planner_prompt_sha256: sha(config.plannerPrompt), action_schema_sha256: digest(decisionProposalSchema), evidence_action_schema_sha256: digest(evidenceDecisionProposalSchema),
      review_planning_mode: config.reviewPlanningMode ?? "CAPABILITY_FIRST",
      review_prompt_projection:config.reviewPlanningMode==="DIRECT_DRAFT" ? "FULL_POLICY" : "ACTION_SCOPED_V1_WITH_FULL_FALLBACK",
      bound_plan_close_context: config.reviewPlanningMode === "DIRECT_DRAFT" ? null : boundPlanCloseContextVersion,
      investigation_context: config.reviewPlanningMode === "DIRECT_DRAFT" ? null : investigationContextVersion,
      capability_choice_context: config.reviewPlanningMode === "DIRECT_DRAFT" ? null : capabilityChoiceContextVersion,
      pure_plan_context: config.reviewPlanningMode === "DIRECT_DRAFT" ? null : purePlanContextVersion,
      ...(config.planningPrerequisiteReads?{planning_prerequisite_reads:config.planningPrerequisiteReads}:{}),
      model_action_encoding:config.reviewPlanningMode==="DIRECT_DRAFT"?null:modelActionEncoding,
      model_server_profile_sha256:config.model.serverProfileDigest??null,
      review_prompt_sha256: sha(config.reviewPlanningMode === "DIRECT_DRAFT" ? reviewPrompt : capabilityFirstPrompt), review_action_schema_sha256: digest(reviewDecisionProposalSchema), review_request_schema_sha256: digest(reviewRequestSchema),
      evidence_prompt_sha256: sha(config.plannerPrompt===httpReplayProfile?httpReplayPrompt:evidenceIntake(config.plannerPrompt)?config.plannerPrompt:
        config.forecastEvidenceReview?forecastPolicyPrompt(config.plannerPrompt!):config.nativeReplayEvidenceReview ? replayReviewPrompt(config.plannerPrompt) :
        config.componentEvidenceReview ? (isLookupProfile(config.plannerPrompt) ?
          componentSystemPrompt(config.plannerPrompt,componentEvidencePrompt)+"\n"+lookupShapeHint : componentEvidencePrompt) : evidenceProfilePrompt),
      evidence_read_transport: config.forecastEvidenceReview?(config.plannerPrompt===baselineHistoryProfile?"MCP_BASELINE_HISTORY":"MCP_PLAN_FORECAST"):config.nativeReplayEvidenceReview ? (config.plannerPrompt===jobFollowupProfile ? "MCP_JOB_FOLLOWUP" : config.plannerPrompt === jobGapProfile ? "MCP_NATIVE_JOB_GAP" : "MCP_NATIVE_REPLAY_RESULT") :
        config.plannerPrompt===httpReplayProfile?"MCP_HTTP_REPLAY":config.plannerPrompt===keyProbeProfile?"MCP_KEY_PROBE":config.componentEvidenceReview ? "MCP_COMPONENT_RESULT" : config.evidenceReadPort ? "MCP_ARCHIVE" : "PINNED_MEMORY",
      ...(config.componentEvidenceReview ? {component_evidence_review: config.componentEvidenceReview} : {}),
      ...(config.forecastEvidenceReview?{forecast_evidence_review:config.forecastEvidenceReview}:{}),
      ...(config.componentReadReceiptRecovery ? {component_read_receipt_recovery:config.componentReadReceiptRecovery} : {}),
      ...(config.nativeReplayEvidenceReview ? {native_replay_evidence_review: config.nativeReplayEvidenceReview} : {}),
      evidence_dispatch_fence: Boolean(config.assertEvidenceDispatchAllowed),
      phase_result_source:config.phaseResultSource?.identity ?? null,
      phase_result_read_transport:config.phaseResultSource ? "MCP_PHASE_RESULT" : null,
      ...(config.phaseResultIntake?{phase_result_intake:config.phaseResultIntake,phase_result_context:phaseResultContextVersion,
        scoped_finding_context:scopedFindingContextVersion,scoped_saas_admission_context:saasAdmissionFindingContextVersion,
        scoped_saas_admission_closure_context:saasAdmissionClosureContextVersion}:{}),
      ...(config.phaseResultClosure?{phase_result_closure:config.phaseResultClosure}:{}),
      ...(config.repairRecheckSource?{repair_recheck_source:config.repairRecheckSource.identity,
        repair_recheck_read_transport:"MCP_REPAIR_RECHECK",repair_recheck_prompt_sha256:sha(repairRecheckPrompt),
        repair_recheck_diagnostic_prompt_sha256:sha(repairRecheckDiagnosticPrompt)}:{}),
      ...(githubRepair?{github_repair_recheck_binding:githubRepair}:{}),
      ...(config.repairRecheckSource?.identity.protocol===6?{saas_r6_diagnostic_context:saasR6DiagnosticContextVersion,
        saas_r6_diagnostic_prompt_sha256:sha(saasR6DiagnosticPrompt)}:{}),
      ...(config.repairRecheckSource?.identity.protocol===7?{saas_r6_followup_prompt_sha256:sha(saasFollowUpRecheckPrompt)}:{}),
      ...(config.repairRecheckIntake?{repair_recheck_intake:config.repairRecheckIntake,repair_recheck_context:repairRecheckContextVersion}:{}),
      ...(config.repairRecheckClosure?{repair_recheck_closure:config.repairRecheckClosure}:{}),
      capability_contract_sha256: capabilityContractDigest,
      commercial_baseline_review_sha256:commercialBaselineReviewDigest,
      commercial_contrast_policy_sha256:commercialContrastPolicyDigest,
      phase_contract_sha256: digest(phaseContract),
      planning_registry_sha256: planningForProduct(productId).identity,
      ...(this.project ? { registered_review_profile_sha256: this.project.profileDigest,
        review_task_schema_sha256: digest(reviewTaskSchema),
        ...(config.registeredRunFence ? { registered_run_fence: "ATOMIC_ADMISSION_DISPATCH_AND_EXECUTION_LEASE" } : {}) } : {}),
      // 测量说明虽无裁决权，也会影响 Agent 的选择；恢复必须绑定同一登记件，
      // 不能保持 JS 不变而悄悄切换源码摘录，再把不同上下文算成同一次实验。
      observation_definition_sha256:observationDefinitionDigest,
      phase_usage_fixture_sha256: phaseUsageFixtureDigest,
      phase_fresh_submit_sha256: freshSubmitPolicyDigest,
      phase_admission_effect_sha256: admissionEffectPolicyDigest,
      phase_assertion_policy_sha256: phaseAssertionPolicyDigest,
      phase_finding_policy_sha256:phaseFindingPolicyDigest,
      ...(config.phaseResultSource&&this.project?.profile.business_pack.revision==="local-queue-capacity.v1"?
        {ml_queue_capacity_finding_policy_sha256:mlQueueCapacityFindingPolicyDigest}:{}),
      ml_lease_settlement_policy_sha256:mlLeaseSettlementPolicyDigest,
      ...(isSaasAdmissionProfile(config.phaseResultSource?.identity.review_profile)?
        {saas_reevaluation_admission_policy_sha256:saasReevaluationAdmissionPolicyDigest}:{}),
      product_registry_sha256: sha(readFileSync(new URL("../../../config/external-products.v1.json", import.meta.url), "utf8")),
      source_registry_sha256: sha(readFileSync(new URL("../../../config/source-publications.v1.json", import.meta.url), "utf8")),
      additional_source_registries_sha256: Object.fromEntries(["phase-acceptance-publications.v1.json", "upstream-publications.v1.json", "upstream-review-request.v1.json"]
        .map(name => [name, sha(readFileSync(new URL("../../../config/" + name, import.meta.url), "utf8"))])),
      source_reader: config.sourceReader?.identity ?? null,
      planning_confirmation_sha256: config.planningConfirmation ? digest(config.planningConfirmation) : null,
      model_name: config.model.name, model_manifest_digest: config.model.digest };
    this.configDigest = digest({ identities: this.identities, model: config.model, prompt: config.plannerPrompt, schema: modelBodySchema(),
      wire_encoding: "PERSISTED_JSON_TEXT_V1_ACTION_BEFORE_PAYLOAD" });
  }
  async close(): Promise<void> { await this.store.close(); }
  /** 可信装配器 → Runtime 准入 → 同一 PostgreSQL 事务绑定输入、项目身份和配额。 */
  async acceptRun(input: unknown, token: string, limits: Limits = { model_calls: 6, reads: 4, no_progress: 2 },
    id: string = randomUUID(), registeredTask?: unknown,executionLease?:string): Promise<string> {
    const envelope = input as {task_mode?:string;scope?:string}|null;
    const bundle = envelope?.task_mode === "EVIDENCE_REVIEW" ? (envelope.scope === "LOCAL_COMPONENT_OBSERVATION"
      ? parseComponentEvidenceReviewInput(input) : envelope.scope==="LOCAL_PLAN_FORECAST_REVIEW"?parseForecastReviewInput(input): envelope.scope === "LOCAL_NATIVE_REPLAY_OBSERVATION"
        ? parseNativeReplayEvidenceReviewInput(input) : parseEvidenceReviewInput(input)) : validateBundle(input);
    if (this.config.githubPhaseResultBinding) {
      requireThat(bundle.task_mode === "RELEASE_VERIFICATION" && bundle.phase_result_source &&
        digest(bundle.phase_result_source) === this.config.githubPhaseResultBinding,
      "GITHUB_PHASE_RESULT_BINDING_MISMATCH", 409);
    }
    requireThat(Boolean(this.project) === (registeredTask !== undefined) &&
      (!this.project || bundle.task_mode === "RELEASE_VERIFICATION"), "REGISTERED_REVIEW_TASK_REQUIRED", 400);
    const task = this.project?.admit(bundle as ReleaseBundle, registeredTask);
    const scope = this.project?.scopeDigest ?? null;
    if(bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.phase_result_source) {
      requireThat(bundle.phase_result_source.review_run_id===id,"PHASE_RESULT_RUN_IDENTITY_MISMATCH",400);
      requireThat(this.config.reviewPlanningMode!=="DIRECT_DRAFT","PHASE_RESULT_REVIEW_MODE_REQUIRED",400);
    }
    const recheckSource = bundle.task_mode==="RELEASE_VERIFICATION"?bundle.repair_recheck_source:undefined;
    const githubRepair = this.config.githubRepairRecheckBinding;
    if(githubRepair) {
      // 绑定限于 GitHub 已登记的原生复验。后续候选还要在登记事务中核对直接前驱及原 Finding。
      requireThat((recheckSource?.schema_version===5||recheckSource?.schema_version===7)&&digest(recheckSource)===githubRepair,
        "GITHUB_REPAIR_RECHECK_BINDING_MISMATCH",409);
    }
    if(recheckSource) {
      requireThat(recheckSource.review_run_id===id&&(this.project?.profile.repository.kind==="LOCAL_REGISTERED_GIT"||githubRepair)&&
        this.config.reviewPlanningMode!=="DIRECT_DRAFT"&&(recheckSource.schema_version!==6||
          this.config.repairRecheckSource?.identity.protocol===6),"REPAIR_RECHECK_RUN_IDENTITY_MISMATCH",400);
    }
    if (bundle.task_mode === "RELEASE_VERIFICATION") {
      const declaredProduct = bundle.product_binding?.product_id;
      requireThat(bundle.product_binding?.schema_version!==2||this.project?.profile.repository.kind==="GITHUB_PULL_REQUEST",
        "GITHUB_PRODUCT_REQUIRES_REGISTERED_PROJECT",403);
      // 旧客服实验维护自己明确的本地校准入口。新增业务包统一绑定登记项目。
      requireThat(this.project || planningForProduct(declaredProduct) === planningForProduct(),
        "PRODUCT_REQUIRES_REGISTERED_PROJECT", 403);
      validatePlanningAuthority(bundle.planning_contracts,declaredProduct,bundle.catalog_commit);
    }
    await this.authorizeSources(bundle,id);
    requireThat(/^[0-9a-f-]{36}$/.test(id) && token.length >= 32, "INVALID_RUN_IDENTITY", 400);
    const bounds = { model_calls: 12, reads: 8, no_progress: 3 };
    if(this.config.plannerPrompt===httpReplayProfile)requireThat(bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_COMPONENT_OBSERVATION"&&
      limits.reads===1&&limits.model_calls>=1&&limits.model_calls<=2&&limits.no_progress<=2&&(limits.plan_repairs??0)===0,"HTTP_REPLAY_REVIEW_BUDGET_INVALID",400);
    const intake=evidenceIntake(this.config.plannerPrompt);
    if(intake)requireThat(bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope===intake.scope&&
      limits.model_calls===0&&limits.reads===1&&limits.no_progress===1&&(limits.plan_repairs??0)===0,intake.budgetError,400);
    for (const key of ["model_calls", "reads", "no_progress"] as const)
      requireThat(Number.isInteger(limits[key]) && limits[key] >= (intake&&key==="model_calls"?0:1) && limits[key] <= bounds[key], "INVALID_BUDGET", 400);
    const reviewMode = bundle.task_mode === "RELEASE_VERIFICATION" && bundle.schema_version === 2;
    const closeReserve = reviewMode ? 1 : 0;
    const repairs = bundle.task_mode === "EVIDENCE_REVIEW" ? 0 : limits.plan_repairs ?? Math.min(1, limits.model_calls - 1 - closeReserve);
    requireThat(Number.isInteger(repairs) && repairs >= 0 && repairs <= 2 && (intake?repairs===0:repairs < limits.model_calls - closeReserve), "INVALID_BUDGET", 400);
    limits = { ...limits, plan_repairs: repairs };
    const state: RunState = { run_id: id, status: "ACTIVE", candidate_epoch: 1, decision_basis_revision: 1,
      event_seq: 0, config_digest: this.configDigest, limits, model_calls_used: 0, reads_used: 0,
      no_progress: 0, hypotheses: [], read_receipts: [], latest_feedback: null, stop_reason: null, identities: this.identities };
    if (task && scope) {
      state.review_task = task;
      state.project_scope_sha256 = scope;
    }
    if (this.config.planningConfirmation) {
      requireThat(bundle.task_mode === "RELEASE_VERIFICATION", "PLANNING_CONFIRMATION_PROFILE_INVALID");
      state.planning_confirmation = validateConfirmation(bundle, this.config.planningConfirmation);
    }
    if (bundle.task_mode === "RELEASE_VERIFICATION" && bundle.schema_version === 2) {
      state.review_cycle = { directions: [], decisions_completed: 0, repair_calls_used:0, closure_calls_used: 0 };
      state.review_planning_mode = this.config.reviewPlanningMode ?? "CAPABILITY_FIRST";
    }
    await this.store.transaction(async c => {
      if (this.config.registeredRunFence && task && scope) {
        // 先锁外部当前修订，再锁 Run。登记回执和 Run 插入必须一起提交，撤销方才可精确清理。
        requireThat(executionLease&&await this.config.registeredRunFence.admit(c,id,scope,task,executionLease),
          "REGISTERED_REVIEW_NO_LONGER_CURRENT",409);
      }
      if (bundle.task_mode === "RELEASE_VERIFICATION" && bundle.review_request) {
        const request = bundle.review_request;
        // 项目范围进入锁和查重键，两个租户可使用相同的审查编号。历史本地任务保留原锁身份。
        const requestKey = scope ? digest({ scope, requester: request.requester_ref, request: request.request_id })
          : request.requester_ref + ":" + request.request_id;
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 726))", [requestKey]);
        const previous = await c.query<{ request: unknown; bundle_digest: string; review_task: unknown }>(`
          SELECT bundle->'review_request' AS request, bundle_digest, state->'review_task' AS review_task
          FROM verify_runtime.runs WHERE bundle->'review_request'->>'request_id'=$1
            AND bundle->'review_request'->>'requester_ref'=$2 AND bundle->'review_request'->>'revision'=$3
            AND (state->>'project_scope_sha256') IS NOT DISTINCT FROM $4::text
        `, [request.request_id, request.requester_ref, String(request.revision), scope]);
        requireThat(previous.rows.every(r => digest(r.request) === digest(request) && r.bundle_digest === digest(bundle) &&
          digest(r.review_task) === digest(task ?? null)), "REVIEW_REQUEST_REVISION_CONFLICT");
        if (request.predecessor_run_id) {
          const parent = await c.query<{ bundle:unknown;bundle_digest:string;review_task:unknown;status:string;stop_reason:string;state:RunState;
            profile:string;finding_ref:string;request: { request_id: string; requester_ref: string; revision: number } }>(
            `SELECT bundle,bundle_digest,bundle->'review_request' AS request,state->'review_task' AS review_task,state,
                    state->>'status' AS status,state->>'stop_reason' AS stop_reason,
                    state->'identities'->>'registered_review_profile_sha256' AS profile,
                    state->'review_cycle'->>'registered_finding_ref' AS finding_ref
             FROM verify_runtime.runs WHERE id=$1 AND (state->>'project_scope_sha256') IS NOT DISTINCT FROM $2::text`,
            [request.predecessor_run_id, scope]);
          const original = parent.rows[0],old = original?.request;
          const diagnostic=isRepairRecheckDiagnostic(bundle.repair_recheck_source?.schema_version)?bundle.repair_recheck_source:undefined;
          const phase=bundle.phase_result_source;
          const predecessorRequestId=old&&diagnostic?repairRecheckDiagnosticRequestId(old.request_id,diagnostic.permit_id):
            old&&phase?phaseResultRequestId(old.request_id,phase.permit_id,phase.review_profile):old?.request_id;
          requireThat(predecessorRequestId === request.request_id && old?.requester_ref === request.requester_ref && old.revision < request.revision,
            "REVIEW_PREDECESSOR_MISMATCH");
          if(phase) {
            requireThat(original?.bundle_digest===phase.parent_bundle_digest&&request.revision===old.revision+1,
              "PHASE_RESULT_PARENT_CHANGED");
            const scopedSaas=isSaasPhaseResultReviewProfile(phase.review_profile);
            const parentBundle=this.project||scopedSaas?validateBundle(original.bundle):undefined;
            if(this.project) {
              // 在子 Run 的登记事务中，复查已接受计划、项目版本和原仓库来源。
              requireThat(original.profile===this.project.profileDigest&&original.status==="PLANNED"&&
                original.stop_reason==="SCOPED_PLAN_ACCEPTED","REGISTERED_PHASE_RESULT_PARENT_NOT_ACCEPTED",409);
              const parentTask=this.project.admit(parentBundle!,original.review_task);
              requireThat(digest(parentTask.source)===digest(task?.source),"REGISTERED_PHASE_RESULT_SOURCE_CHANGED",409);
            } else if(scopedSaas) {
              // 旧本地校准以 STOPPED 保存草案。已登记项目只走上面的接受状态。
              requireThat(original.status==="STOPPED","PHASE_RESULT_SCOPED_LOCAL_PARENT_REQUIRED",409);
            }
            if(parentBundle)validatePhaseResultParent(parentBundle,bundle as PhaseResultReviewBundle);
            if(isSaasAdmissionFollowupProfile(phase.review_profile)) {
              requireThat(limits.model_calls===2&&(limits.plan_repairs??0)===0&&
                this.config.phaseResultIntake==="BOUND_ORIGINALS_AND_RULE_V1","PHASE_WORKER_ADMISSION_CLOSURE_BUDGET_INVALID",400);
              // 按项目范围、父请求和许可查 v1 原 Run，历史本地校准仍使用空范围。
              // Runtime 自己复核原件与终止状态。新 Run 的登记不重放原 UNKNOWN 调用。
              const previous=(await c.query<{bundle:unknown;bundle_digest:string;state:RunState}>(`
                SELECT bundle,bundle_digest,state FROM verify_runtime.runs
                WHERE bundle->'review_request'->>'request_id'=$1
                  AND bundle->'review_request'->>'requester_ref'=$2
                  AND bundle->'phase_result_source'->>'parent_run_id'=$3
                  AND (state->>'project_scope_sha256') IS NOT DISTINCT FROM $4::text LIMIT 2 FOR SHARE`,
              [phaseResultRequestId(old.request_id,phase.permit_id,saasAdmissionReviewProfile),
                old.requester_ref,phase.parent_run_id,scope])).rows;
              requireThat(previous.length===1,"PHASE_WORKER_ADMISSION_CLOSURE_HISTORY_REQUIRED",409);
              const history=previous[0]!,prior=validateBundle(history.bundle);
              const reason=this.config.githubPhaseResultBinding&&history.state.stop_reason==="MODEL_EXECUTION_UNCERTAIN" ?
                "MODEL_EXECUTION_UNCERTAIN" : "MODEL_RECONCILIATION_UNAVAILABLE";
              requireThat(digest(prior)===history.bundle_digest&&assessPhaseFinding(prior,history.state).basis?.independent_admission_witness,
                "PHASE_WORKER_ADMISSION_CLOSURE_ORIGINALS_REQUIRED",409);
              validateSaasAdmissionFollowupPredecessor(prior,history.state,bundle,reason);
              if(this.project) {
                // 原件逐项相等后，只为核验历史任务重建旧绑定。当前 Runtime 的准入仍固定新 Run。
                const priorProject=this.config.githubPhaseResultBinding ?
                  new ProjectReviewAdmission(this.project.profile,digest(prior.phase_result_source)) : this.project;
                requireThat(history.state.identities?.registered_review_profile_sha256===priorProject.profileDigest&&
                  digest(priorProject.admit(prior,history.state.review_task).source)===digest(task?.source),
                "PHASE_WORKER_ADMISSION_CLOSURE_PROJECT_CHANGED",409);
              }
              if(phase.review_profile===saasAdmissionRecoveryProfile) {
                requireThat(phase.recovery_call_id&&this.config.phaseResultSource?.identity.binding_digest===digest(phase),
                  "PHASE_WORKER_ADMISSION_RECOVERY_SOURCE_REQUIRED",403);
                await requireUnresolvedSaasModelCall(c,history.state.run_id,phase.recovery_call_id,reason);
              }
            }
          }
          if(bundle.repair_recheck_source) {
            const recheck=bundle.repair_recheck_source,prior=recheck.follow_up;
            let findingSource=original;
            if(prior) {
              // 已结算的直接前驱承接请求顺序。原业务义务由最初的 Finding 及其原 Run 决定。
              requireThat(original,"REPAIR_RECHECK_FOLLOWUP_PREDECESSOR_CHANGED",409);
              const previous=validateBundle(original.bundle),source=previous.repair_recheck_source;
              const proof=repairRecheckReadStatus(previous,original.state);
              requireThat(original.status==="STOPPED"&&original.profile===this.project?.profileDigest&&
                original.bundle_digest===prior.bundle_digest&&digest(previous)===prior.bundle_digest&&
                source&&isSaasRepairRecheckResult(source.schema_version)&&source.review_run_id===prior.review_run_id&&source.permit_id===prior.permit_id&&
                source.subject_digest===prior.subject_digest&&source.evidence_digest===prior.evidence_digest&&
                source.original_finding_run_id===recheck.original_finding_run_id&&source.original_bundle_digest===recheck.original_bundle_digest&&
                source.finding_ref===recheck.finding_ref&&source.requirement_ref===recheck.requirement_ref&&source.obligation_ref===recheck.obligation_ref&&
                digest(source.repair_input)===digest(prior.previous_repair_input)&&digest(source.candidate)===digest(recheck.repair_input)&&
                proof.status==="REPAIR_RECHECK_READ_COMPLETE"&&proof.business_verdict===saasR6RecheckVerdict.needsReview,
                "REPAIR_RECHECK_FOLLOWUP_PREDECESSOR_CHANGED",409);
              if(githubRepair&&this.project)requireThat(digest(this.project.admit(previous,original.review_task).source)===digest(task?.source),
                "GITHUB_REPAIR_RECHECK_FOLLOWUP_SOURCE_CHANGED",409);
              const unsettled=await c.query(`SELECT 1 FROM verify_runtime.calls WHERE run_id=$1 AND status IN ('RESERVED','QUEUED','DISPATCHED','UNKNOWN')
                UNION ALL SELECT 1 FROM verify_runtime.operations WHERE run_id=$1 AND status IN ('RESERVED','QUEUED','DISPATCHED','UNKNOWN') LIMIT 1`,[prior.review_run_id]);
              requireThat(!unsettled.rows.length,"REPAIR_RECHECK_FOLLOWUP_PREDECESSOR_UNSETTLED",409);
              findingSource=(await c.query<NonNullable<typeof original>>(`SELECT bundle,bundle_digest,state->>'status' AS status,
                state->'review_task' AS review_task,
                state->>'stop_reason' AS stop_reason,state->'identities'->>'registered_review_profile_sha256' AS profile,
                state->'review_cycle'->>'registered_finding_ref' AS finding_ref
                FROM verify_runtime.runs WHERE id=$1 AND (state->>'project_scope_sha256') IS NOT DISTINCT FROM $2::text`,
              [recheck.original_finding_run_id,scope])).rows[0];
            }
            requireThat(findingSource?.bundle_digest===recheck.original_bundle_digest&&findingSource.finding_ref===recheck.finding_ref&&
              findingSource.status==="STOPPED"&&findingSource.stop_reason==="SCOPED_FINDING_REGISTERED"&&findingSource.profile===this.project?.profileDigest&&
              request.revision===old.revision+1,"REPAIR_RECHECK_ORIGINAL_FINDING_MISMATCH",409);
            const parentBundle=validateBundle(findingSource.bundle),originalCandidate=parentBundle.product_binding?.candidate;
            if(githubRepair) {
              // 父 Finding 来自 App 已登记的结果审查。以原绑定恢复其任务，逐项匹配 PR 和目标提交。
              requireThat(findingSource&&this.project&&parentBundle.phase_result_source,
                "GITHUB_REPAIR_RECHECK_PARENT_SOURCE_REQUIRED",409);
              const originalProject=new ProjectReviewAdmission(this.project.profile,digest(parentBundle.phase_result_source));
              requireThat(digest(originalProject.admit(parentBundle,findingSource.review_task).source)===digest(task?.source),
                "GITHUB_REPAIR_RECHECK_PARENT_SOURCE_CHANGED",409);
            }
            const repairInput=prior?originalCandidate:recheck.repair_input;
            const finding=(await c.query<{ref:string;requirement_ref:string;obligation_ref:string;
              baseline_sha:string;candidate_sha:string}>(`SELECT result->'finding'->>'ref' AS ref,
                     result->'finding'->'basis'->>'requirement_ref' AS requirement_ref,
                     result->'finding'->'basis'->>'obligation_ref' AS obligation_ref,
                     result->'finding'->'basis'->>'baseline_sha' AS baseline_sha,
                     result->'finding'->'basis'->>'candidate_sha' AS candidate_sha
                FROM verify_runtime.operations
               WHERE run_id=$1 AND id=$2 AND status='COMPLETED' AND proposal->>'action_kind'='REPORT_FINDING'
                 AND result->>'status'='SCOPED_FINDING_REGISTERED_FOR_REVIEW'`,
              [recheck.original_finding_run_id,recheck.finding_ref.slice(8)])).rows[0];
            // 任务声明和旧 Run 标记均不能替代原 Finding 动作中的冻结业务义务。
            requireThat(finding?.ref===recheck.finding_ref&&finding.requirement_ref===recheck.requirement_ref&&
              finding.obligation_ref===recheck.obligation_ref&&finding.baseline_sha===recheck.baseline.commit&&
              repairInput&&finding.candidate_sha===repairInput.commit&&digest(parentBundle)===recheck.original_bundle_digest&&
              digest(parentBundle.product_binding?.baseline??null)===digest(recheck.baseline)&&
              digest(parentBundle.product_binding?.candidate??null)===digest(repairInput)&&
              digest(parentBundle.review_request?.requirements??null)===digest(request.requirements)&&
              digest(parentBundle.materials.filter(item=>item.kind==="REGISTERED_RULE_EXCERPT"))===
                digest(bundle.materials.filter(item=>item.kind==="REGISTERED_RULE_EXCERPT"))&&
              digest(parentBundle.catalog)===digest(bundle.catalog)&&
              digest(parentBundle.planning_contracts??null)===digest(bundle.planning_contracts??null),
              "REPAIR_RECHECK_ORIGINAL_SCOPE_CHANGED",409);
          }
        }
      }
      await c.query("INSERT INTO verify_runtime.runs(id,bundle,bundle_digest,state,token_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [id, bundle, digest(bundle), state, sha(token)]);
      const row = await this.store.lock(c, id);
      requireThat(digest(row.bundle) === digest(bundle) && row.token_hash === sha(token) && row.state.config_digest === this.configDigest &&
        canonical(row.state.limits) === canonical(limits) && digest(row.state.review_task ?? null) === digest(task ?? null) &&
        (row.state.project_scope_sha256 ?? null) === scope, "RUN_IDENTITY_CONFLICT");
    });
    return id;
  }
  /** 登记工作流的 HTTP 凭据与本次领取绑定，Run 主凭据继续用于恢复相同输入与预算。 */
  async authorize(runId: string, bearer: string): Promise<string|undefined> {
    requireThat(/^[0-9a-f-]{36}$/.test(runId), "RUN_NOT_FOUND", 404);
    let token=bearer,executionLease:string|undefined;
    if(this.config.registeredRunFence) {
      const parts=bearer.split(".");
      requireThat(parts.length===2&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(parts[1]!),"ACCESS_DENIED",403);
      [token,executionLease]=parts as [string,string];
    }
    const rows = await this.store.pool.query<{ token_hash: string; scope: string | null }>(
      "SELECT token_hash,state->>'project_scope_sha256' AS scope FROM verify_runtime.runs WHERE id=$1", [runId]);
    const row = rows.rows[0];
    this.assertProjectAccess(row?.scope);
    const expected = row?.token_hash;
    requireThat(expected && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(sha(token), "hex")), "ACCESS_DENIED", 403);
    if(executionLease)await this.store.transaction(c=>this.assertExecutionLease(c,runId,executionLease));
    return executionLease;
  }
  private assertProjectAccess(scope: string | null | undefined): void {
    requireThat((scope ?? null) === (this.project?.scopeDigest ?? null), "ACCESS_DENIED", 403);
  }
  private active(row: RunRow): void {
    requireThat(row.state.status === "ACTIVE", "RUN_NOT_ACTIVE");
    requireThat(row.state.config_digest === this.configDigest, "CONFIG_DRIFT");
  }
  private async assertExecutionLease(client:PoolClient,id:string,executionLease?:string):Promise<void> {
    const fence=this.config.registeredRunFence;
    if(fence)requireThat(executionLease&&await fence.leaseCurrent(client,id,this.project!.scopeDigest,executionLease),
      "REGISTERED_EXECUTION_LEASE_LOST",409);
  }
  /**
   * 调度行 → Runtime 行是固定顺序。候选取代取消 Run；仅领取者变化则拒绝旧请求，
   * 让新领取者恢复原预留、在途请求及已登记回执。
   */
  private async registeredReviewCurrent(client: PoolClient, id: string,executionLease?:string): Promise<boolean> {
    const fence=this.config.registeredRunFence;
    if(!fence)return true;
    if(!await fence.mayDispatch(client,id,this.project!.scopeDigest))return false;
    await this.assertExecutionLease(client,id,executionLease);
    return true;
  }
  /**
   * 外部调用已经发生。收件时先锁注册审查、再锁 Run，沿用派发顺序。
   * 换候选会撤销工作；仅换 Worker 则允许原回执落在同一 Run，由当前领取者继续处理。
   */
  private async lockForReceipt(client:PoolClient,id:string):Promise<RunRow> {
    const fence=this.config.registeredRunFence;
    const current=!fence||await fence.mayDispatch(client,id,this.project!.scopeDigest);
    const row=await this.store.lock(client,id);
    if(!current)await this.cancelActiveRun(client,row.state,"REGISTERED_REVIEW_SUPERSEDED");
    return row;
  }
  private nextCommand(state: RunState): string { return `decision:${state.decision_basis_revision}:${state.model_calls_used}`; }
  /** 上游原件的使用权限独立于 Run token；历史缓存、已读回执和模型上下文均不能绕过撤权。
   * 网络在事务外执行。授权与远端撤销不是分布式原子操作，按调用边界前后复核；
   * 不能撤回已经发送的字节，且本地管理员仍是信任根。
   */
  private async authorizeSources(bundle: RunRow["bundle"],id:string): Promise<Json[]> {
    const component = this.config.componentEvidenceReview;
    const nativeReplay = this.config.nativeReplayEvidenceReview;
    if(bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_PLAN_FORECAST_REVIEW"){
      const installed=this.config.forecastEvidenceReview;
      requireThat(installed?.runId===id&&installed.inputSha256===digest(bundle)&&this.config.assertEvidenceDispatchAllowed&&
        bundle.reviewed_policy.policy_id===this.config.plannerPrompt&&
        digest(this.config.plannerPrompt===baselineHistoryProfile?buildBaselineHistoryTask(JSON.parse(bundle.materials[0]!.content)):
          buildForecastTask(JSON.parse(bundle.materials[0]!.content),this.config.plannerPrompt))===installed.inputSha256,"FORECAST_REVIEW_SCOPE_DENIED",403);
      try {await this.config.assertEvidenceDispatchAllowed(id);} catch {throw new RuntimeError("SOURCE_FORECAST_UNAVAILABLE",503);}
      return [];
    }
    requireThat(!this.config.forecastEvidenceReview,"FORECAST_REVIEW_SCOPE_DENIED",403);
    if (bundle.task_mode === "EVIDENCE_REVIEW" && bundle.scope !== "LOCAL_ARCHIVED_EVIDENCE") {
      const native = bundle.scope === "LOCAL_NATIVE_REPLAY_OBSERVATION";
      const binding = native ? nativeReplay : component;
      // 每次读取投影或消耗模型预算前复核原件；运行中若原件失效，旧回执也不能作为本次依据。
      requireThat(binding?.runId === id && digest(bundle) === binding.inputSha256 && this.config.assertEvidenceDispatchAllowed,
        native ? "NATIVE_REPLAY_EVIDENCE_SCOPE_DENIED" : "COMPONENT_EVIDENCE_REVIEW_SCOPE_DENIED",403);
      if (native) requireThat((bundle.materials[0]?.kind === nativeJobGapKind) === (this.config.plannerPrompt === jobGapProfile) &&
        (bundle.reviewed_policy.policy_id === jobGapProfile) === (this.config.plannerPrompt === jobGapProfile) &&
        isJobFollowupKind(bundle.materials[0]?.kind)===(this.config.plannerPrompt===jobFollowupProfile) &&
        (bundle.reviewed_policy.policy_id===jobFollowupProfile)===(this.config.plannerPrompt===jobFollowupProfile),"NATIVE_REPLAY_EVIDENCE_SCOPE_DENIED",403);
      if (!native) requireThat((bundle.materials[0]?.kind===httpReplayKind)===(this.config.plannerPrompt===httpReplayProfile) &&
        (bundle.reviewed_policy.policy_id===httpReplayProfile)===(this.config.plannerPrompt===httpReplayProfile) &&
        (this.config.plannerPrompt!==httpReplayProfile||digest(buildHttpReplayTask(JSON.parse(bundle.materials[0]!.content)))===binding.inputSha256) &&
        (bundle.materials[0]?.kind===keyProbeKind)===(this.config.plannerPrompt===keyProbeProfile) &&
        (bundle.reviewed_policy.policy_id===keyProbeProfile)===(this.config.plannerPrompt===keyProbeProfile) &&
        (this.config.plannerPrompt!==keyProbeProfile || digest(buildKeyProbeTask(JSON.parse(bundle.materials[0]!.content)))===binding.inputSha256) &&
        (bundle.materials[0]?.kind===lookupComponentKind)===isLookupProfile(this.config.plannerPrompt) &&
        isLookupProfile(bundle.reviewed_policy.policy_id)===isLookupProfile(this.config.plannerPrompt) &&
        (!isLookupProfile(this.config.plannerPrompt) || bundle.reviewed_policy.policy_id===this.config.plannerPrompt),"COMPONENT_EVIDENCE_REVIEW_SCOPE_DENIED",403);
      try { await this.config.assertEvidenceDispatchAllowed(id); }
      catch { throw new RuntimeError(native ? "SOURCE_NATIVE_REPLAY_UNAVAILABLE" : "SOURCE_COMPONENT_EVIDENCE_UNAVAILABLE",503); }
      return [];
    }
    requireThat(!component,"COMPONENT_EVIDENCE_REVIEW_SCOPE_DENIED",403);
    requireThat(!nativeReplay,"NATIVE_REPLAY_EVIDENCE_SCOPE_DENIED",403);
    if (bundle.task_mode !== "RELEASE_VERIFICATION") return [];
    const receipts:Json[]=[];
    if(bundle.external_sources) {
      requireThat(this.config.sourceReader,"SOURCE_READER_REQUIRED",403);
      receipts.push(...await this.config.sourceReader.authorize(bundle));
    }
    if(bundle.phase_result_source) {
      requireThat(this.config.phaseResultSource,"PHASE_RESULT_SOURCE_PORT_REQUIRED",403);
      receipts.push(await this.config.phaseResultSource.authorize(bundle as PhaseResultReviewBundle));
    }
    if(bundle.repair_recheck_source) {
      requireThat(this.config.repairRecheckSource,"REPAIR_RECHECK_SOURCE_PORT_REQUIRED",403);
      try {receipts.push(await this.config.repairRecheckSource.authorize(bundle as RepairRecheckReviewBundle));}
      catch {throw new RuntimeError("SOURCE_REPAIR_RECHECK_UNAVAILABLE",503);}
    }
    return receipts;
  }
  private async sourceAccess(id: string): Promise<Json[]> {
    const row = (await this.store.pool.query<{bundle:RunRow["bundle"]; scope:string|null}>(
      "SELECT bundle,state->>'project_scope_sha256' AS scope FROM verify_runtime.runs WHERE id=$1", [id])).rows[0];
    requireThat(row, "RUN_NOT_FOUND", 404);
    this.assertProjectAccess(row.scope);
    return this.authorizeSources(row.bundle,id);
  }
  /** 归档工作台与事实来源使用各自的授权。明确撤回与暂时无法联系分别结算，避免把故障记作人员决议。 */
  private async authorizeReadSources(bundle:RunRow["bundle"],id:string):Promise<Json[]> {
    const receipts=await this.authorizeSources(bundle,id);
    if(bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_ARCHIVED_EVIDENCE"&&this.config.assertEvidenceDispatchAllowed){
      try{await this.config.assertEvidenceDispatchAllowed(id);}
      catch(error){
        if(error instanceof RuntimeError)throw error;
        // 工作台的正式拒绝码及早期只读适配器的显式 withdrawn 均表示撤回；连接错误仍可重试。
        if(error instanceof Error&&["EVIDENCE_REQUEST_NO_LONGER_DISPATCHABLE","withdrawn"].includes(error.message))
          throw new RuntimeError("EVIDENCE_AUTHORIZATION_REVOKED",403);
        throw new RuntimeError("SOURCE_ACCESS_UNAVAILABLE",503);
      }
    }
    return receipts;
  }
  /** UNKNOWN 无自动补发。只恢复还未派发的 READ；GET 查询不产生新模型调用。 */
  async projection(id: string, options: { dispatchReads?: boolean; executionLease?:string|undefined } = {}): Promise<Json> {
    await this.sourceAccess(id);
    await this.reconcile(id);
    if (options.dispatchReads !== false) await this.drainReads(id,options.executionLease);
    return this.store.transaction(async c => {
      const { bundle, state } = await this.store.lock(c, id);
      const calls = await c.query<CallRow>("SELECT * FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id", [id]);
      const ops = await c.query<OperationRow>("SELECT * FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at,id", [id]);
      const pending = state.status==="ACTIVE"&&calls.rows.find(call => call.status === "COMPLETED" && !call.applied && call.basis === state.decision_basis_revision);
      const inFlight = calls.rows.find(call => ["RESERVED", "DISPATCHED"].includes(call.status));
      // Runtime 已重新授权当前来源。即使模型超时，也能读到独立反例的依据与精确范围。
      // 这里只投影原观察，不登记 Finding，不改变候选覆盖。
      const phaseEvidence=bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.phase_result_source?
        assessPhaseFinding(bundle,state):undefined;
      // 本地评测启动器可在派发首轮模型之前核对实际准入的规则。复用收件端的
      // 同一规则判断，避免调用方只看确认文件存在就把 PENDING 假定为已确认。
      const planningBasis = bundle.task_mode === "RELEASE_VERIFICATION" && bundle.schema_version === 2
        ? assessReviewBasis(bundle, state.planning_confirmation) : undefined;
      return { ...state, latest_feedback:visibleReceipt(state.latest_feedback), context_view_ref: contextRef(bundle, state),
        ...(planningBasis ? { planning_basis: { eligible_requirement_refs: planningBasis.eligible_requirement_refs } } : {}),
        next_command_id: inFlight?.command_id ?? this.nextCommand(state),
        pending_decision: pending ? { model_call_id: pending.id, status: "COMPLETED", proposal: pending.proposal } : null,
        pending_model_call: inFlight ? { model_call_id: inFlight.id, status: inFlight.status } : null,
        pending_operation: ops.rows.filter(op => ["QUEUED", "DISPATCHED"].includes(op.status)).map(op => ({ operation_id: op.id, status: op.status, action_kind: op.proposal.action_kind }))[0] ?? null,
        task_identity: bundle.task_mode === "EVIDENCE_REVIEW" ? { task_mode: bundle.task_mode, scope: bundle.scope, candidate_sha: bundle.candidate_sha, historical_run_id: bundle.historical_run_id, request_id: bundle.request_id, request_spec_revision: bundle.request_spec_revision } : { baseline_sha: bundle.baseline_sha, candidate_sha: bundle.candidate_sha, catalog_commit: bundle.catalog_commit,
          scope: bundle.scope, input_provenance: bundle.input_provenance,
          ...(bundle.product_binding ? { product_binding: bundle.product_binding } : {}),
          ...(bundle.external_sources ? { external_sources: bundle.external_sources } : {}),
          ...(state.review_task ? { registered_review_task: state.review_task, registered_review_task_sha256: digest(state.review_task) } : {}),
          ...(bundle.review_request ? { request_id: bundle.review_request.request_id, request_revision: bundle.review_request.revision,
            review_request_sha256: digest(bundle.review_request), predecessor_run_id: bundle.review_request.predecessor_run_id } : {}) },
        budgets: { model_calls: { limit: state.limits.model_calls, used: state.model_calls_used }, reads: { limit: state.limits.reads, used: state.reads_used },
          accounting_basis: "ADMITTED_RESERVATIONS_NOT_CONFIRMED_PROVIDER_COST",
          check_repair: { reserved_within_total: state.limits.plan_repairs ?? 0, used: state.review_repair?.attempts_used ?? state.check_repair?.attempts_used ?? 0 },
          profile: bundle.task_mode === "EVIDENCE_REVIEW" ? "EVIDENCE_REVIEW" : "READ_ONLY_DISCOVERY", pools: { CODING: 0, DISCOVERY: state.limits.model_calls - (state.limits.plan_repairs ?? 0) - (state.review_cycle ? 1 : 0),
            REVIEW_CLOSE: { limit: state.review_cycle ? 1 : 0, reserved: state.review_close_calls_reserved ?? 0 },
            CHECK_REPAIR: state.limits.plan_repairs ?? 0, FINAL: 0, RECONCILIATION: this.config.componentReadReceiptRecovery||this.config.forecastEvidenceReview ?
              componentRecoveryBudget(ops.rows) : "LOCAL_STATE_ONLY", CLEANUP: "NO_SUT_RESOURCES" } },
        model_calls: calls.rows.map(call => ({ model_call_id: call.id, status: call.status, basis: call.basis, applied: call.applied,
          transport_observation:call.transport_observation })),
        operations: ops.rows.map(op => ({ operation_id: op.id, status: op.status, action_kind: op.proposal.action_kind, result: visibleReceipt(op.result) })),
        ...(phaseEvidence?{phase_evidence_assessment:{status:phaseEvidence.status,reason:phaseEvidence.reason,
          ...(phaseEvidence.required_rule_material_ref?{required_rule_material_ref:phaseEvidence.required_rule_material_ref}:{}),
          ...(phaseEvidence.basis?{basis_ref:phaseEvidence.basis.ref,requirement_ref:phaseEvidence.basis.requirement_ref,
            obligation_ref:phaseEvidence.basis.obligation_ref,evidence_material_refs:phaseEvidence.basis.evidence_material_refs}:{}),
          registered_finding_ref:state.review_cycle?.registered_finding_ref??null}}:{}),
        current_candidate_coverage: [], final_eligibility: finalEligibility(),
        ...(bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.repair_recheck_source?
          {repair_recheck_read_status:repairRecheckReadStatus(bundle,state)}:{}),
      };
    });
  }
  /** Worker 对 UNKNOWN/待入库结果只对账，不触发任何新模型或 MCP 调用。 */
  async reconcileProjection(id: string): Promise<Json> { return this.projection(id, { dispatchReads: false }); }

  /** 仅可信 Worker 在启动恢复时调用。HTTP 状态查询与模型都不能派发回执查询。 */
  async recoverUnknownComponentRead(id:string):Promise<string> {
    requireThat(this.config.componentReadReceiptRecovery===componentReadRecovery,"READ_RECOVERY_NOT_INSTALLED",403);
    return this.recoverUnknownEvidenceRead(id);
  }
  /** 只有启动时安装了持久 MCP 来源的两类任务能恢复；预测审查的回执始终标记为历史对照。 */
  async recoverUnknownEvidenceRead(id:string):Promise<string> {
    const forecast=this.config.forecastEvidenceReview;
    const binding=forecast??(this.config.componentReadReceiptRecovery?this.config.componentEvidenceReview:undefined),port=this.config.evidenceReadPort;
    requireThat(binding?.runId===id&&port?.lookupReceipt,
      "READ_RECOVERY_NOT_INSTALLED",403);
    return recoverComponentRead({store:this.store,configDigest:this.configDigest,binding,source:this.config.plannerPrompt===baselineHistoryProfile?
      "BASELINE_HISTORY":this.config.plannerPrompt===httpReplayProfile?"HTTP_REPLAY":this.config.plannerPrompt===keyProbeProfile?"KEY_PROBE":forecast?"PLAN_FORECAST":"LOOKUP_COMPONENT",
      lookup:port.lookupReceipt.bind(port),
      authorize:()=>this.evidenceAuthorizationValid(id),
      feedback:(row,receipt)=>{
        if(evidenceIntake(this.config.plannerPrompt)||this.config.plannerPrompt===httpReplayProfile){row.state.latest_feedback=receipt;row.state.decision_basis_revision++;}
        else this.feedback(row.bundle,row.state,receipt,true);
      }});
  }

  /** 配对实验 Worker 核对原件，v5 也会核对已接受计划绑定的唯一规则。 */
  async intakePhaseResultOriginals(id:string,executionLease?:string):Promise<Json> {
    requireThat(this.config.phaseResultIntake,"PHASE_INTAKE_NOT_INSTALLED",403);
    return this.intakeBoundOriginals(id,"PHASE_RESULT_INTAKE",executionLease);
  }
  /** C1 Worker 从新许可读取三份状态或四份 QA 原件，各自保留原来的来源权威。 */
  async intakeRepairRecheckOriginals(id:string):Promise<Json> {
    requireThat(this.config.repairRecheckIntake==="BOUND_ORIGINALS_V1","REPAIR_RECHECK_INTAKE_NOT_INSTALLED",403);
    return this.intakeBoundOriginals(id,"REPAIR_RECHECK_INTAKE");
  }
  /**
   * 系统 READ 与模型 READ 共用操作键、读取额度和出箱。调用方须持 Run 行锁并校验预算和窗口。
   * 原操作存在时保留其身份，由 drainReads 或 reconcile 处理既有派发。
   */
  private async reserveIntakeRead(client:PoolClient,state:RunState,proposal:IntakeRead,event:string):Promise<string|null> {
    const {payload}=proposal;
    const key=digest({epoch:state.candidate_epoch,action:"READ",payload});
    const existing=await client.query("SELECT id FROM verify_runtime.operations WHERE run_id=$1 AND operation_key=$2",[state.run_id,key]);
    if(existing.rowCount)return null;
    const operationId=randomUUID();
    await client.query(`INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status)
      VALUES($1,$2,$3,$4,$5,'QUEUED')`,[operationId,state.run_id,proposal.proposal_id,key,proposal]);
    await client.query("INSERT INTO verify_runtime.outbox(id,run_id,kind,status) VALUES($1,$2,'READ','PENDING')",[operationId,state.run_id]);
    state.reads_used++;
    await this.store.event(client,state,event,{operation_id:operationId,...payload,
      ...(proposal.origin==="PLANNING_PREREQUISITE"?{window_ref:proposal.window_ref,focus:proposal.focus,
        command_id:proposal.command_id,based_on_decision_revision:proposal.based_on_decision_revision}:{})});
    await this.store.save(client,state);
    return operationId;
  }
  /**
   * Worker → 已绑定材料 → 正常 READ 预算、出箱与回执 → 同一 Graph。
   * 入口只接 Run ID。每次预留并结算一个读取，避免累加多个 MCP 请求的派发期限。
   */
  private async intakeBoundOriginals(id:string,origin:BoundOriginalOrigin,executionLease?:string):Promise<Json> {
    const phase=origin==="PHASE_RESULT_INTAKE";
    const manifest=(bundle:RunRow["bundle"])=>bundle.task_mode==="RELEASE_VERIFICATION"?
      (phase?bundle.phase_result_source:bundle.repair_recheck_source):undefined;
    const phaseRule=phase&&this.config.phaseResultIntake==="BOUND_ORIGINALS_AND_RULE_V1";
    await this.sourceAccess(id);
    const beforeModel=await this.store.transaction(async client=>{
      await this.assertExecutionLease(client,id,executionLease);
      const row=await this.store.lock(client,id);
      requireThat(row.state.config_digest===this.configDigest&&manifest(row.bundle)?.review_run_id===id,
        phase?"PHASE_INTAKE_RUN_NOT_BOUND":"REPAIR_RECHECK_INTAKE_RUN_NOT_BOUND",403);
      return row.state.status==="ACTIVE"&&row.state.model_calls_used===0;
    });
    if(!beforeModel)return {status:"INTAKE_NOT_ADMITTED"};
    await this.reconcile(id);
    await this.drainReads(id,executionLease);
    for(;;){
      const next=await this.store.transaction(async client=>{
        const allowed=await this.registeredReviewCurrent(client,id,executionLease);
        const row=await this.store.lock(client,id),state=row.state,bundle=row.bundle;
        if(!allowed)await this.cancelActiveRun(client,state,"REGISTERED_REVIEW_SUPERSEDED");
        if(state.status!=="ACTIVE"||state.model_calls_used>0)
          return {status:"INTAKE_NOT_ADMITTED"} as const;
        this.active(row);
        const source=manifest(bundle);
        requireThat(bundle.task_mode==="RELEASE_VERIFICATION"&&source?.review_run_id===id,
          phase?"PHASE_INTAKE_REQUIRES_CURRENT_RESULT_SOURCE":"REPAIR_RECHECK_INTAKE_REQUIRES_SOURCE",403);
        const originals=source.materials.map(entry=>bundle.materials.find(m=>m.material_ref===entry.material_ref)!);
        // verifiedReadReceipt 对实验、C1 与普通规则分别核对真实传输、原件身份及行号。
        const receipts=state.read_receipts.filter(receipt=>verifiedReadReceipt(bundle,state,receipt));
        const windows=(materials:ReleaseBundle["materials"])=>materials.flatMap(material=>
          materialReadWindows(bundle,{read_receipts:receipts},material).map(({start_line,end_line})=>({material_ref:material.material_ref,start_line,end_line})));
        let remaining=windows(originals);
        let required=originals;
        let ruleRead=false;
        if(phaseRule&&!remaining.length){
          // 只有原配对、计划、业务义务与已安装断言绑定后，门禁才返回缺失的准确规则引用。
          const ruleRef=assessPhaseFinding(bundle,state).required_rule_material_ref;
          const rule=bundle.materials.find(m=>m.material_ref===ruleRef&&m.kind==="REGISTERED_RULE_EXCERPT");
          if(rule){required=[rule];remaining=windows(required);ruleRead=true;}
        }
        if(required.some(m=>readWindowGaps(m).length)||remaining.length>state.limits.reads-state.reads_used)
          return {status:"INTAKE_SCOPE_REQUIRES_TARGETED_READ"} as const;
        const payload=remaining[0];
        if(!payload)return {status:"INTAKE_ORIGINALS_COMPLETE"} as const;
        const operationId=await this.reserveIntakeRead(client,state,{origin,proposal_id:randomUUID(),
          candidate_epoch:state.candidate_epoch,action_kind:"READ",payload},
          ruleRead?"PHASE_RESULT_RULE_RESERVED":phase?"PHASE_RESULT_ORIGINAL_RESERVED":"REPAIR_RECHECK_ORIGINAL_RESERVED");
        if(!operationId)return {status:"INTAKE_ORIGINAL_NOT_CONFIRMED"} as const;
        return {status:"INTAKE_READ_QUEUED",operationId} as const;
      });
      if(next.status!=="INTAKE_READ_QUEUED")return next;
      await this.drainReads(id,executionLease);
      const operation=await this.operation(id,next.operationId);
      if(operation.status!=="COMPLETED")return {status:"INTAKE_ORIGINAL_NOT_CONFIRMED",operation_id:next.operationId};
    }
  }
  private callProjection(call: CallSnapshot): Json {
    const receipt = { status: call.status, model_call_id: call.id, transport_observation: call.transport_observation };
    // 取消后仍记录调用的真实完成状态和成本。只从决策响应撤下旧提案，
    // 免得 Graph 把迟到回执当成待执行动作。后续提交仍由行锁处理并发取消。
    if (call.run_status === "CANCELLED") return { ...receipt, run_status: "CANCELLED" };
    return { ...receipt, ...(call.proposal ? { proposal: call.proposal } : {}) };
  }
  /** Graph 请求下一步时，复验只剩关闭动作可用。用当前原件登记 QA 限定结论，无需预留模型请求。 */
  private async recordScopedNativeRecheck(client:PoolClient,row:RunRow,
    command:{command_id:string;based_on_decision_revision:number}){
    if(this.config.repairRecheckClosure!=="SCOPED_NATIVE_QA_V1"||row.bundle.task_mode!=="RELEASE_VERIFICATION")return;
    const bundle=row.bundle,source=bundle.repair_recheck_source,state=row.state;
    if(!source||source.schema_version!==4&&!isSaasRepairRecheckResult(source.schema_version))return;
    const proof=repairRecheckReadStatus(bundle,state);
    const outcomes=isSaasRepairRecheckResult(source.schema_version)?
      [saasR6RecheckVerdict.preserved,
        // GitHub 的限定失败交源码负责人。已经读齐的独立 QA 无需模型再投票，缺证仍不会通过。
        ...(this.config.githubRepairRecheckBinding?[saasR6RecheckVerdict.needsReview]:[])]:
      mlInvalidImageRecheckVerdict.outcomes;
    if(proof.status!=="REPAIR_RECHECK_READ_COMPLETE"||typeof proof.verdict_material_ref!=="string"||
      !outcomes.some(verdict=>verdict===proof.business_verdict))return;
    const receipt={command_id:command.command_id,based_on_decision_revision:command.based_on_decision_revision,
      candidate_sha:source.candidate.commit,permit_id:source.permit_id,
      evidence_digest:source.evidence_digest,verdict_material_ref:proof.verdict_material_ref,
      business_verdict:String(proof.business_verdict),release_authorized:false as const};
    // 与 Run 终态同事务保存。已派发模型、未结算读取和旧 epoch 无法进入本分支。
    state.scoped_recheck_closure=receipt;
    state.status="STOPPED";
    state.stop_reason="SCOPED_NATIVE_QA_RECHECK_RECORDED";
    state.decision_basis_revision+=1;
    await this.store.event(client,state,"SCOPED_NATIVE_QA_RECHECK_RECORDED",receipt);
    await this.store.save(client,state);
    return {status:"SCOPED_RECHECK_RECORDED" as const,run_status:"STOPPED",closure:receipt};
  }

  /** 当前候选与对照通过独立原生校验时，记录这一个场景中的保留结果。没有模型投票或全量覆盖更新。 */
  private async recordNativePhasePreservation(client:PoolClient,row:RunRow,
    command:{command_id:string;based_on_decision_revision:number}) {
    if(!this.config.phaseResultClosure||row.bundle.task_mode!=="RELEASE_VERIFICATION")return;
    const {bundle,state}=row,source=bundle.phase_result_source;
    if(!source)return;
    const result=assessPhaseFinding(bundle,state).preservation;
    const capacity=this.config.phaseResultClosure==="NATIVE_QUEUE_CAPACITY_PRESERVATION_V1";
    if(result?.verdict!==(capacity?mlQueueCapacityPreserved:"SCOPED_RECOVERY_PRESERVED"))return;
    const receipt={command_id:command.command_id,based_on_decision_revision:command.based_on_decision_revision,
      ...result,candidate_sha:source.candidate_sha,permit_id:source.permit_id,
      evidence_digest:source.evidence_digest,current_candidate_coverage_updated:false as const,release_authorized:false as const};
    state.scoped_phase_preservation=receipt;
    state.status="STOPPED";state.stop_reason=capacity?"SCOPED_NATIVE_CAPACITY_PRESERVATION_RECORDED":"SCOPED_NATIVE_LEASE_PRESERVATION_RECORDED";
    state.decision_basis_revision+=1;
    await this.store.event(client,state,state.stop_reason,receipt);
    await this.store.save(client,state);
    return {status:"SCOPED_PHASE_PRESERVATION_RECORDED" as const,run_status:"STOPPED",closure:receipt};
  }
  /**
   * 检查可独立收尾的复验后，再原子预留预算/调用/outbox、提交 DISPATCHED 和发送请求。
   * 崩溃在发送前但 DISPATCHED 已登记也会保守 UNKNOWN；不声称 exactly-once。
   */
  async decide(id: string, command: DecisionCommand,executionLease?:string): Promise<Json> {
    // 先授权再预留：来源故障不能消耗一次本可避免的模型预算。
    await this.sourceAccess(id);
    requireThat(typeof command.command_id === "string" && command.command_id.length <= 120 && Number.isSafeInteger(command.based_on_decision_revision), "INVALID_DECISION_COMMAND", 400);
    await this.reconcile(id);
    await this.drainReads(id,executionLease);
    const registered = await this.store.transaction(async c => {
      const mayDispatch = await this.registeredReviewCurrent(c,id,executionLease);
      const row = await this.store.lock(c, id); const s = row.state;
      if (!mayDispatch) await this.cancelActiveRun(c, s, "REGISTERED_REVIEW_SUPERSEDED");
      const existing = await c.query<CallRow>("SELECT * FROM verify_runtime.calls WHERE run_id=$1 AND command_id=$2", [id, command.command_id]);
      if (existing.rows[0]) {
        requireThat(existing.rows[0].basis === command.based_on_decision_revision, "COMMAND_ID_CONFLICT");
        // 重放返回行锁内的原快照，避免在第二次查询时混入并发调用的新结果。
        return { ...existing.rows[0], run_status: s.status };
      }
      if (!mayDispatch) return null;
      const intake=evidenceIntake(this.config.plannerPrompt);
      const httpOriginal=this.config.plannerPrompt===httpReplayProfile;
      if(this.config.planningPrerequisiteReads||intake||httpOriginal) {
        // Graph 响应丢失或重启时，对账同一个前置动作；状态已经推进也能找回原 ID。
        const prior=(await c.query<{id:string;basis:number}>(`SELECT id,proposal->'based_on_decision_revision' AS basis
          FROM verify_runtime.operations WHERE run_id=$1 AND proposal->>'origin'=$3
            AND proposal->>'command_id'=$2`,[id,command.command_id,intake?.origin??(httpOriginal?"MATCHED_HTTP_ORIGINAL":"PLANNING_PREREQUISITE")])).rows[0];
        if(prior){
          requireThat(prior.basis===command.based_on_decision_revision,"COMMAND_ID_CONFLICT");
          return {prerequisiteId:prior.id,readStatus:httpOriginal?"MATCHED_HTTP_ORIGINAL_READ":intake?.read};
        }
      }
      if(intake&&s.status==="STOPPED"&&s.latest_feedback?.command_id===command.command_id){
        requireThat(s.latest_feedback.based_on_decision_revision===command.based_on_decision_revision,"COMMAND_ID_CONFLICT");
        return {status:intake.closed,run_status:"STOPPED",closure:s.latest_feedback};
      }
      const recorded=s.scoped_recheck_closure;
      if(recorded?.command_id===command.command_id) {
        requireThat(recorded.based_on_decision_revision===command.based_on_decision_revision,"COMMAND_ID_CONFLICT");
        return {status:"SCOPED_RECHECK_RECORDED" as const,run_status:"STOPPED",closure:recorded};
      }
      const preserved=s.scoped_phase_preservation;
      if(preserved?.command_id===command.command_id) {
        requireThat(preserved.based_on_decision_revision===command.based_on_decision_revision,"COMMAND_ID_CONFLICT");
        return {status:"SCOPED_PHASE_PRESERVATION_RECORDED" as const,run_status:"STOPPED",closure:preserved};
      }
      this.active(row);
      requireThat(command.based_on_decision_revision === s.decision_basis_revision && command.command_id === this.nextCommand(s), "STALE_DECISION");
      const pending = await c.query("SELECT id FROM verify_runtime.calls WHERE run_id=$1 AND (status IN ('RESERVED','DISPATCHED') OR (status='COMPLETED' AND applied=false)) UNION ALL SELECT id FROM verify_runtime.operations WHERE run_id=$1 AND status IN ('QUEUED','DISPATCHED')", [id]);
      requireThat(pending.rowCount === 0, "DECISION_ALREADY_PENDING");
      // 这一项调查只有一份获准原件。先用固定 READ 取证，重启沿用同一操作 ID；
      // 模型的两个回合留给选择调查方向和根据错误反馈修正。取证后可暂停，沿用原 Run 继续。
      if(httpOriginal){
        requireThat(row.bundle.task_mode==="EVIDENCE_REVIEW"&&row.bundle.scope==="LOCAL_COMPONENT_OBSERVATION"&&s.limits.reads===1,"HTTP_REPLAY_ORIGINAL_SCOPE_CHANGED");
        if(!s.reads_used){
          const m=row.bundle.materials[0]!;
          const opId=await this.reserveIntakeRead(c,s,{proposal_id:randomUUID(),candidate_epoch:s.candidate_epoch,action_kind:"READ",
            origin:"MATCHED_HTTP_ORIGINAL",...command,payload:{material_ref:m.material_ref,start_line:1,end_line:1}},"MATCHED_HTTP_ORIGINAL_RESERVED");
          requireThat(opId,"HTTP_REPLAY_ORIGINAL_OPERATION_CHANGED");return {prerequisiteId:opId,readStatus:"MATCHED_HTTP_ORIGINAL_READ"};
        }
        requireThat(observedHttpReplay(row.bundle,s),"HTTP_REPLAY_ORIGINAL_NOT_CONFIRMED");
      }
      if(intake){
        // 每次补证独立占用一次 READ。恢复或重复决策必须沿用已登记的操作及版本。
        requireThat(row.bundle.task_mode==="EVIDENCE_REVIEW"&&row.bundle.scope===intake.scope&&
          s.limits.model_calls===0&&s.limits.reads===1&&s.model_calls_used===0,"REGISTERED_INTAKE_SCOPE_CHANGED");
        if(s.reads_used===0){
          const m=row.bundle.materials[0]!;
          const opId=await this.reserveIntakeRead(c,s,{proposal_id:randomUUID(),candidate_epoch:s.candidate_epoch,action_kind:"READ",
            origin:intake.origin,...command,payload:{material_ref:m.material_ref,start_line:1,end_line:1}},intake.read+"_RESERVED");
          requireThat(opId,"REGISTERED_INTAKE_OPERATION_CHANGED");return {prerequisiteId:opId,readStatus:intake.read};
        }
        const observation=intake.observe(row.bundle,s);
        s.status="STOPPED";s.stop_reason=observation?intake.confirmed:intake.missing;
        const closure={...command,observation:observation??null,status:s.stop_reason};s.latest_feedback=closure;s.decision_basis_revision++;
        await this.store.event(c,s,s.stop_reason,{receipt_ref:observation?.receipt_ref??null,history_sha256:observation?.history_sha256??null});
        await this.store.save(c,s);return {status:intake.closed,run_status:"STOPPED",closure};
      }
      const closed=await this.recordScopedNativeRecheck(c,row,command)??await this.recordNativePhasePreservation(c,row,command);
      if(closed)return closed;
      if (s.model_calls_used >= s.limits.model_calls) {
        s.status = "STOPPED"; s.stop_reason = "DISCOVERY_BUDGET_EXHAUSTED";
        await this.store.event(c, s, "STOPPED", { reason: s.stop_reason }); await this.store.save(c, s);
        return null;
      }
      // 修正池只在登记了具体缺项之后开放；探索 READ 不能花掉预留额度。
      // 一次修正机会按模型调用计，故无效 JSON 或继续 READ 也不能无限延长修正。
      const repairRecord = s.review_repair ?? s.check_repair;
      const pendingRepair = repairRecord?.status === "PENDING" ? repairRecord : undefined;
      const reviewMode = row.bundle.task_mode === "RELEASE_VERIFICATION" && row.bundle.schema_version === 2;
      const discoveryLimit = s.limits.model_calls - (s.limits.plan_repairs ?? 0) - (reviewMode ? 1 : 0);
      const discoveryUsed = s.model_calls_used - (reviewMode ? (s.review_repair?.attempts_used ?? 0) + (s.review_close_calls_reserved ?? 0) : 0);
      // 停滞与发现额度耗尽都关闭探索。当前有可收口的工作产物时，仍使用原预留的一次调用。
      const discoveryStopped=s.no_progress>=s.limits.no_progress||discoveryUsed>=discoveryLimit;
      const closing=reviewMode&&!pendingRepair&&discoveryStopped&&canUseReviewClosure(row.bundle as ReleaseBundle,s);
      const exhausted = pendingRepair ? pendingRepair.attempts_used >= pendingRepair.attempts_limit : discoveryStopped&&!closing;
      if (exhausted) {
        const bundle=row.bundle;
        const missingContrast=!pendingRepair&&bundle.task_mode==="RELEASE_VERIFICATION"?
          completeSourceContrastGaps(bundle,s,groundedRequirements(bundle,s)):[];
        if(missingContrast.length&&bundle.task_mode==="RELEASE_VERIFICATION"){
          // 即使模型在探索预算内没登记缺口，也应保留已验证的具体接口限制。其他义务仍待审查。
          s.status="BLOCKED";s.stop_reason="REGISTERED_CONTRAST_UNAVAILABLE";
          s.registered_contrast_limitations=missingContrast;
          s.latest_feedback={status:s.stop_reason,limitations:missingContrast,
            other_requirement_refs:bundle.requirement_refs.filter(ref=>!missingContrast.some(item=>item.requirement_ref===ref)),
            business_executed:false,release_authorized:false};
          await this.store.event(c,s,"REGISTERED_CONTRAST_UNAVAILABLE",s.latest_feedback);
          await this.store.save(c,s);
          return null;
        }
        s.status = "STOPPED"; s.stop_reason = pendingRepair ? "CHECK_REPAIR_LIMIT" :
          s.no_progress>=s.limits.no_progress ? "NO_PROGRESS_LIMIT" : "DISCOVERY_BUDGET_EXHAUSTED";
        if (pendingRepair) pendingRepair.status = "EXHAUSTED";
        await this.store.event(c, s, "STOPPED", { reason: s.stop_reason }); await this.store.save(c, s);
        return null;
      }
      const bundle=row.bundle;
      // 只节省模型已选方向后的机械取证。尚未定位方向、修正/收尾、实验结果和复验均走原入口。
      if(this.config.planningPrerequisiteReads&&!pendingRepair&&!closing&&bundle.task_mode==="RELEASE_VERIFICATION"&&
        bundle.schema_version===2&&capabilityFirst(s)&&!bundle.phase_result_source&&!bundle.repair_recheck_source&&
        s.reads_used<s.limits.reads){
        const grounded=groundedRequirements(bundle,s);
        const required=singlePlanningPrerequisite(bundle,s,grounded);
        if(required&&allowedReviewActions(bundle,s,grounded).includes("READ")){
          const {material_ref,start_line,end_line,window_ref}=required.window;
          const prerequisiteId=await this.reserveIntakeRead(c,s,{
            command_id:command.command_id,based_on_decision_revision:command.based_on_decision_revision,
            origin:"PLANNING_PREREQUISITE",focus:required.focus,window_ref,proposal_id:randomUUID(),
            candidate_epoch:s.candidate_epoch,action_kind:"READ",payload:{material_ref,start_line,end_line}},
            "PLANNING_PREREQUISITE_READ_RESERVED");
          if(prerequisiteId)return {prerequisiteId};
        }
      }
      if (pendingRepair) pendingRepair.attempts_used += 1;
      if (closing) s.review_close_calls_reserved = (s.review_close_calls_reserved ?? 0) + 1;
      s.model_calls_used += 1;
      const callId = randomUUID(); const ref = contextRef(row.bundle, s);
      const view=contextView(row.bundle,s);
      // 收口池与动作仍由 Runtime 准入。这里只缩减发送给模型的导航，保留原裁决依据和恢复身份。
      const closeContext = closing && capabilityFirst(s) ? projectBoundPlanCloseContext(view) : null;
      const resultContext=this.config.phaseResultIntake&&capabilityFirst(s)?projectPhaseResultContext(view):null;
      const recheckContext=this.config.repairRecheckIntake?projectRepairRecheckContext(view):null;
      // 候选和选项由原准入菜单决定。这里只选择哪些工况需要出现在本轮模型请求中。
      const selecting=Array.isArray(view.allowed_actions)&&view.allowed_actions.includes("SELECT_CAPABILITY");
      const choiceContext=capabilityFirst(s)&&bundle.task_mode==="RELEASE_VERIFICATION"?
        projectCapabilityChoiceContext(view,new Set(selecting?selectionOptions(bundle,s,groundedRequirements(bundle,s))
          .map(option=>option.capability_ref):[])):null;
      const projectedContext=closeContext??resultContext??recheckContext??(capabilityFirst(s)?projectInvestigationContext(view):null)??
        choiceContext??(capabilityFirst(s)?projectPurePlanContext(view):null);
      const modelView = projectedContext?.view ?? view;
      const recheck=row.bundle.task_mode==="RELEASE_VERIFICATION"&&row.bundle.repair_recheck_source;
      const promptProjection=!recheck&&row.bundle.task_mode==="RELEASE_VERIFICATION"&&row.bundle.schema_version===2&&capabilityFirst(s)
        ? projectDecisionPrompt(capabilityFirstPrompt,modelView) : null;
      const request = { model: this.config.model.name, stream: false, format: modelBodySchema(row.bundle, s),
        options: { temperature: 0, seed: this.config.model.seed ?? 19, num_ctx: 16384, num_predict: this.config.model.maxOutputTokens },
        keep_alive: "5m", messages: [
          { role: "system", content: this.config.plannerPrompt===httpReplayProfile?httpReplayPrompt:row.bundle.task_mode==="EVIDENCE_REVIEW"&&row.bundle.scope==="LOCAL_PLAN_FORECAST_REVIEW"?forecastPolicyPrompt(row.bundle.reviewed_policy.policy_id):recheck ? (recheck.schema_version===6?saasR6DiagnosticPrompt:
            recheck.schema_version===7?saasFollowUpRecheckPrompt:
              isRepairRecheckDiagnostic(recheck.schema_version)?repairRecheckDiagnosticPrompt:repairRecheckPrompt) :
            (row.bundle.task_mode === "EVIDENCE_REVIEW" ? (row.bundle.scope === "LOCAL_NATIVE_REPLAY_OBSERVATION"
              ? replayReviewPrompt(this.config.plannerPrompt) : row.bundle.scope === "LOCAL_COMPONENT_OBSERVATION"
                ? componentSystemPrompt(this.config.plannerPrompt,componentEvidencePrompt) : evidenceProfilePrompt) + "\n" +
                  (isLookupProfile(this.config.plannerPrompt)?lookupShapeHint:evidenceShapeHint(this.config.plannerPrompt===jobFollowupProfile)) :
              row.bundle.schema_version === 2 ? (promptProjection?.text??reviewPrompt) : this.config.plannerPrompt + "\n" + modelShapeHint()) },
          { role: "user", content: JSON.stringify({ context_view: modelView,
            execution_limits: { model_calls_remaining_after_this: s.limits.model_calls - s.model_calls_used,
              discovery_calls_remaining_after_this: pendingRepair || closing ? 0 : Math.max(0, discoveryLimit - discoveryUsed - 1),
              review_close_calls_remaining_after_this: reviewMode ? 1 - (s.review_close_calls_reserved ?? 0) : 0,
              repair_calls_remaining_after_this: pendingRepair ? pendingRepair.attempts_limit - pendingRepair.attempts_used : Math.max(0, (s.limits.plan_repairs ?? 0) - (repairRecord?.attempts_used ?? 0)),
              decision_phase: pendingRepair ? "CHECK_REPAIR" : closing ? "REVIEW_CLOSE" : "DISCOVERY",
              reads_remaining: s.limits.reads - s.reads_used },
            model_identity: { name: this.config.model.name, digest: this.config.model.digest } }) },
        ] };
      const requestText = JSON.stringify(request);
      if (Buffer.byteLength(requestText) > 100_000) {
        // 规格可以合法但过大。不能事务回滚后永远保持 ACTIVE，让重启反复同错。
        // 尚未创建/派发调用，所以撤销本次预增记账，持久化阻塞和实际字节数。
        s.model_calls_used -= 1;
        if (pendingRepair) pendingRepair.attempts_used -= 1;
        if (closing) s.review_close_calls_reserved! -= 1;
        s.status = "BLOCKED"; s.stop_reason = "CONTEXT_TOO_LARGE";
        await this.store.event(c, s, "MODEL_CONTEXT_REJECTED", { reason: s.stop_reason, request_bytes: Buffer.byteLength(requestText) });
        await this.store.save(c, s); return null;
      }
      // jsonb 会重排对象键。对 LLM/生成语法而言顺序影响动作选择：必须先生成
      // action_kind，再生成对应 payload。单独保存实际 wire 文本，恢复也发送原字节。
      const result = await c.query<CallRow>("INSERT INTO verify_runtime.calls(id,run_id,command_id,basis,status,context_ref,request,request_text) VALUES($1,$2,$3,$4,'RESERVED',$5,$6,$7) RETURNING *",
        [callId, id, command.command_id, s.decision_basis_revision, ref, request, requestText]);
      await c.query("INSERT INTO verify_runtime.outbox(id,run_id,kind,status) VALUES($1,$2,'MODEL','PENDING')", [callId, id]);
      await this.store.event(c, s, "MODEL_RESERVED", { model_call_id: callId, budget_pool: pendingRepair ? "CHECK_REPAIR" : closing ? "REVIEW_CLOSE" : "DISCOVERY", config_digest: this.configDigest,
        repair_root_proposal_id: pendingRepair?.root_proposal_id ?? null, repair_attempt: pendingRepair?.attempts_used ?? null,
        // 同一事务保存政策选择回执和真实 wire 摘要；恢复只能重放这份请求，不能按新状态重选提示。
        prompt_projection:promptProjection?.receipt??null,model_context_projection:projectedContext?.receipt??null,
        request_bytes_sha256: sha(requestText) });
      await this.store.save(c, s); return { ...result.rows[0]!, run_status: s.status };
    });
    if (!registered) {
      const state = (await this.projection(id,{executionLease}));
      if (state.status === "CANCELLED") return { status: "CANCELLED", run_status: "CANCELLED" };
      return { status: "BLOCKED", reason: state.stop_reason };
    }
    if("closure" in registered)return registered;
    if("prerequisiteId" in registered){
      await this.drainReads(id,executionLease);
      const operation=await this.operation(id,registered.prerequisiteId);
      return {status:registered.readStatus??"PLANNING_PREREQUISITE_READ",
        operation_id:operation.operation_id,operation_status:operation.status};
    }
    if (registered.status !== "RESERVED") return this.callProjection(registered);
    const preparation=new ModelDispatchPreparation(this.store,id,registered.id,this.configDigest,this.config.model.timeoutMs,async c=>{
      const current=await this.registeredReviewCurrent(c,id,executionLease),{state}=await this.store.lock(c,id);
      if(!current)await this.cancelActiveRun(c,state,"REGISTERED_REVIEW_SUPERSEDED");
      return state;
    });
    if(!await preparation.claim())return this.getCall(registered.id,executionLease);
    if(registered.request_text===null){
      await preparation.settle({code:"MODEL_REQUEST_BYTES_UNAVAILABLE",retryable:false,revoked:false});
      return this.getCall(registered.id,executionLease);
    }
    // 身份 GET 和跨系统授权都可能等待。在所有等待之后按 PR、租约、预留和版本重新准入。
    // 提交派发和远端收到 POST 之间仍有网络边界，跨过边界的请求继续按 UNKNOWN/原回执处理。
    let dispatched=false;
    let raw: string, httpStatus: number, observation:ModelTransportObservation;
    try {
      ({ raw, httpStatus, observation } = await invokeLocalModel(this.config.model, registered.request_text,undefined,async()=>{
        let failure:PreparationFailure|undefined;
        try{
          const row=(await this.store.pool.query<{bundle:RunRow["bundle"]}>("SELECT bundle FROM verify_runtime.runs WHERE id=$1",[id])).rows[0];
          requireThat(row,"RUN_NOT_FOUND",404);
          await this.authorizeReadSources(row.bundle,id);
        }catch(error){
          const e=error instanceof RuntimeError?error:new RuntimeError("SOURCE_ACCESS_UNAVAILABLE",503);
          failure={code:e.code,retryable:e.statusCode>=500,revoked:e.statusCode===403};
        }
        dispatched=await preparation.settle(failure);
        if(!dispatched)throw new RuntimeError("MODEL_PREPARATION_NOT_DISPATCHED");
      }));
    }
    catch(error) {
      if(!dispatched){
        if(error instanceof ModelInvocationError){
          await preparation.settle({code:error.code,retryable:error.code!=="MODEL_DIGEST_DRIFT",revoked:false,transport:error.observation});
        }else if(!(error instanceof RuntimeError&&error.code==="MODEL_PREPARATION_NOT_DISPATCHED"))throw error;
        return this.getCall(registered.id,executionLease);
      }
      if(error instanceof ModelInvocationError)await this.recordModelTransport(registered.id,error.observation);
      await this.markUnknown(id, registered.id, "MODEL_EXECUTION_UNCERTAIN"); return this.getCall(registered.id);
    }
    // 在来源权限/取消检查之前独立留存传输事实；撤权或对账竞态不能擦掉已经发生的调用。
    // 此写入不修改 Run 状态、提案、预算或覆盖；进程崩溃前未落账仍为 null，不反推“未发送”。
    await this.recordModelTransport(registered.id,observation);
    try { await this.sourceAccess(id); }
    catch {
      // 已返回的原提案仍保留审计，不暴露给已撤权调用者、不应用到状态、不返还预算。
      await this.store.pool.query("UPDATE verify_runtime.calls SET raw_response=$2,usage=COALESCE($3,usage) WHERE id=$1",
        [registered.id,raw,observedLocalUsage(raw)]);
      await this.markUnknown(id, registered.id, "SOURCE_ACCESS_LOST_AFTER_MODEL");
      throw new RuntimeError("SOURCE_ACCESS_UNAVAILABLE", 503);
    }
    if (!(await this.evidenceAuthorizationValid(id))) {
      await this.cancelEvidenceDispatch(id, registered.id, raw); return this.getCall(registered.id);
    }
    await this.store.transaction(async c => {
      const row = await this.lockForReceipt(c, id); const s = row.state;
      let proposal: RuntimeProposal | null = null; let usage: Json | null = null;
      let validationIssues: DecisionProposalError["issues"] = [];
      let repairAction: ReviewRepairAction | undefined;
      let status = "INVALID";
      let providerFailed = httpStatus < 200 || httpStatus >= 300;
      try {
        const response = JSON.parse(raw) as Json;
        requireThat(response !== null && typeof response === "object" && !Array.isArray(response), "MODEL_RECEIPT_INVALID");
        providerFailed ||= typeof response.error === "string";
        // Provider 可能在部分生成后失败。先保存已有计数；缺失计数是未知，不能冒充零消耗。
        usage = { prompt_tokens: Number.isSafeInteger(response.prompt_eval_count) && Number(response.prompt_eval_count) >= 0 ? response.prompt_eval_count : null,
          output_tokens: Number.isSafeInteger(response.eval_count) && Number(response.eval_count) >= 0 ? response.eval_count : null,
          cost: null, cost_basis: "LOCAL_NO_PROVIDER_BILL" };
        requireThat(!providerFailed, "MODEL_PROVIDER_ERROR");
        requireThat(response.model === this.config.model.name && response.done === true, "MODEL_RECEIPT_INVALID");
        const body = JSON.parse((response.message as { content: string }).content) as Json;
        requireThat(!["schema_version", "proposal_id", "based_on_decision_revision", "candidate_epoch", "context_view_ref"].some(k => k in body), "MODEL_IDENTITY_OVERRIDE");
        const evidenceMode = row.bundle.task_mode === "EVIDENCE_REVIEW";
        const reviewMode = !evidenceMode && row.bundle.schema_version === 2;
        // 仅为本轮已开放的规划动作修正结构错误。身份覆盖、错误模型回执、
        // 不可解析 JSON 和 UNKNOWN 都不能借此获得新的探索/修复授权。
        const proposedAction=reviewMode&&capabilityFirst(s)?runtimeActionName(body.action_kind):body.action_kind;
        if (reviewMode && capabilityFirst(s) && ["SELECT_CAPABILITY","PLAN_DRAFT","NOVEL_CHECK","REPORT_FINDING"].includes(String(proposedAction)) &&
            allowedReviewActions(row.bundle as ReleaseBundle,s,groundedRequirements(row.bundle as ReleaseBundle,s)).includes(String(proposedAction)))
          repairAction = String(proposedAction) as ReviewRepairAction;
        const expanded = row.bundle.task_mode==="EVIDENCE_REVIEW" ? ([lookupComponentKind,httpReplayKind].includes(row.bundle.materials[0]?.kind??"") ?
          expandLookupAnswer(body,row.bundle,s) : expandJobFollowupAnswer(body,row.bundle,s)) : reviewMode ? expandReviewModelBody(body,row.bundle as ReleaseBundle,s,
          groundedRequirements(row.bundle as ReleaseBundle,s)) : body;
        proposal = (evidenceMode ? parseEvidenceDecisionProposal : reviewMode ? parseReviewDecisionProposal : parseDecisionProposal)({ ...expanded, schema_version: evidenceMode ? 2 : reviewMode ? 3 : 1, proposal_id: randomUUID(),
          based_on_decision_revision: registered.basis, candidate_epoch: s.candidate_epoch, context_view_ref: registered.context_ref });
        status = "COMPLETED";
      } catch (error) {
        // 只回送校验器的字段位置与规则名；不把异常中的原文、schema params 或秘密复制到反馈。
        // 例如 uniqueItems 明确告诉模型消除重复引用，而不是一遍遍重试笼统 INVALID。
        if (error instanceof DecisionProposalError) validationIssues = error.issues;
      }
      // 已收到服务拒绝与“模型写坏 JSON”分开。保留 HTTP 状态和原字节、不返还额度，
      // 但不能让同一模型用修正调用修复自身 Provider 的 grammar/过载故障。
      // 网络超时仍走上方 UNKNOWN，不能用此分支声称请求未曾执行或费用为零。
      if (providerFailed) {
        status = "FAILED"; proposal = null;
        usage = { prompt_tokens: usage?.prompt_tokens ?? null, output_tokens: usage?.output_tokens ?? null,
          cost: null, cost_basis: "LOCAL_PROVIDER_ERROR_NO_BILL", http_status: httpStatus };
      }
      const errorCode = providerFailed ? "MODEL_PROVIDER_ERROR" : status === "INVALID" ? "MODEL_OUTPUT_INVALID" : null;
      await c.query("UPDATE verify_runtime.calls SET status=$2,raw_response=$3,proposal=$4,usage=$5,error_code=$6 WHERE id=$1",
        [registered.id, status, raw, proposal, usage, errorCode]);
      await c.query("UPDATE verify_runtime.outbox SET status='DONE' WHERE id=$1", [registered.id]);
      // 迟到响应只追加旧调用，不改变 STOP/CANCELLED/BLOCKED 的终态。
      if (providerFailed && s.status === "ACTIVE") {
        s.status = "BLOCKED"; s.stop_reason = "MODEL_PROVIDER_ERROR"; s.decision_basis_revision += 1;
        s.latest_feedback = { status: "PROVIDER_FAILED", error_code: "MODEL_PROVIDER_ERROR", http_status: httpStatus,
          model_correction_applicable: false, automatic_retry: false };
      } else if (status === "INVALID" && s.status === "ACTIVE") {
        if (repairAction && validationIssues.length && s.review_repair?.status !== "PENDING")
          this.beginReviewRepair(s,"model-call:" + registered.id,repairAction);
        this.feedback(row.bundle,s, { status: "INVALID", error_code: "MODEL_OUTPUT_INVALID", validation_issues: validationIssues,
          ...(repairAction && validationIssues.length ? { repair_action:repairAction, repair_root_ref:s.review_repair?.root_proposal_id,
            rejected_ref:"model-call:"+registered.id } : {}),
          correction: row.bundle.task_mode === "RELEASE_VERIFICATION" && row.bundle.schema_version === 2 && capabilityFirst(s)
            ? "Correct each field at path: missing_field names a required property; expected_type is the required JSON type. uniqueItems requires distinct references. Omit hypothesis_updates on SELECT_CAPABILITY, PLAN_DRAFT and ACCEPT_PLAN; Runtime supplies the fixed empty array. Return one complete corrected action, without identity fields. The same finite repair allowance covers schema, selection and plan errors."
            : "Follow the reported schema constraints. uniqueItems means remove duplicate references; type means use the required JSON type. Return one corrected decision body, without identity fields." }, false);
      }
      await this.store.event(c, s, "MODEL_RECEIPT", { model_call_id: registered.id, status, http_status:httpStatus, raw_sha256: sha(raw) });
      await this.store.save(c, s);
    });
    return this.getCall(registered.id,executionLease);
  }
  private async evidenceAuthorizationValid(id: string): Promise<boolean> {
    if (!this.config.assertEvidenceDispatchAllowed && !this.config.phaseResultSource && !this.config.repairRecheckSource) return true;
    const row = (await this.store.pool.query<{bundle:RunRow["bundle"]}>("SELECT bundle FROM verify_runtime.runs WHERE id=$1",[id])).rows[0];
    if(!row)return false;
    try {
      if(row.bundle.task_mode==="RELEASE_VERIFICATION"&&(row.bundle.phase_result_source||row.bundle.repair_recheck_source))
        await this.authorizeSources(row.bundle,id);
      if(row.bundle.task_mode==="EVIDENCE_REVIEW"&&this.config.assertEvidenceDispatchAllowed)await this.config.assertEvidenceDispatchAllowed(id);
      return true;
    } catch {return false;}
  }
  /** invokeLocalModel → 受限调用账本 → projection/export；不进入 Agent 业务证据上下文。 */
  private async recordModelTransport(callId:string,observation:ModelTransportObservation):Promise<void> {
    await this.store.pool.query("UPDATE verify_runtime.calls SET transport_observation=$2 WHERE id=$1",[callId,observation]);
  }
  private async cancelEvidenceDispatch(id: string, callId: string, raw?: string): Promise<void> {
    await this.store.transaction(async c => {
      const {state} = await this.store.lock(c,id);
      // 已取得但失去授权的响应仍留在私有账本；不能因撤回擦掉真实文本和消耗。
      const usage=raw ? observedLocalUsage(raw) : null;
      await c.query("UPDATE verify_runtime.calls SET status='CANCELLED',error_code='EVIDENCE_AUTHORIZATION_REVOKED',raw_response=COALESCE($2,raw_response),usage=COALESCE($3,usage) WHERE id=$1 AND status='DISPATCHED'",[callId,raw??null,usage]);
      await c.query("UPDATE verify_runtime.outbox SET status='CANCELLED' WHERE id=$1",[callId]);
      if (state.status === "ACTIVE") {state.status="CANCELLED";state.stop_reason="EVIDENCE_AUTHORIZATION_REVOKED";state.decision_basis_revision+=1;}
      await this.store.event(c,state,"EVIDENCE_DISPATCH_CANCELLED",{model_call_id:callId}); await this.store.save(c,state);
    });
  }
  private async getCall(id: string,executionLease?:string): Promise<Json> {
    const row = (await this.store.pool.query<CallSnapshot>(`
      SELECT c.*, r.state->>'status' AS run_status
      FROM verify_runtime.calls c JOIN verify_runtime.runs r ON r.id=c.run_id WHERE c.id=$1
    `, [id])).rows[0]!;
    if(this.config.registeredRunFence&&executionLease&&row.run_status==="ACTIVE"){
      // 允许旧调用结算，响应中的下一步提案只给当前领取者。新领取者可按原 command 取回。
      await this.store.transaction(async client=>{
        if(!await this.registeredReviewCurrent(client,row.run_id,executionLease)){
          const {state}=await this.store.lock(client,row.run_id);
          await this.cancelActiveRun(client,state,"REGISTERED_REVIEW_SUPERSEDED");row.run_status=state.status;
        }
      });
    }
    return this.callProjection(row);
  }
  private feedback(bundle:RunRow["bundle"],state: RunState, result: Json, progress: boolean): void {
    const pending=state.review_repair;
    if(pending?.status==="PENDING"&&(result.status==="NEEDS_REVISION"||result.status==="INVALID"&&result.repair_action)) {
      // 只复制 Runtime/解析器的诊断工作产物，不复制模型原文、权限或预测答案。
      // 原件在 calls/operations；失败说明在独立字段跨 READ 保留，不能被新工具回执冲掉。
      const issues=result.issues??result.validation_issues;
      const observation=(result.capability_gap_assessment as Json | undefined)?.registered_observation;
      pending.latest_rejection={rejected_ref:typeof result.rejected_ref==="string" ? result.rejected_ref : pending.latest_proposal_id,
        kind:result.status==="INVALID" ? "SCHEMA" : "SEMANTIC",issues:Array.isArray(issues) ? structuredClone(issues) : [],
        correction:typeof result.correction==="string" ? result.correction : null,
        ...(observation&&Array.isArray(issues)&&issues.length===1?{registered_observation:structuredClone(observation as Json)}:{}),
        ...(typeof result.error_code==="string" ? {error_code:result.error_code} : {}),
        ...(typeof result.draft_ref==="string" ? {draft_ref:result.draft_ref} : {})};
    }
    state.latest_feedback = result; state.decision_basis_revision += 1;
    state.no_progress = progress ? 0 : state.no_progress + 1;
    if (state.review_cycle) {
      state.review_cycle.decisions_completed = (state.review_cycle.decisions_completed ?? 0) + 1;
      // 同 Run 一次只允许一个未消费决策/工具操作；反馈结算时才将已预留修正
      // 数纳入完成快照。INVALID、拒绝及缓存命中也算消耗；UNKNOWN 不会走到这里。
      state.review_cycle.repair_calls_used=state.review_repair?.attempts_used??0;
      state.review_cycle.closure_calls_used = state.review_close_calls_reserved ?? 0;
      if ((state.review_close_calls_reserved ?? 0) > 0 && state.status === "ACTIVE") {
        state.status = "STOPPED"; state.stop_reason = "REVIEW_CLOSE_EXHAUSTED";
      }
    }
    const repair = state.review_repair ?? state.check_repair;
    // 第一次质量拒绝不被通用 no_progress 抢先终止；给出明确、有界的修正权利。
    // 最后一次机会被 READ/无效响应用完时也结束，不能重置计数再申请模型调用。
    if (repair?.status === "PENDING" && state.status === "ACTIVE") {
      if (repair.attempts_used >= repair.attempts_limit) {
        repair.status = "EXHAUSTED"; state.status = "STOPPED"; state.stop_reason = "CHECK_REPAIR_LIMIT";
      }
    } else if (state.no_progress >= state.limits.no_progress && state.status === "ACTIVE") {
      if(bundle.task_mode!=="RELEASE_VERIFICATION"||!canUseReviewClosure(bundle,state)) {
        state.status = "STOPPED"; state.stop_reason = "NO_PROGRESS_LIMIT";
      }
    }
  }
  private async markUnknown(id: string, callId: string, reason: string): Promise<void> {
    await this.store.transaction(async c => {
      const { state,bundle } = await this.store.lock(c, id);
      const changed = await c.query("UPDATE verify_runtime.calls SET status='UNKNOWN',error_code=$2 WHERE id=$1 AND status='DISPATCHED'", [callId, reason]);
      // reconciliation 读到过期后，回执可能先提交；已完成调用不能再被迟到扫描降级。
      if (changed.rowCount === 0) return;
      await c.query("UPDATE verify_runtime.outbox SET status='UNKNOWN' WHERE id=$1 AND status='DISPATCHED'", [callId]);
      let limitations:Json[]=[];
      if (state.status === "ACTIVE") {
        state.status = "BLOCKED"; state.stop_reason = reason;
        // 只重新核验此前收到的当前规则和结构原件。模型是否执行、费用及原回执仍然未知。
        // 新 Runtime 不能用更新后的 Business Pack 为旧 Run 补写业务材料，撤权也不得触发此步。
        if(state.config_digest===this.configDigest&&bundle.task_mode==="RELEASE_VERIFICATION"&&
          (reason==="MODEL_EXECUTION_UNCERTAIN"||reason==="MODEL_RECONCILIATION_UNAVAILABLE")){
          limitations=completeSourceContrastGaps(bundle,state,groundedRequirements(bundle,state));
          if(limitations.length)state.registered_contrast_limitations=limitations;
        }
      }
      await this.store.event(c, state, "MODEL_UNKNOWN", { model_call_id: callId, reason,
        ...(limitations.length?{registered_contrast_limitations:limitations}:{}) }); await this.store.save(c, state);
    });
  }
  private async reconcile(id: string): Promise<void> {
    const expired = await this.store.pool.query<{ id: string }>("SELECT id FROM verify_runtime.calls WHERE run_id=$1 AND status='DISPATCHED' AND deadline<now()", [id]);
    for (const call of expired.rows) await this.markUnknown(id, call.id, "MODEL_RECONCILIATION_UNAVAILABLE");
    await this.store.transaction(async c => {
      const {state} = await this.store.lock(c,id);
      const stale = await c.query<{id:string}>("UPDATE verify_runtime.operations SET status='UNKNOWN',result=$2 WHERE run_id=$1 AND status='DISPATCHED' AND deadline<now() RETURNING id",[id,{status:"UNKNOWN",error_code:"READ_RECONCILIATION_UNAVAILABLE"}]);
      for (const op of stale.rows) {
        await c.query("UPDATE verify_runtime.outbox SET status='UNKNOWN' WHERE id=$1",[op.id]);
        if (state.status === "ACTIVE") {state.status="BLOCKED";state.stop_reason="READ_RECONCILIATION_UNAVAILABLE";}
        await this.store.event(c,state,"READ_UNKNOWN",{operation_id:op.id});
      }
      if (stale.rowCount) await this.store.save(c,state);
    });
  }
  private semanticError(row: RunRow, p: RuntimeProposal): string | null {
    const s = row.state;
    if (row.bundle.task_mode === "EVIDENCE_REVIEW") {
      if (p.schema_version !== 2) return "PROFILE_PROPOSAL_MISMATCH";
      if (p.candidate_epoch !== s.candidate_epoch || p.based_on_decision_revision !== s.decision_basis_revision || p.context_view_ref !== contextRef(row.bundle, s)) return "STALE_DECISION";
      return evidenceProposalError(row.bundle, s, p);
    }
    if (p.schema_version !== (row.bundle.schema_version === 2 ? 3 : 1)) return "PROFILE_PROPOSAL_MISMATCH";
    const b = row.bundle;
    if (p.candidate_epoch !== s.candidate_epoch || p.based_on_decision_revision !== s.decision_basis_revision || p.context_view_ref !== contextRef(b, s)) return "STALE_DECISION";
    const evidence = new Set(evidenceRefs(b, s));
    if (p.requirement_refs.some(ref => !b.requirement_refs.includes(ref))) return "REQUIREMENT_OUT_OF_SCOPE";
    if (p.evidence_refs.some(ref => !evidence.has(ref)) || p.hypothesis_updates.some(h => h.evidence_refs.some(ref => !evidence.has(ref)))) return "EVIDENCE_NOT_OBSERVED";
    const hypotheses = new Set([...s.hypotheses.map(h => h.id), ...p.hypothesis_updates.map(h => h.id)]);
    if (p.hypothesis_refs.some(ref => !hypotheses.has(ref)) || new Set(p.hypothesis_updates.map(h => h.id)).size !== p.hypothesis_updates.length) return "HYPOTHESIS_REFERENCE_INVALID";
    if (p.schema_version === 3 && capabilityFirst(s) && p.hypothesis_updates.some(h=>b.requirement_refs.includes(h.id) || b.materials.some(m=>m.material_ref === h.id)))
      return "HYPOTHESIS_REFERENCE_NAMESPACE_COLLISION";
    if (p.action_kind === "READ") {
      const m = b.materials.find(m => m.material_ref === p.payload.material_ref);
      if (!m) return "MATERIAL_ACCESS_DENIED";
      if (p.payload.start_line > p.payload.end_line || p.payload.end_line - p.payload.start_line >= 200 || p.payload.end_line > m.content.split("\n").length) return "READ_RANGE_INVALID";
    }
    if (p.action_kind === "NOVEL_CHECK" && s.read_receipts.length === 0) return "CAPABILITY_GAP_GROUNDING_REQUIRED";
    if (p.action_kind === "CHECK_INTENT") {
      if (s.read_receipts.length === 0 || p.requirement_refs.length === 0 || p.evidence_refs.length === 0) return "CHECK_GROUNDING_REQUIRED";
      if (p.requirement_refs.some(ref => !groundedRequirements(b, s).includes(ref))) return "APPLICABLE_RULE_READ_REQUIRED";
      const caps = (b.catalog.capabilities ?? []) as Json[], scenarios = (b.catalog.scenarios ?? []) as Json[];
      if (!caps.some(c => c.id === p.payload.capability_ref) || !scenarios.some(c => c.id === p.payload.scenario_ref)) return "CAPABILITY_REFERENCE_INVALID";
    }
    if (p.schema_version === 3) return reviewProposalError(b, s, p, evidence, groundedRequirements(b, s));
    return null;
  }
  /** 结构、引用、选择与计划缺项共用有限账本；结构错误以已存 model-call 为根，成功不返还次数。 */
  private beginReviewRepair(state: RunState, proposalId: string, action:ReviewRepairAction): void {
    const previous=state.review_repair;
    state.review_repair={status:"PENDING",root_proposal_id:previous?.root_proposal_id ?? proposalId,
      latest_proposal_id:proposalId,attempts_used:previous?.attempts_used ?? 0,
      attempts_limit:previous?.attempts_limit ?? state.limits.plan_repairs ?? 0,
      // 计划/缺口修正中的改选只是前置步骤。绑定计划、有根据的缺口，或对仍有效
      // 原草案的明确审查可结束对应修正；后者只撤回草案之后的错误缺口声明。
      // 起初仅需修正选择的任务仍可在有效选择后结束。任何路径都不增加次数。
      pending_action:previous?.status==="PENDING"&&previous.pending_action&&previous.pending_action!=="SELECT_CAPABILITY"
        ? previous.pending_action : action};
  }
  /** 仅可修的规划工作产物错误开放修正；候选过期、访问拒绝、权限和来源故障不在此白名单。 */
  private reviewReferenceRepair(row: RunRow, p: RuntimeProposal, error: string): Json | undefined {
    if (row.bundle.task_mode !== "RELEASE_VERIFICATION" || p.schema_version !== 3 || !capabilityFirst(row.state) ||
        !["SELECT_CAPABILITY","PLAN_DRAFT","NOVEL_CHECK","REPORT_FINDING"].includes(p.action_kind)) return;
    const paths:Record<string,string>={HYPOTHESIS_REFERENCE_INVALID:"/hypothesis_refs",REQUIREMENT_OUT_OF_SCOPE:"/requirement_refs",
      EVIDENCE_NOT_OBSERVED:"/evidence_refs",PLAN_SELECTION_BINDING_MISMATCH:"/payload/draft",PLAN_CAPABILITY_SELECTION_REQUIRED:"/payload/draft/selection_ref",
      PLAN_HYPOTHESIS_UPDATE_NOT_ALLOWED:"/hypothesis_updates",SELECTION_HYPOTHESIS_UPDATE_NOT_ALLOWED:"/hypothesis_updates",
      CAPABILITY_GAP_HYPOTHESIS_UPDATE_NOT_ALLOWED:"/hypothesis_updates",
      FINDING_BASIS_STALE:"/payload/basis_ref",FINDING_HYPOTHESIS_UPDATE_NOT_ALLOWED:"/hypothesis_updates",
      FINDING_REQUIREMENT_SCOPE_INVALID:"/requirement_refs",FINDING_ORIGINAL_REFERENCES_REQUIRED:"/evidence_refs"};
    const path=paths[error];if(!path)return;
    this.beginReviewRepair(row.state,p.proposal_id,p.action_kind as ReviewRepairAction);
    if(p.action_kind==="REPORT_FINDING")return {status:"NEEDS_REVISION",error_code:error,
      issues:[{code:error,path,message:"只能引用当前 finding_assessment.basis；不得扩大要求、遗漏原件或同步改写假设。"}],
      current_basis_ref:assessPhaseFinding(row.bundle,row.state).basis?.ref??null,
      correction:"Use the exact current finding_assessment.basis ref. In the model action omit the outer requirement_refs, evidence_refs and hypothesis_updates; Runtime expands the verified originals. Summary and unresolved causes remain unverified annotations. Return a corrected action within the same finite repair allowance."};
    const selected=currentSelection(row.bundle,row.state);
    return {status:"NEEDS_REVISION",error_code:error,issues:[{code:error,path,message:"修正当前规划引用或绑定；不要修改要求、伪造假设或复用过期选择。"}],
      allowed_references:{hypothesis_refs:row.state.hypotheses.map(h=>({ref:h.id,status:h.status})),requirement_refs:row.bundle.requirement_refs,
        evidence_refs:evidenceRefs(row.bundle,row.state),selection:selected ? {ref:selected.ref,digest:selected.digest} : null},
      correction:"Keep reference types separate. Use registered hypothesis IDs, not rule/material IDs. Select a current capability before drafting. Return a complete corrected action; all repairs share the same finite allowance."};
  }
  /** 模型提案、假设更新、预算与 READ outbox 原子登记；假设只能保留为模型判断。 */
  async submit(id: string, input: unknown,executionLease?:string): Promise<Json> {
    await this.sourceAccess(id);
    const version = (input as {schema_version?:number})?.schema_version;
    const p: RuntimeProposal = version === 2 ? parseEvidenceDecisionProposal(input) : version === 3 ? parseReviewDecisionProposal(input) : parseDecisionProposal(input);
    const admitted = await this.store.transaction(async c => {
      const current = await this.registeredReviewCurrent(c,id,executionLease);
      const row = await this.store.lock(c, id); const s = row.state;
      if (!current) {
        await this.cancelActiveRun(c, s, "REGISTERED_REVIEW_SUPERSEDED");
        return null;
      }
      const old = (await c.query<OperationRow>("SELECT * FROM verify_runtime.operations WHERE run_id=$1 AND proposal_id=$2", [id, p.proposal_id])).rows[0];
      if (old) { requireThat(canonical(old.proposal) === canonical(p), "PROPOSAL_ID_CONFLICT"); return old.id; }
      this.active(row);
      const call = (await c.query<CallRow>("SELECT * FROM verify_runtime.calls WHERE run_id=$1 AND status='COMPLETED' AND applied=false AND proposal->>'proposal_id'=$2", [id, p.proposal_id])).rows[0];
      requireThat(call && canonical(call.proposal) === canonical(p), "PROPOSAL_NOT_FROM_REGISTERED_CALL");
      let error = this.semanticError(row, p);
      const opId = randomUUID();
      const key = p.action_kind === "READ" ? digest({ epoch: s.candidate_epoch, action: p.action_kind, payload: p.payload,
        ...(row.bundle.task_mode === "EVIDENCE_REVIEW" ? { material_sha256: row.bundle.materials.find(m => m.material_ref === p.payload.material_ref)?.sha256 ?? null, manifest_sha256: row.bundle.authorized_manifest.sha256 } : {}) }) : digest({ proposal_id: p.proposal_id });
      const cached = (await c.query<OperationRow>("SELECT * FROM verify_runtime.operations WHERE run_id=$1 AND operation_key=$2 AND status IN ('COMPLETED','REJECTED')", [id, key])).rows[0];
      if (cached && !error) {
        const updated = [...s.hypotheses];
        for (const h of (p.schema_version !== 2 ? p.hypothesis_updates : [])) {
          const index = updated.findIndex(old => old.id === h.id);
          if (index >= 0) updated[index] = structuredClone(h); else updated.push(structuredClone(h));
        }
        requireThat(updated.length <= 32, "HYPOTHESIS_LIMIT");
        s.hypotheses = updated;
        await c.query("UPDATE verify_runtime.calls SET applied=true WHERE id=$1", [call.id]);
        const reused = { status: "CACHE_REUSED", original_operation_id: cached.id, result: cached.result };
        if(row.bundle.task_mode==="RELEASE_VERIFICATION"&&capabilityFirst(s)&&cached.result&&
          verifiedReadReceipt(row.bundle,s,cached.result)&&s.read_receipts.some(r=>digest(r)===digest(cached.result)))
          s.working_evidence_focus=String(cached.result.receipt_ref);
        // 新提案有自己的回执映射，传输重放可找回它；原材料仍只读取、计费一次。
        await c.query("INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status,result) VALUES($1,$2,$3,$4,$5,'COMPLETED',$6)",
          [opId, id, p.proposal_id, digest({ cached_proposal_id: p.proposal_id }), p, reused]);
        this.feedback(row.bundle,s,reused,false);
        await this.store.event(c, s, "READ_CACHE_REUSED", { operation_id: opId, original_operation_id: cached.id, proposal_id: p.proposal_id }); await this.store.save(c, s); return opId;
      }
      if (!error && p.action_kind === "READ" && s.reads_used >= s.limits.reads) error = "READ_BUDGET_EXHAUSTED";
      let status = "COMPLETED", result: Json | null;
      let reviewProgress = false;
      if (error) {
        status = "REJECTED"; result = { status, error_code: error, rejected_action: { action_kind: p.action_kind, payload: p.payload } };
        if (error === "READ_RANGE_INVALID" && p.action_kind === "READ") {
          const lines = row.bundle.materials.find(m => m.material_ref === p.payload.material_ref)!.content.split("\n").length;
          result.allowed_range = { start_line: 1, end_line: lines, max_span: 200 };
          result.correction = "READ counts lines in the selected material itself. Diff @@ hunk numbers are source coordinates, not READ coordinates. Choose a range inside allowed_range or a different material.";
        }
        if(p.schema_version===3&&p.action_kind==="READ"&&s.reads_used>=s.limits.reads&&
          ["READ_BUDGET_EXHAUSTED","REVIEW_ACTION_NOT_AVAILABLE"].includes(error))
          result.correction="The new-read allowance is exhausted. Use a listed exact RECALL_RECEIPT only if its omitted details could change your decision. Otherwise choose another allowed action or stop with the gap recorded.";
        if (error === "APPLICABLE_RULE_READ_REQUIRED" && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.schema_version !== 2) {
          const releaseBundle = row.bundle;
          result.missing_rule_reads = (releaseBundle.catalog.requirements as Json[]).filter(r => p.requirement_refs.includes(String(r.id)) &&
            !groundedRequirements(releaseBundle, s).includes(String(r.id))).map(r => r.material_ref);
          result.correction = "Read the complete applicable rule excerpt before proposing assertions. A rule title or a baseline behavior is not the contract text.";
        }
        if (error === "CAPABILITY_GAP_GROUNDING_REQUIRED") result.correction = "Read a relevant rule or implementation material before claiming a capability gap. Inspect the registered planning contract; an unexecuted prerequisite is not a missing interface.";
        if (error === "DIRECTION_FOCUS_REQUIREMENT_MISMATCH") result.correction = "Use the selected question ID as focus, include its eligible focus_requirement_ref, and cite the same diff in that question and its OPEN hypothesis.";
        if (error === "DIRECTION_DIRECT_OBSERVATION_REQUIRED") result.correction = "Use a listed direction_requirement_refs value for the source change. Keep all other obligations open.";
        if (error === "FOCUSED_RULE_READ_REQUIRED") result.correction = "Use the READ window for the rule selected by the current question. The other requirements remain open.";
        if(error==="HTTP_REPLAY_CHOICE_MISMATCH"&&row.bundle.task_mode==="EVIDENCE_REVIEW"&&row.bundle.scope==="LOCAL_COMPONENT_OBSERVATION"&&p.schema_version===2&&p.action_kind==="PROPOSE_EVIDENCE_RESPONSE"){
          result.issues=assessHttpChoice(observedHttpReplay(row.bundle,s)!,p.payload.http_replay_choice).issues;
        }
        if (error==="LOOKUP_ASSESSMENT_MISMATCH" && row.bundle.task_mode==="EVIDENCE_REVIEW" && p.schema_version===2 && p.action_kind==="PROPOSE_EVIDENCE_RESPONSE") {
          result.issues=lookupIssues(observedComponent(row.bundle,s)!,p.payload.lookup_assessment,this.config.plannerPrompt===lookupControlProfile);
          result.correction="Recheck the indicated source cells against the original key rule; preserve the supported fields.";
        }
        if (error === "NATIVE_REPLAY_ASSESSMENT_MISMATCH" && row.bundle.task_mode === "EVIDENCE_REVIEW" && p.schema_version === 2) {
          result.issues = nativeReplayResponseIssues(row.bundle,s,p);
          result.correction = "Correct the disputed fields using the registered receipts. Preserve supported fields and cite each item's own material and location.";
        }
        if (p.schema_version === 3 && p.action_kind === "CLARIFY") result.correction = "Inspect clarification_policy.targets and name only an eligible requirement with a concrete missing human decision. An unknown execution result within empirical_scope is an experiment question. STOP remains available; no plan is automatically accepted.";
        if (p.schema_version === 3 && !result.correction) result.correction = "Inspect review_basis, allowed_actions and the exact plan reference. Resolve missing/conflicting requirements by READ or CLARIFY; a new observation or changed hypothesis requires a freshly compiled plan.";
        const repair=this.reviewReferenceRepair(row,p,error);if(repair)result={...result,...repair};
      }
      else if (p.action_kind === "READ") { status = "QUEUED"; result = null; s.reads_used += 1; }
      else if (p.schema_version === 3 && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.action_kind === "UPDATE_DIRECTION") {
        const cycle = s.review_cycle!;
        const question=p.decision_frame.unresolved_questions.find(q=>q.id===p.decision_frame.selected_question_id)!;
        const focusDiffRefs=row.bundle.changes.map(change=>String(change.diff_material_ref)).filter(ref=>
          question.evidence_refs.includes(ref)&&p.hypothesis_updates.some(h=>h.status==="OPEN"&&h.evidence_refs.includes(ref)));
        // 有新依据/实质假设变化才算进展；重复解释不会无限刷新 no_progress。
        reviewProgress = p.hypothesis_updates.some(h => digest(s.hypotheses.find(old => old.id === h.id) ?? null) !== digest(h));
        // 保留 Agent 为当前调查方向声明的规则引用。它只帮助排序取证，业务规则仍要通过 READ 核对。
        cycle.directions = [...cycle.directions, { proposal_id: p.proposal_id, focus: p.payload.focus,
          evidence_refs: p.evidence_refs, requirement_refs: p.requirement_refs,
          ...(p.payload.focus_requirement_ref?{focus_requirement_ref:p.payload.focus_requirement_ref,focus_diff_refs:focusDiffRefs}:{}),
          observation_basis_digest: reviewObservationBasis(row.bundle, s) }].slice(-8);
        // 定向补齐假设只消费本次已预留的修正调用；不返还次数，也不把选择问题标成已解决。
        // 后面的统一假设更新会改变 basis，旧 selection/draft 随即失效；需用剩余额度重新选择。
        if (s.review_repair?.status === "PENDING") delete s.review_repair.hypothesis_grounding;
        result = { status: "DIRECTION_UPDATED", focus: p.payload.focus, hypothesis_status: "PROPOSED_NOT_VERIFIED",
          review_basis: assessReviewBasis(row.bundle, s.planning_confirmation), business_executed: false };
      }
      else if (p.schema_version === 3 && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.action_kind === "SELECT_CAPABILITY") {
        const assessment=assessCapabilitySelection(row.bundle,s,p,groundedRequirements(row.bundle,s),new Set(evidenceRefs(row.bundle,s)));
        if (assessment.status === "NEEDS_REVISION") {
          this.beginReviewRepair(s,p.proposal_id,"SELECT_CAPABILITY");status="REJECTED";
          // 只有这个单一缺项允许先改方向：其余门槛均已核验，目标是受信回执中的既有 OPEN 假设与实际 diff。
          // 标记写入 repair 账本而非 latest_feedback，后续 READ 或进程重启不会丢失，也不能扩充预算。
          if (assessment.issues.length === 1 && assessment.issues[0]!.code === "SELECTION_HYPOTHESIS_NOT_CHANGE_GROUNDED")
            s.review_repair!.hypothesis_grounding = { hypothesis_ref:p.payload.selection.hypothesis_ref, diff_ref:p.payload.selection.diff_ref };
          result={status:"NEEDS_REVISION",issues:assessment.issues,
            ...(s.review_repair!.hypothesis_grounding ? { hypothesis_grounding:s.review_repair!.hypothesis_grounding } : {}),
            correction:s.review_repair!.hypothesis_grounding
              ? "Use UPDATE_DIRECTION to update only hypothesis_grounding.hypothesis_ref as OPEN and cite hypothesis_grounding.diff_ref. This consumes the same repair allowance; then SELECT_CAPABILITY again. Do not modify unrelated hypotheses or claim verification."
              : "Submit a complete capability selection using an existing OPEN hypothesis, a fully-read eligible rule, observed diff and actual capability output. Fix the reported paths; do not invent inputs, tools or authority."};
        } else {
          const binding=assessment.binding!,basis=reviewPlanBasis(row.bundle,s);
          const timing=binding.observation_timing?{observation_timing:binding.observation_timing}:{};
          const selectionDigest=digest({basis,selection:p.payload.selection,contract_digest:binding.contract_digest});
          const previous=s.review_cycle!.selection;
          const selection={ref:"selection:"+opId,digest:selectionDigest,basis_digest:basis,status:"BOUND_CAPABILITY" as const,
            proposal:structuredClone(p),capability_ref:binding.capability_ref,requirement_ref:binding.requirement_ref,
            hypothesis_ref:binding.hypothesis_ref,diff_ref:binding.diff_ref,observation_field:binding.observation_field,
            contract_digest:binding.contract_digest,...timing};
          s.review_cycle!.selection=selection;
          if(s.review_repair){
            if(s.review_repair.status!=="PENDING"||!s.review_repair.pending_action||s.review_repair.pending_action==="SELECT_CAPABILITY") {
              s.review_repair.status="SATISFIED";s.review_repair.latest_proposal_id=p.proposal_id;
            }
            // 改选另一个已有关联的假设也能修复选择；成功后旧定向修正目标不再适用。
            delete s.review_repair.hypothesis_grounding;
          }
          reviewProgress=previous?.digest!==selectionDigest;
          result={status:"CAPABILITY_SELECTED",selection_ref:selection.ref,selection_digest:selection.digest,selection,
            semantic_correctness:"NOT_ESTABLISHED",execution_authorized:false,current_candidate_coverage:[],next_step:"PLAN_SELECTED_CAPABILITY"};
        }
      }
      else if(p.schema_version===3&&row.bundle.task_mode==="RELEASE_VERIFICATION"&&capabilityFirst(s)&&p.action_kind==="NOVEL_CHECK") {
        const assessment=assessCapabilityGap(row.bundle,s,p,groundedRequirements(row.bundle,s),new Set(evidenceRefs(row.bundle,s)));
        if(assessment.status==="NEEDS_REVISION") {
          this.beginReviewRepair(s,p.proposal_id,"NOVEL_CHECK");status="REJECTED";
          if(assessment.issues.length===1&&assessment.issues[0]!.code==="CAPABILITY_GAP_HYPOTHESIS_NOT_GROUNDED"&&
              p.payload.gap_spec&&s.hypotheses.some(h=>h.id===p.payload.gap_spec!.hypothesis_ref&&h.status==="OPEN"))
            s.review_repair!.hypothesis_grounding={hypothesis_ref:p.payload.gap_spec.hypothesis_ref,diff_ref:p.payload.gap_spec.diff_ref};
          result={status:"NEEDS_REVISION",issues:assessment.issues,capability_gap_assessment:assessment,
            ...(s.review_repair!.hypothesis_grounding ? {hypothesis_grounding:s.review_repair!.hypothesis_grounding} : {}),
            correction:"Identify a concrete unsupported interface dimension using gap_spec, or continue planning with the current supported capability. Needing an experiment/result or execution permission is not a capability gap. A limitation of one interface is not proof of a global gap. Preserve requirements; use the same remaining repair allowance. Return a complete action."};
        } else {
          if(s.review_repair){s.review_repair.status="SATISFIED";s.review_repair.latest_proposal_id=p.proposal_id;}
          result={status:"PROPOSED_ONLY",action_kind:p.action_kind,proposal:p.payload,capability_gap_assessment:assessment,
            trusted_capability_gap:false,trusted_finding:false,external_message_sent:false,experiment_executed:false};
          s.status="BLOCKED";s.stop_reason="CAPABILITY_GAP";
        }
        // 接口缺项不改写假设或选择；纠错后仍可用原选择起草，不凭模型文字制造新证据。
      }
      else if (p.schema_version === 3 && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.action_kind === "REOPEN_PLANNING") {
        // 主图明确指出当前产物的具体问题后才重新开放；原件留在 operations，
        // 状态投影只撤销其当前资格。理由不是新事实，不能刷新无进展或退还额度。
        const cycle=s.review_cycle!;
        cycle.reopen_count=(cycle.reopen_count ?? 0)+1;
        cycle.last_reopening={operation_id:opId,...p.payload};
        if (p.payload.target === "CAPABILITY") cycle.selection!.status="REOPENED";
        if (cycle.draft) cycle.draft.status="REOPENED";
        result={status:"PLANNING_REOPENED",...p.payload,reopen_count:cycle.reopen_count,
          execution_authorized:false,current_candidate_coverage:[],
          next_step:p.payload.target === "CAPABILITY" ? "SELECT_CAPABILITY" : "PLAN_DRAFT"};
        reviewProgress=false;
      }
      else if (p.schema_version === 3 && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.action_kind === "PLAN_DRAFT") {
        // Registry 只调用该任务已绑定能力的编译器。草案编译与获准派发仍是两个动作。
        const registry = planningForBundle(row.bundle);
        const compiled = registry.compile(row.bundle, p, s.planning_confirmation);
        const fixtureIssues = compiled.status === "BOUND_PLAN" && capabilityFirst(s)
          ? [...assessDraftSourceContrast(row.bundle, s, p.payload.draft),
            ...registry.assessCompiledReachability(row.bundle, compiled.binding?.compiled_plan)] : [];
        // 草案需要能到达并区分变更处。原模型提案、确切缺项和修正预算沿用同一账本。
        const compilation: typeof compiled = fixtureIssues.length
          ? { ...compiled, status: "NEEDS_REVISION", proposal: null, issues: fixtureIssues } : compiled;
        const previous = s.review_cycle!.draft;
        const nextHypotheses = [...s.hypotheses.filter(h => !p.hypothesis_updates.some(next => next.id === h.id)), ...p.hypothesis_updates];
        const basis = reviewPlanBasis(row.bundle, { ...s, hypotheses: nextHypotheses });
        const phase = "phase_plan" in compilation ? compilation.phase_plan : undefined;
        const planningSemantics="planning_semantics" in compilation ? compilation.planning_semantics : undefined;
        const baselineSourceReview=compilation.binding?.compiled_plan?.baseline_source_review as Json|undefined;
        const selected=currentSelection(row.bundle,s);
        const planDigest = digest({ basis, draft: p.payload.draft, compiled: compilation.proposal?.payload ?? null, phase: phase ?? null,
          ...(baselineSourceReview?{baseline_source_review:baselineSourceReview}:{}),
          ...(capabilityFirst(s) ? {selection:selected ? {ref:selected.ref,digest:selected.digest} : null} : {}) });
        // 操作 ID/选择回执 ID 改变不等于计划进步；比较实质内容，防止 reopen 后
        // 复制同一草案仅靠新身份重置无进展计数。原 digest 仍用于不可变引用绑定。
        const {selection_ref: _selectionRef,selection_digest:_selectionDigest,...substance}=p.payload.draft;
        const fingerprint=digest({basis,draft:substance,selection:selected?.digest ?? null});
        const record = { ref: "plan:" + opId, digest: planDigest, basis_digest: basis, status: compilation.status,
          proposal: structuredClone(p), compiled: compilation.proposal, ...(phase ? { phase_plan: phase } : {}),
          ...(baselineSourceReview?{baseline_source_review:baselineSourceReview}:{}),
          ...(planningSemantics ? {planning_semantics:planningSemantics} : {}),progress_fingerprint:fingerprint,issues: compilation.issues };
        s.review_cycle!.draft = record;
        reviewProgress = previous?.progress_fingerprint ? previous.progress_fingerprint !== fingerprint : previous?.digest !== planDigest;
        if (compilation.status === "NEEDS_REVISION") {
          this.beginReviewRepair(s,p.proposal_id,"PLAN_DRAFT");
          status = "REJECTED";
          result = { status: "NEEDS_REVISION", draft_ref: record.ref, draft_digest: planDigest,
            issues: compilation.issues, quality: "quality" in compilation ? compilation.quality ?? null : null, binding: "binding" in compilation ? compilation.binding ?? null : null,
            correction: "Submit a COMPLETE replacement draft, not a field-only patch. Fix the fields listed in issues and retain all other applicable fields. Propose inputs, controls and B/C forecasts; assertions must follow the read rules and any registered normative_assertions. Do not relax a registered assertion to match a predicted failure. The compiler never fabricates candidate observations." };
        } else {
          if (s.review_repair) { s.review_repair.status = "SATISFIED"; s.review_repair.latest_proposal_id = p.proposal_id; }
          result = { status: "BOUND_PLAN", draft_ref: record.ref, draft_digest: planDigest, compiled_check: compilation.proposal?.payload ?? null, compiled_phase_plan: phase ?? null,
            planning_semantics:planningSemantics ?? null,
            ...(baselineSourceReview?{baseline_source_review:baselineSourceReview}:{}),
            semantic_correctness: "NOT_ESTABLISHED", execution_authorized: false, current_candidate_coverage: [],
            next_step: "MAIN_AGENT_REVIEW_REQUIRED" };
        }
      }
      else if (p.schema_version === 3 && row.bundle.task_mode === "RELEASE_VERIFICATION" && p.action_kind === "ACCEPT_PLAN") {
        const draft = s.review_cycle!.draft!;
        const retained=canReviewRetainedPlan(row.bundle,s) ? {
          method:"WITHDRAW_REJECTED_GAP_BY_REVIEWING_ORIGINAL_PLAN",root_proposal_id:s.review_repair!.root_proposal_id,
          rejected_gap_ref:s.review_repair!.latest_proposal_id,original_plan_ref:draft.ref,original_plan_digest:draft.digest} : null;
        if(retained) {
          // submit 已重验 ACL、版本、当前选择与草案依据。只完成这次显式审查；
          // 原拒绝、原计划和实际修正消耗不覆盖、不返还，也不生成新的计划身份。
          s.review_repair!.status="SATISFIED";s.review_repair!.latest_proposal_id=p.proposal_id;
          await this.store.event(c,s,"REJECTED_GAP_WITHDRAWN_BY_PLAN_REVIEW",{...retained,operation_id:opId});
        }
        const phaseScope=phasePlanReviewScope(row.bundle,s);
        s.review_cycle!.accepted_plan_ref = draft.ref;
        result = { status: "PLAN_ACCEPTED_FOR_REVIEW", draft_ref: draft.ref, draft_digest: draft.digest,
          ...(retained ? {repair_resolution:retained} : {}),
          compiled_check: draft.compiled?.payload ?? null, compiled_phase_plan: draft.phase_plan ?? null, semantic_correctness: "NOT_ESTABLISHED", experiment_executed: false,
          planning_semantics:draft.planning_semantics ?? null,
          ...(draft.baseline_source_review?{baseline_source_review:draft.baseline_source_review}:{}),
          ...(phaseScope?{phase_plan_review_scope:phaseScope}:{}),
          remaining_requirement_refs: row.bundle.requirement_refs.filter(ref => !(draft.compiled?.requirement_refs ?? [draft.phase_plan?.requirement_ref]).includes(ref)),
          final_eligibility: finalEligibility() };
        s.status = "PLANNED"; s.stop_reason = "SCOPED_PLAN_ACCEPTED";
        reviewProgress = true;
      }
      else if (p.schema_version===3 && row.bundle.task_mode==="RELEASE_VERIFICATION" && p.action_kind==="REPORT_FINDING") {
        // Graph 仅交接提案。submit 已重新授权来源，在同一行锁下重新核验原件；
        // 把可复核事实和未验证模型注解分开持久化，不把“怀疑根因”写成受信事实。
        const assessment=assessPhaseFinding(row.bundle,s);
        requireThat(assessment.basis?.ref===p.payload.basis_ref,"FINDING_BASIS_STALE");
        const ref="finding:"+opId;
        s.review_cycle!.registered_finding_ref=ref;
        if(s.review_repair){s.review_repair.status="SATISFIED";s.review_repair.latest_proposal_id=p.proposal_id;}
        result={status:"SCOPED_FINDING_REGISTERED_FOR_REVIEW",finding:{ref,basis:assessment.basis,
          model_note:{summary:p.payload.summary,unresolved_causes:p.payload.unresolved_causes,authority:"UNVERIFIED_MODEL_ANNOTATION"}},
          repair_authorized:false,release_authorized:false,final_eligibility:finalEligibility()};
        s.status="STOPPED";s.stop_reason="SCOPED_FINDING_REGISTERED";reviewProgress=true;
        await this.store.event(c,s,"SCOPED_FINDING_REGISTERED",{finding_ref:ref,basis_ref:assessment.basis.ref,operation_id:opId});
      }
      else if(p.action_kind==="PROPOSE_FOLLOWUP"&&row.bundle.task_mode==="EVIDENCE_REVIEW"&&row.bundle.scope==="LOCAL_PLAN_FORECAST_REVIEW"){
        const {proposal}=assessForecastFollowup(row.bundle,s,p.payload);
        requireThat(proposal,"FORECAST_FOLLOWUP_NOT_GROUNDED");
        result={status:"PROPOSED",followup:proposal,trusted_finding:false};
        s.status="PLANNED";s.stop_reason="INVESTIGATION_FOLLOWUP_PROPOSED";
      }
      else if (p.action_kind === "PROPOSE_EVIDENCE_RESPONSE" && row.bundle.task_mode === "EVIDENCE_REVIEW") {
        const observed = observedComponent(row.bundle,s);
        const pairedReplay = observedNativeReplay(row.bundle,s);
        result = { status: "PROPOSED", evidence_response: buildEvidenceResponse(row.bundle, s, p, opId), trusted_finding: false,
          ...(observed ? { independent_component_observation:observed } : {}),
          ...(row.bundle.scope==="LOCAL_COMPONENT_OBSERVATION"&&row.bundle.materials[0]?.kind===httpReplayKind?
            {http_followup:assessHttpChoice(observedHttpReplay(row.bundle,s)!,p.payload.http_replay_choice).proposal}:{}),
          ...(pairedReplay ? { independent_native_replay_observation:pairedReplay } : {}) };
        s.status = "PLANNED"; s.stop_reason = "EVIDENCE_RESPONSE_PROPOSED";
      }
      else if (p.action_kind === "CHECK_INTENT" && row.bundle.task_mode === "RELEASE_VERIFICATION") {
        // 传输 Schema 允许旧的笼统 CHECK；业务规划完整性在此一次返回全部缺项。
        // Runtime 不替模型补预期答案，且结构完整与业务正确性/可派发性分别记账。
        const structure = assessCheckQuality(row.bundle, p);
        const binding = assessCheckBinding(row.bundle, p, capabilityContract);
        const quality = { ...structure, policy_version: "check-binding-v2",
          status: structure.issues.length || binding.issues.length ? "NEEDS_REVISION" : "STRUCTURALLY_COMPLETE",
          issues: [...structure.issues, ...binding.issues], binding_status: binding.status };
        const previous = s.check_repair;
        const lineage = { root_proposal_id: previous?.root_proposal_id ?? p.proposal_id,
          previous_proposal_id: previous?.latest_proposal_id ?? null,
          attempt: previous?.attempts_used ?? 0, limit: previous?.attempts_limit ?? s.limits.plan_repairs ?? 0 };
        if (quality.status === "NEEDS_REVISION") {
          error = "CHECK_SPEC_INCOMPLETE"; status = "REJECTED";
          s.check_repair = { status: "PENDING", root_proposal_id: lineage.root_proposal_id,
            latest_proposal_id: p.proposal_id, attempts_used: lineage.attempt, attempts_limit: lineage.limit,
            latest_proposal: structuredClone(p), quality: { ...quality } };
          result = { status: "NEEDS_REVISION", error_code: error, quality, repair: lineage,
            rejected_action: { action_kind: p.action_kind, payload: p.payload },
            correction: "Use the issue paths to revise check_spec. Specify a registered stage, concrete inputs, observations from registered fact sources, rule-backed expectations and a discriminating control. Repair requests consume the reserved bounded model-call allowance. Structural completion does not establish correctness or permit execution." };
        } else {
          if (previous) {
            previous.status = "SATISFIED"; previous.latest_proposal_id = p.proposal_id;
            previous.latest_proposal = structuredClone(p); previous.quality = { ...quality };
          }
          result = { status: "PROPOSED_ONLY", check_intent: p.payload, requirement_refs: p.requirement_refs,
            quality, binding, repair: lineage,
            gaps: ["CAPABILITY_NOT_DISPATCH_ENABLED", "NO_CURRENT_CANDIDATE_CHECK_RESULT"] };
          s.status = "PLANNED"; s.stop_reason = "PLANNING_SLICE_COMPLETE";
        }
      } else if (p.action_kind === "REQUEST_FINAL") { result = { status: "NOT_ELIGIBLE", ...finalEligibility() }; }
      else if (p.action_kind === "STOP") {
        const recheck=row.bundle.task_mode==="RELEASE_VERIFICATION"&&row.bundle.repair_recheck_source;
        result = {status:"STOPPED",reason:p.payload.reason,
          ...(recheck?{repair_recheck_read_status:repairRecheckReadStatus(row.bundle as ReleaseBundle,s)}:{})};
        s.status = "STOPPED"; s.stop_reason = p.payload.reason;
      }
      else {
        result = { status: "PROPOSED_ONLY", action_kind: p.action_kind, proposal: p.payload,
          trusted_finding: false, external_message_sent: false, experiment_executed: false };
        if (p.action_kind === "CLARIFY" || p.action_kind === "NOVEL_CHECK") { s.status = "BLOCKED"; s.stop_reason = p.action_kind === "CLARIFY" ? "CLARIFICATION_REQUIRED" : "CAPABILITY_GAP"; }
      }
      // 错误动作不接受其假设更新；成功动作的更新仍标为 proposal，不能升级业务事实。
      if (!error) for (const h of (p.schema_version !== 2 ? p.hypothesis_updates : [])) { s.hypotheses = [...s.hypotheses.filter(old => old.id !== h.id), structuredClone(h)]; }
      if (!error && p.schema_version === 3) s.review_cycle!.last_frame = structuredClone(p.decision_frame);
      requireThat(s.hypotheses.length <= 32, "HYPOTHESIS_LIMIT");
      await c.query("INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status,result) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [opId, id, p.proposal_id, error ? digest({ rejected: p.proposal_id }) : key, p, status, result]);
      await c.query("UPDATE verify_runtime.calls SET applied=true WHERE id=$1", [call.id]);
      if (status === "QUEUED") await c.query("INSERT INTO verify_runtime.outbox(id,run_id,kind,status) VALUES($1,$2,'READ','PENDING')", [opId, id]);
      else this.feedback(row.bundle,s,result!,!error && (reviewProgress || ["CHECK_INTENT", "PROPOSE_EVIDENCE_RESPONSE"].includes(p.action_kind)));
      await this.store.event(c, s, "PROPOSAL_REGISTERED", { proposal_id: p.proposal_id, operation_id: opId, status });
      await this.store.save(c, s); return opId;
    });
    requireThat(admitted, "RUN_NOT_ACTIVE");
    await this.drainReads(id,executionLease);
    return this.operation(id, admitted);
  }
  /** 停止 Run 时原子撤回所有尚未跨过派发边界的 READ，包括正在事务外查权限的那一项。 */
  private async cancelQueuedReads(client:PoolClient,id:string,onlyOperation?:string) {
    await client.query(`WITH cancelled AS (
      UPDATE verify_runtime.operations SET status='CANCELLED',read_preparation_id=NULL,deadline=NULL,
        result='{"status":"CANCELLED","error_code":"AUTHORIZATION_REVOKED","dispatched":false}'::jsonb
      WHERE run_id=$1 AND status='QUEUED' AND proposal->>'action_kind'='READ' AND ($2::uuid IS NULL OR id=$2) RETURNING id
    ) UPDATE verify_runtime.outbox SET status='CANCELLED' WHERE id IN (SELECT id FROM cancelled)`,[id,onlyOperation??null]);
  }

  /** 准备可能在上游不可用或进程中断时耗尽。此时能确定工具请求尚未发出，记录明确的停止原因。 */
  private async endReadPreparation(client:PoolClient,state:RunState,opId:string,error:string,revoke:boolean) {
    const status=revoke?"CANCELLED":"REJECTED",result={status,error_code:error,dispatched:false};
    await client.query("UPDATE verify_runtime.operations SET status=$2,result=$3,read_preparation_id=NULL,deadline=NULL WHERE id=$1",
      [opId,status,result]);
    await client.query("UPDATE verify_runtime.outbox SET status=$2 WHERE id=$1",[opId,revoke?"CANCELLED":"DONE"]);
    state.status=revoke?"CANCELLED":"STOPPED";state.stop_reason=error;state.latest_feedback=result;state.decision_basis_revision++;
    await this.cancelQueuedReads(client,state.run_id);
    await this.store.event(client,state,"READ_STOPPED_BEFORE_DISPATCH",{operation_id:opId,error_code:error});
    await this.store.save(client,state);
  }

  /** 只领取最早的 READ 以核对来源权限。保留 QUEUED/PENDING，暂时领取的标识只在数据库内流转。 */
  private async prepareNextRead(id:string,executionLease?:string) {
    return this.store.transaction(async c => {
      const current = await this.registeredReviewCurrent(c,id,executionLease);
      const row = await this.store.lock(c, id);
      if (!current) await this.cancelActiveRun(c, row.state, "REGISTERED_REVIEW_SUPERSEDED");
      const queued = await c.query<OperationRow&{waiting:boolean;read_preparations:number}>(`SELECT *,COALESCE(deadline>clock_timestamp(),false) AS waiting
        FROM verify_runtime.operations WHERE run_id=$1 AND proposal->>'action_kind'='READ' AND status IN ('QUEUED','DISPATCHED') ORDER BY created_at,id`, [id]);
      const inFlight=queued.rows.some(op=>op.status==="DISPATCHED");
      for (const op of queued.rows) {
        if (op.status!=="QUEUED") continue;
        if (row.state.status !== "ACTIVE" || row.state.config_digest !== this.configDigest) {
          await this.cancelQueuedReads(c,id);return null;
        }
        if(op.proposal.candidate_epoch!==row.state.candidate_epoch){await this.cancelQueuedReads(c,id,op.id);continue;}
        if(inFlight||op.waiting)return null;
        if(op.read_preparations>=maxReadPreparations){
          await this.endReadPreparation(c,row.state,op.id,"READ_AUTHORIZATION_ATTEMPTS_EXHAUSTED",false);return null;
        }
        const preparation:ReadPreparation={id:op.id,token:randomUUID(),epoch:row.state.candidate_epoch};
        await c.query(`UPDATE verify_runtime.operations SET read_preparation_id=$2,read_preparations=read_preparations+1,
          deadline=clock_timestamp()+interval '90 seconds' WHERE id=$1`,[op.id,preparation.token]);
        await this.store.event(c, row.state, "READ_AUTHORIZATION_STARTED", {operation_id:op.id,attempt:op.read_preparations+1});
        await this.store.save(c,row.state);
        return {op,bundle:row.bundle,preparation};
      }
      return null;
    });
  }
  /** 查完来源权限以后再锁注册审查和 Run。在这之前换 PR、撤回或换领都能阻止工具派发。 */
  private async admitPreparedRead(id:string,p:ReadPreparation,error:RuntimeError|null,executionLease?:string) {
    return this.store.transaction(async c=>{
      const current=await this.registeredReviewCurrent(c,id,executionLease);
      const {state}=await this.store.lock(c,id);
      if(!current)await this.cancelActiveRun(c,state,"REGISTERED_REVIEW_SUPERSEDED");
      const op=(await c.query<{read_preparations:number}>(`SELECT read_preparations FROM verify_runtime.operations
        WHERE id=$1 AND run_id=$2 AND status='QUEUED' AND read_preparation_id=$3 AND deadline>clock_timestamp()`,
      [p.id,id,p.token])).rows[0];
      if(!op)return false;
      if(state.status!=="ACTIVE"||state.config_digest!==this.configDigest){
        await this.cancelQueuedReads(c,id);return false;
      }
      if(state.candidate_epoch!==p.epoch){await this.cancelQueuedReads(c,id,p.id);return false;}
      if(error){
        if(error.statusCode>=500&&op.read_preparations<maxReadPreparations){
          await c.query(`UPDATE verify_runtime.operations SET read_preparation_id=NULL,deadline=clock_timestamp()+interval '5 seconds'
            WHERE id=$1`,[p.id]);
          await this.store.event(c,state,"READ_AUTHORIZATION_DEFERRED",{operation_id:p.id,error_code:error.code,attempt:op.read_preparations});
          await this.store.save(c,state);
        }else await this.endReadPreparation(c,state,p.id,error.statusCode>=500?"READ_AUTHORIZATION_ATTEMPTS_EXHAUSTED":error.code,
          error.statusCode===403);
        return false;
      }
      await c.query(`UPDATE verify_runtime.operations SET status='DISPATCHED',read_preparation_id=NULL,
        deadline=clock_timestamp()+interval '30 seconds' WHERE id=$1`,[p.id]);
      await c.query("UPDATE verify_runtime.outbox SET status='DISPATCHED' WHERE id=$1",[p.id]);
      await this.store.event(c,state,"READ_DISPATCHED",{operation_id:p.id});await this.store.save(c,state);
      return true;
    });
  }
  /**
   * submit 先预留限额。MCP 网络等待在事务外；超时保留原操作和用量。
   * 等待期间换 PR 后只保留原回执供审计，后续队列不会沿用旧权限。
   */
  private async drainReads(id: string,executionLease?:string): Promise<void> {
    for(;;){
      const next=await this.prepareNextRead(id,executionLease);
      if(!next)return;
      const {op,bundle,preparation}=next,epoch=preparation.epoch;
      const p = op.proposal;
      if (p.action_kind !== "READ") continue;
      const m = bundle.materials.find(m => m.material_ref === p.payload.material_ref)!;
      let sourceAuthorization:Json[]=[],authorizationError:RuntimeError|null=null;
      try{
        sourceAuthorization=await this.authorizeReadSources(bundle,id);
      }catch(error){authorizationError=error instanceof RuntimeError?error:new RuntimeError("SOURCE_ACCESS_UNAVAILABLE",503);}
      if(!await this.admitPreparedRead(id,preparation,authorizationError,executionLease))return;
      let status = "COMPLETED";
      let result: Json;
      try {
        const content = m.content.split("\n").slice(p.payload.start_line - 1, p.payload.end_line).join("\n");
        requireThat(Buffer.byteLength(content) <= 16_384, "FRAGMENT_TOO_LARGE");
        const phaseRead=bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.phase_result_source&&m.kind==="CURRENT_PHASE_RESULT";
        const recheckRead=bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.repair_recheck_source&&m.kind==="CURRENT_REPAIR_RECHECK";
        const componentRead=bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_COMPONENT_OBSERVATION";
        const forecastRead=bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_PLAN_FORECAST_REVIEW";
        const historyRead=forecastRead&&bundle.reviewed_policy.policy_id===baselineHistoryProfile;
        const nativeReplayRead=bundle.task_mode==="EVIDENCE_REVIEW"&&bundle.scope==="LOCAL_NATIVE_REPLAY_OBSERVATION";
        const gapRead=nativeReplayRead && m.kind===nativeJobGapKind;
        const followupRead=nativeReplayRead && isJobFollowupKind(m.kind);
        const readPort=recheckRead ? this.config.repairRecheckSource : phaseRead ? this.config.phaseResultSource :
          bundle.task_mode==="EVIDENCE_REVIEW" ? this.config.evidenceReadPort : undefined;
        requireThat(!recheckRead||readPort,"REPAIR_RECHECK_SOURCE_PORT_REQUIRED",403);
        requireThat(!componentRead||readPort,"COMPONENT_EVIDENCE_READER_REQUIRED",403);
        requireThat(!forecastRead||readPort,"FORECAST_EVIDENCE_READER_REQUIRED",403);
        requireThat(!nativeReplayRead||readPort,"NATIVE_REPLAY_EVIDENCE_READER_REQUIRED",403);
        if (readPort) {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          // Adapter 也可设更短超时；Runtime 自己仍给外部 Promise 加上硬上界。
          // 超时不说明远端没收到请求，因此保留 UNKNOWN，绝不自动补发。
          const receipt = await Promise.race([
            readPort.read({run_id:id,operation_id:op.id,
              material_ref:m.material_ref,sha256:m.sha256,start_line:p.payload.start_line,end_line:p.payload.end_line}),
            new Promise<never>((_resolve,reject)=>{timeout=setTimeout(()=>reject(new Error("MCP_READ_TIMEOUT")),25_000);}),
          ]).finally(()=>{if(timeout) clearTimeout(timeout);});
          requireThat(receipt.material_ref === m.material_ref && receipt.sha256 === m.sha256 && receipt.start_line === p.payload.start_line &&
            receipt.end_line === p.payload.end_line && receipt.content === content && receipt.segment_sha256 === sha(content), "MCP_READ_BINDING_INVALID");
        }
        result = {status,receipt_ref:"read:"+op.id,material_ref:m.material_ref,candidate_epoch:epoch,
          ...("origin" in p?{read_origin:p.origin}:{}),
          ...(sourceAuthorization.length ? { source_authorization: sourceAuthorization } : {}),
          source_sha256:m.sha256,fragment_sha256:sha(content),start_line:p.payload.start_line,end_line:p.payload.end_line,content,
          evidence_kind:historyRead?"HISTORICAL_BASELINE_COMPARISON":forecastRead?"HISTORICAL_PLAN_FORECAST_COMPARISON":recheckRead ? "CURRENT_REPAIR_RECHECK_OBSERVATION" : phaseRead ? "CURRENT_PHASE_EXPERIMENT_OBSERVATION" :
            componentRead ? "CURRENT_COMPONENT_OBSERVATION" : followupRead ? "ORIGINAL_JOB_SERVICE_SNAPSHOT" : gapRead ? "RECORDED_WAITING_JOB_OBSERVATION" : nativeReplayRead ? "CURRENT_NATIVE_REPLAY_COMPARISON" :
            bundle.task_mode === "EVIDENCE_REVIEW" ? "PINNED_ARCHIVED_EVIDENCE" : "PINNED_MATERIAL_EXCERPT",
          transport:componentRead&&m.kind===httpReplayKind?"MCP_HTTP_REPLAY":componentRead&&m.kind===keyProbeKind?"MCP_KEY_PROBE":historyRead?"MCP_BASELINE_HISTORY":forecastRead?"MCP_PLAN_FORECAST":recheckRead ? "MCP_REPAIR_RECHECK" : phaseRead ? "MCP_PHASE_RESULT" : componentRead ? "MCP_COMPONENT_RESULT" :
            nativeReplayRead ? (followupRead ? "MCP_JOB_FOLLOWUP" : gapRead ? "MCP_NATIVE_JOB_GAP" : "MCP_NATIVE_REPLAY_RESULT") :
            bundle.task_mode === "EVIDENCE_REVIEW" && this.config.evidenceReadPort ? "MCP_ARCHIVE" : bundle.task_mode==="RELEASE_VERIFICATION"&&bundle.external_sources&&sourceAuthorization.length ? "SOURCE_HTTP_REAUTHORIZED_SNAPSHOT" : "PINNED_MEMORY",
          ...(recheckRead||phaseRead||componentRead||nativeReplayRead ? {proves_scoped_execution_observations:true,proves_full_business_correctness:false} : {}),
          ...(forecastRead?{proves_scoped_execution_observations:false,proves_full_business_correctness:false}:{}),
          ...( "provenance" in m ? {provenance:m.provenance} : {git_commit:m.git_commit}),proves_current_business_behavior:false};
        if (!(await this.evidenceAuthorizationValid(id))) {
          status="CANCELLED";result={status,error_code:"EVIDENCE_AUTHORIZATION_REVOKED",discarded_receipt:result};
        }
      } catch (error) {
        status = error instanceof RuntimeError ? (error.code === "EVIDENCE_AUTHORIZATION_REVOKED" ? "CANCELLED" : "REJECTED") : "UNKNOWN";
        result = {status,error_code:error instanceof RuntimeError ? error.code : "MCP_READ_UNCERTAIN"};
      }
      await this.store.transaction(async c => {
        const {state} = await this.lockForReceipt(c,id);
        const current = (await c.query<{status:string}>("SELECT status FROM verify_runtime.operations WHERE id=$1",[op.id])).rows[0];
        // 已对账为 UNKNOWN 的迟到回执只保留审计事件，不重新激活已终止的 run。
        if (current?.status !== "DISPATCHED") { await this.store.event(c,state,"LATE_READ_RECEIPT",{operation_id:op.id,status,discarded_receipt:result}); await this.store.save(c,state); return; }
        if (state.status !== "ACTIVE" || state.candidate_epoch !== epoch || state.config_digest !== this.configDigest) {
          status = "CANCELLED"; result = {status,error_code:"AUTHORIZATION_REVOKED_AFTER_DISPATCH",discarded_receipt:result};
        } else if (status === "COMPLETED") {
          state.read_receipts.push(result);
          if(bundle.task_mode==="RELEASE_VERIFICATION"&&capabilityFirst(state)&&verifiedReadReceipt(bundle,state,result))
            state.working_evidence_focus=String(result.receipt_ref);
        }
        else if (status === "CANCELLED") {state.status="CANCELLED";state.stop_reason="EVIDENCE_AUTHORIZATION_REVOKED";}
        else if (status === "UNKNOWN") {state.status="BLOCKED";state.stop_reason="MCP_READ_UNCERTAIN";}
        await c.query("UPDATE verify_runtime.operations SET status=$2,result=$3 WHERE id=$1",[op.id,status,result]);
        await c.query("UPDATE verify_runtime.outbox SET status=$2 WHERE id=$1",[op.id,status === "UNKNOWN" ? "UNKNOWN" : "DONE"]);
        if("origin" in p) {
          // 收到外部动作的原件会更新判断依据。系统操作不经过模型，因而不消耗
          // 发现/修正/收口轮次，也不参与基于模型选择的停滞计数。
          state.latest_feedback=visibleReceipt(result);state.decision_basis_revision++;
        } else this.feedback(bundle,state,visibleReceipt(result)!,status === "COMPLETED");
        await this.store.event(c,state,"READ_RECEIPT",{operation_id:op.id,status}); await this.store.save(c,state);
      });
    }
  }
  async operation(runId: string, id: string): Promise<Json> {
    await this.sourceAccess(runId);
    const op = (await this.store.pool.query<OperationRow>("SELECT * FROM verify_runtime.operations WHERE run_id=$1 AND id=$2", [runId, id])).rows[0];
    requireThat(op, "OPERATION_NOT_FOUND", 404);
    return { operation_id: op.id, status: op.status, result: visibleReceipt(op.result) };
  }
  async cancel(id: string,executionLease?:string): Promise<Json> {
    await this.store.transaction(async c => {
      if(executionLease)await this.assertExecutionLease(c,id,executionLease);
      const { state } = await this.store.lock(c, id);
      this.assertProjectAccess(state.project_scope_sha256);
      await this.cancelActiveRun(c, state, "OPERATOR_CANCELLED");
    });
    try { return await this.projection(id,{dispatchReads:!this.config.registeredRunFence}); }
    catch (error) {
      // 撤权禁止再取原件，但不能阻止停止任务。返回最小停止状态，不回送历史正文。
      if (!(error instanceof RuntimeError) || !error.code.startsWith("SOURCE_")) throw error;
      const row = (await this.store.pool.query<{state:RunState}>("SELECT state FROM verify_runtime.runs WHERE id=$1", [id])).rows[0]!;
      return { run_id: id, status: row.state.status, stop_reason: row.state.stop_reason, source_access: "UNAVAILABLE" };
    }
  }

  /** 撤销只改变当前 Run，保留所有已预留/已派发操作和实际用量。调用方持有 Run 锁。 */
  private async cancelActiveRun(client: PoolClient, state: RunState, reason: "OPERATOR_CANCELLED" | "REGISTERED_REVIEW_SUPERSEDED"): Promise<void> {
    if (state.status !== "ACTIVE" && !((this.config.componentReadReceiptRecovery||this.config.forecastEvidenceReview) && recoverableReadBlock(state))) return;
    state.status = "CANCELLED";
    state.stop_reason = reason;
    state.decision_basis_revision += 1;
    await this.cancelQueuedReads(client,state.run_id);
    await cancelReservedModels(client,state.run_id,reason);
    await this.store.event(client, state, "RUN_CANCELLED", reason === "OPERATOR_CANCELLED" ? {} : { reason });
    await this.store.save(client, state);
  }
}

export type { RuntimeConfig, EvidenceReadPort, EvidenceReadWitness, EvidenceReadSelector, Limits, ReleaseBundle } from "./types.js";
export { digest, validateBundle } from "./types.js";
export { ProjectReviewAdmission, installedBusinessPack, type RegisteredReviewProject } from "./registered-review.js";
