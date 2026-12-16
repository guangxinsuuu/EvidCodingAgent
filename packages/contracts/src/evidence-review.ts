import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { DecisionProposalError } from "./verify.js";

/** 历史材料的归属键；相同 Job 名称不能跨租户、run、阶段或 ticket revision 复用。 */
export interface EvidenceTarget {
  tenant_id: string; historical_run_id: string; job_id: string; ticket_id: string; ticket_revision: number; phase: string;
}
/** 组件观察绑定原计划和试验，不借用客服 Job 或 ticket 身份。 */
export interface ComponentEvidenceTarget {
  tenant_id: string; historical_run_id: string; experiment_id: string;
  accepted_binding_sha256: string; subject_sha256: string; evidence_sha256: string;
}
export type EvidenceObjectTarget = EvidenceTarget | ComponentEvidenceTarget;
export interface EvidenceRequestItem<Target extends EvidenceObjectTarget = EvidenceTarget> {
  item_id: string; kind: string; target: Target; required: boolean; acceptance_criteria: string[];
}
export interface EvidenceMaterial<Target extends EvidenceObjectTarget = EvidenceTarget> {
  material_ref: string; kind: string; title: string; sha256: string; content: string;
  provenance: Target & { candidate_sha: string; source_ref: string; source_sha256: string };
}
/** Workbench 冻结请求 → Worker 装配 → Runtime。身份和材料由服务端登记，预算另由 Runtime 预留。 */
interface EvidenceReviewTask<Target extends EvidenceObjectTarget, Scope extends string> {
  schema_version: 2; task_mode: "EVIDENCE_REVIEW"; scope: Scope;
  tenant_id: string; candidate_sha: string; historical_run_id: string;
  request_id: string; request_spec_revision: number; request_spec_sha256: string;
  case_id: string; case_scope_revision: number; task_id: string; obligation_id: string;
  source_bundle_id: string; source_bundle_sha256: string; goal: string;
  reviewed_policy: { policy_id: string; policy_version: string; sha256: string };
  authorized_manifest: { manifest_id: string; manifest_version: string; sha256: string };
  /** 后继调查的历史导航；这些旧receipt不是本run已观察证据。旧冻结输入可省略以保持原摘要。 */
  continuation?: null | { predecessor_run_id: string; predecessor_request_spec_revision: number;
    read_receipt_refs: string[]; remaining_gaps: string[]; human_answer: string };
  request_items: EvidenceRequestItem<Target>[]; materials: EvidenceMaterial<Target>[];
}
export type EvidenceReviewInput = EvidenceReviewTask<EvidenceTarget, "LOCAL_ARCHIVED_EVIDENCE">;
export type ComponentEvidenceReviewInput = EvidenceReviewTask<ComponentEvidenceTarget, "LOCAL_COMPONENT_OBSERVATION">;
/** 原生 R6 对照有独立的证据种类，归属仍绑定同一计划及完整试验身份。 */
export type NativeReplayEvidenceReviewInput = EvidenceReviewTask<ComponentEvidenceTarget, "LOCAL_NATIVE_REPLAY_OBSERVATION">;
/** 一份已接受计划与独立出具的历史观察之间的对照。该资料不能充当新计划执行原件。 */
export type ForecastReviewInput=EvidenceReviewTask<ComponentEvidenceTarget,"LOCAL_PLAN_FORECAST_REVIEW">;
export type ReviewableEvidenceInput = EvidenceReviewInput | ComponentEvidenceReviewInput | NativeReplayEvidenceReviewInput | ForecastReviewInput;
export const forecastMaterialKind="PLAN_FORECAST_COMPARISON";
export const baselineHistoryKind="R6_REQUESTED_BASELINE_HISTORY";
export interface ForecastFollowup {
  row_ref:string;receipt_ref:string;observed_after:"REUSED"|"DID_NOT_REUSE"|"UNOBSERVED"|"VERSION_NOT_TESTED";
  next_step:"OBTAIN_MATCHING_BASELINE"|"COMPLETE_MISSING_OBSERVATION"|"TRACE_CANDIDATE_RETURN"|"REVIEW_PAIRED_CASE";
}
export const componentObservationKind = "COMPONENT_EXPERIMENT_OBSERVATIONS";
export const lookupComponentKind = "ORIGINAL_KEY_COMPONENT_OBSERVATIONS";
export const keyProbeKind = "MATCHED_PRODUCT_KEY_LOOKUP";
export const httpReplayKind = "MATCHED_HTTP_REPLAY_OBSERVATIONS";
export interface HttpReplayChoice {
  row_ref:string;baseline_status:number;candidate_status:number;baseline_result:string;candidate_result:string;
  next_step:"REFER_SCOPED_REGRESSION"|"REQUEST_SERVICE_RECHECK"|"TRACE_SHARED_MISMATCH"|"INVESTIGATE_CONTROL";
}
type LookupJob = "J1" | "J2" | "OTHER" | "NO_ROW" | "UNOBSERVED";
/** 只有已核对的组件观察才能支持同一工单的原键判断。UNKNOWN 与确实查无该键分别编码。 */
export interface LookupComponentAssessment {
  baseline_before:LookupJob; baseline_after:LookupJob; candidate_before:LookupJob; candidate_after:LookupJob;
  stored_after:LookupJob; controls:"HELD"|"FAILED"|"UNOBSERVED";
  conclusion:"LATER_REGRESSION"|"INITIAL_REGRESSION"|"PRESERVED_IN_COMPONENT"|"BASELINE_UNSUITABLE"|"CONTROL_FAILED"|"INCONCLUSIVE";
}
export const nativeReplayObservationKind = "NATIVE_REPLAY_TIMING_COMPARISON";
export const nativeJobGapKind = "NATIVE_REPLAY_JOB_GAP_OBSERVATION";
/** 两个服务独立取时、分别签收。材料类型与数据库固定对应，不能拿一边的读取替代另一边。 */
export const jobFollowupKinds = {support:"NATIVE_SUPPORT_JOB_SNAPSHOT",gateway:"NATIVE_GATEWAY_CALL_SNAPSHOT"} as const;
export function isJobFollowupKind(kind:unknown):boolean {
  return kind===jobFollowupKinds.support || kind===jobFollowupKinds.gateway;
}
export interface JobFollowupAssessment {
  support_progress:"AWAITING_RECONCILIATION"|"IN_PROGRESS"|"DONE"|"FAILED"|"UNOBSERVED";
  gateway_outcome:"UNCONFIRMED"|"COMPLETE"|"FAILED"|"UNOBSERVED";
  draft_visibility:"NEITHER"|"SUPPORT_ONLY"|"GATEWAY_ONLY"|"BOTH"|"UNDETERMINED";
  next_step:"TRACE_ORIGINAL_RECONCILIATION"|"INSPECT_DELIVERY"|"INSPECT_RECORDED_FAILURE"|"OBTAIN_MISSING_OBSERVATION";
}
export type EvidenceDisposition = "PROVIDED" | "PARTIAL" | "UNAVAILABLE" | "CONFLICTING";
export type EvidenceUnavailableReason = "NOT_CAPTURED_IN_PINNED_ARCHIVE" | "NOT_FOUND_IN_AUTHORIZED_SOURCES" | "ACCESS_DENIED" | "SOURCE_UNREACHABLE";
export interface EvidenceLocation { material_ref: string; receipt_ref: string; start_line: number; end_line: number }
export interface EvidenceResponseItem {
  item_id: string; proposed_disposition: EvidenceDisposition;
  evidence_refs: string[]; read_receipt_refs: string[]; supporting_locations: EvidenceLocation[];
  remaining_gaps: string[]; unavailable_reason: EvidenceUnavailableReason | null; explanation: string;
}
export interface ValidatedEvidenceResponseItem extends EvidenceResponseItem {
  validated_disposition: EvidenceDisposition;
  association_status: "BOUND" | "NO_SUPPORTING_MATERIAL";
  /** 结构与关联通过不等于公司业务语义已被 QA 接受。 */
  semantic_acceptance: "NOT_EVALUATED";
}
export interface EvidenceResponse {
  schema_version: 2; response_id: string; response_sha256: string; request_id: string;
  request_spec_revision: number; request_spec_sha256: string; run_id: string; operation_id: string;
  candidate_sha: string; historical_run_id: string; tenant_id: string; case_id: string; case_scope_revision: number;
  task_id: string; obligation_id: string; source_bundle_id: string; source_bundle_sha256: string;
  status: "PROPOSED"; qa_acceptance: "NOT_EVALUATED"; items: ValidatedEvidenceResponseItem[]; summary: string;
}
interface EvidenceDecisionBasis {
  schema_version: 2; proposal_id: string; based_on_decision_revision: number; candidate_epoch: number;
  context_view_ref: string; unresolved_questions: string[]; expected_information: string; rationale: string;
}
type NativeReplayStages = { before_reevaluation: boolean; after_reevaluation: boolean };
type NativeReplayCases = { late_usage: NativeReplayStages; post_claim_usage: NativeReplayStages };
/** 模型对原件的判断，验证后才可据同一原件生成证据说明。 */
export interface NativeReplayAssessment {
  baseline: NativeReplayCases; candidate: NativeReplayCases;
  forecast_matched: { baseline: boolean; candidate: boolean };
  scoped_counterexample: boolean;
}
/** 成对复验保留工单归属和未取得的观察。J1/J2 始终相对于当前工单。 */
export type ReplayJobRole = "J1" | "J2" | "OTHER_CASE_J1" | "OTHER_CASE_J2" | "OTHER_UNATTRIBUTED_JOB" | "UNOBSERVED";
export type ReplayCaseAssessment = Record<"late_usage" | "post_claim_usage", {
  baseline_before: ReplayJobRole; baseline_after: ReplayJobRole; candidate_before: ReplayJobRole; candidate_after: ReplayJobRole;
  comparison: "INCONCLUSIVE" | "COUNTEREXAMPLE" | "PRESERVED";
}>;
/** 首 Job 等待调查只判断原观察截面的模型传输和身份。后续能力仅允许查询已登记操作。 */
export interface ReplayJobGapAssessment {
  reply_bytes: "RECORDED" | "UNOBSERVED";
  after_identity: "MATCHED" | "DIFFERENT" | "UNOBSERVED";
  model_result: "UNCONFIRMED" | "CONFIRMED" | "REJECTED" | "UNOBSERVED";
  next_read: "ORIGINAL_JOB_AND_GATEWAY" | "REGISTERED_MODEL_OUTLET";
}
export type EvidenceDecisionProposal = EvidenceDecisionBasis & (
  | { action_kind: "READ"; payload: { material_ref: string; start_line: number; end_line: number } }
  | { action_kind: "CLARIFY"; payload: { question: string } }
  | { action_kind:"PROPOSE_FOLLOWUP";payload:ForecastFollowup }
  | { action_kind: "PROPOSE_EVIDENCE_RESPONSE"; payload: { items: EvidenceResponseItem[]; summary: string;
      native_replay_assessment?: NativeReplayAssessment; replay_case_assessment?: ReplayCaseAssessment; replay_job_gap_assessment?: ReplayJobGapAssessment;
      job_followup_assessment?: JobFollowupAssessment; lookup_assessment?:LookupComponentAssessment; http_replay_choice?:HttpReplayChoice } }
  | { action_kind: "STOP"; payload: { reason: string } }
);

/** 由单一 TS authority 计算摘要，调用方保存此值而不是另写 JSON 排序算法。 */
export function evidenceReviewDigest(value: unknown): string {
  const canonical = (v: unknown): string => v === null || typeof v !== "object" ? JSON.stringify(v)
    : Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]"
      : "{" + Object.entries(v).sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([k, item]) => JSON.stringify(k) + ":" + canonical(item)).join(",") + "}";
  return createHash("sha256").update(canonical(value)).digest("hex");
}
const text = (maxLength = 300) => ({ type: "string", minLength: 1, maxLength });
const object = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const hash = { type: "string", pattern: "^[0-9a-f]{64}$" }, commit = { type: "string", pattern: "^[0-9a-f]{40}$" };
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const archiveTarget = { tenant_id: text(), historical_run_id: text(), job_id: text(), ticket_id: text(), ticket_revision: revision, phase: text() };
const componentTarget = { tenant_id: text(), historical_run_id: text(), experiment_id: { type: "string", pattern: "^[a-z0-9_-]{3,64}$" },
  accepted_binding_sha256: hash, subject_sha256: hash, evidence_sha256: hash };
function inputSchema(scope: ReviewableEvidenceInput["scope"], target: Record<string, unknown>) {
  const exactExperiment = scope !== "LOCAL_ARCHIVED_EVIDENCE";
  const kind = !exactExperiment ? text() : scope==="LOCAL_PLAN_FORECAST_REVIEW" ? {enum:[forecastMaterialKind,baselineHistoryKind]} :
    scope === "LOCAL_COMPONENT_OBSERVATION" ? {enum:[componentObservationKind,lookupComponentKind,keyProbeKind,httpReplayKind]} :
    {enum:[nativeReplayObservationKind,nativeJobGapKind,...Object.values(jobFollowupKinds)]};
  const maxNative = scope === "LOCAL_NATIVE_REPLAY_OBSERVATION" ? 2 : 1;
  const schema = object({ schema_version: { const: 2 }, task_mode: { const: "EVIDENCE_REVIEW" }, scope: { const: scope },
    tenant_id: text(), candidate_sha: commit, historical_run_id: text(), request_id: text(), request_spec_revision: revision,
    request_spec_sha256: hash, case_id: text(), case_scope_revision: revision, task_id: text(), obligation_id: text(),
    source_bundle_id: text(), source_bundle_sha256: hash, goal: text(4000),
    reviewed_policy: object({ policy_id: text(), policy_version: text(), sha256: hash }),
    authorized_manifest: object({ manifest_id: text(), manifest_version: text(), sha256: hash }),
    continuation: { anyOf: [{ type: "null" }, object({ predecessor_run_id: text(), predecessor_request_spec_revision: revision,
      read_receipt_refs: { type: "array", maxItems: 32, uniqueItems: true, items: text() },
      remaining_gaps: { type: "array", maxItems: 32, uniqueItems: true, items: text(1500) }, human_answer: text(2000) })] },
    request_items: { type: "array", minItems: 1, maxItems: exactExperiment ? maxNative : 20, items: object({ item_id: text(), kind, target: object(target),
      required: { type: "boolean" }, acceptance_criteria: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: text(1500) } }) },
    materials: { type: "array", minItems: exactExperiment ? 1 : 0, maxItems: exactExperiment ? maxNative : 100,
      items: object({ material_ref: text(), kind, title: text(500), sha256: hash, content: { type: "string", maxLength: exactExperiment ? 40_000 : 300_000 },
        provenance: object({ ...target, candidate_sha: commit, source_ref: text(), source_sha256: hash }) }) },
  });
  // 保留旧请求可以省略 continuation 的语义和原始身份。
  schema.required = schema.required.filter(key => key !== "continuation");
  return schema;
}
const ajv = new Ajv2020({ strict: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
const validateInput = ajv.compile<EvidenceReviewInput>(inputSchema("LOCAL_ARCHIVED_EVIDENCE", archiveTarget));
const validateComponentInput = ajv.compile<ComponentEvidenceReviewInput>(inputSchema("LOCAL_COMPONENT_OBSERVATION", componentTarget));
const validateNativeReplayInput = ajv.compile<NativeReplayEvidenceReviewInput>(inputSchema("LOCAL_NATIVE_REPLAY_OBSERVATION", componentTarget));
const validateForecastInput=ajv.compile<ForecastReviewInput>(inputSchema("LOCAL_PLAN_FORECAST_REVIEW",componentTarget));
function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object") { for (const child of Object.values(value)) freezeTree(child); Object.freeze(value); }
  return value;
}
export const evidenceDecisionProposalSchema = freezeTree(JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/v2/evidence-decision-proposal.schema.json", import.meta.url), "utf8")) as Record<string, unknown>);
const validateProposal = ajv.compile<EvidenceDecisionProposal>(evidenceDecisionProposalSchema);
function invalid(): never { throw new DecisionProposalError([{ keyword: "evidenceBinding", path: "" }]); }
/** 严格输入边界：材料摘要、全局来源身份、重复 item/ref 都在接收时拒绝。 */
export function parseEvidenceReviewInput(value: unknown): EvidenceReviewInput {
  if (!validateInput(value)) throw new DecisionProposalError((validateInput.errors ?? []).slice(0, 8).map(e => ({ keyword: e.keyword, path: e.instancePath })));
  return checkEvidenceInput(value);
}
/** 一次组件续查只读取一份完整对照。运行权限由受信启动器提供，不能由输入包自行声明。 */
export function parseComponentEvidenceReviewInput(value: unknown): ComponentEvidenceReviewInput {
  if (!validateComponentInput(value)) throw new DecisionProposalError((validateComponentInput.errors ?? []).slice(0, 8).map(e => ({ keyword: e.keyword, path: e.instancePath })));
  return checkExperimentEvidenceInput(value);
}
/** 新原生对照沿用精确归属约束。它不能替换组件结果，也不服从归档补证的宽范围。 */
export function parseNativeReplayEvidenceReviewInput(value: unknown): NativeReplayEvidenceReviewInput {
  if (!validateNativeReplayInput(value)) throw new DecisionProposalError((validateNativeReplayInput.errors ?? []).slice(0, 8).map(e => ({ keyword: e.keyword, path: e.instancePath })));
  return checkExperimentEvidenceInput(value);
}
export function parseForecastReviewInput(value:unknown):ForecastReviewInput {
  if(!validateForecastInput(value))throw new DecisionProposalError((validateForecastInput.errors??[]).slice(0,8).map(e=>({keyword:e.keyword,path:e.instancePath})));
  return checkExperimentEvidenceInput(value);
}
function checkExperimentEvidenceInput<Input extends ComponentEvidenceReviewInput | NativeReplayEvidenceReviewInput | ForecastReviewInput>(value: Input): Input {
  if (value.continuation || value.source_bundle_id !== value.historical_run_id) invalid();
  const paired=value.materials.some(m=>isJobFollowupKind(m.kind));
  if (value.materials.length!==(paired?2:1) || value.request_items.length!==value.materials.length ||
      paired && !Object.values(jobFollowupKinds).every(kind=>value.materials.some(m=>m.kind===kind))) invalid();
  for (const material of value.materials) {
    const item=value.request_items.find(i=>i.kind===material.kind);
    if (!item?.required || material.provenance.source_sha256 !== material.sha256 || Object.keys(item.target).some(key =>
      material.provenance[key as keyof ComponentEvidenceTarget] !== item.target[key as keyof ComponentEvidenceTarget])) invalid();
    if (paired && evidenceReviewDigest(item.target)!==evidenceReviewDigest(value.request_items[0]!.target)) invalid();
  }
  return checkEvidenceInput(value);
}
function checkEvidenceInput<Input extends ReviewableEvidenceInput>(value: Input): Input {
  if (Buffer.byteLength(JSON.stringify(value)) > 1_500_000) invalid();
  if (new Set(value.request_items.map(i => i.item_id)).size !== value.request_items.length ||
    new Set(value.materials.map(m => m.material_ref)).size !== value.materials.length) invalid();
  for (const item of value.request_items) if (item.target.tenant_id !== value.tenant_id || item.target.historical_run_id !== value.historical_run_id) invalid();
  for (const m of value.materials) {
    if (m.provenance.tenant_id !== value.tenant_id || m.provenance.historical_run_id !== value.historical_run_id ||
      m.provenance.candidate_sha !== value.candidate_sha || createHash("sha256").update(m.content).digest("hex") !== m.sha256) invalid();
  }
  return freezeTree(structuredClone(value));
}
export function parseEvidenceDecisionProposal(value: unknown): EvidenceDecisionProposal {
  if (!validateProposal(value)) throw new DecisionProposalError((validateProposal.errors ?? []).slice(0, 8).map(e => ({ keyword: e.keyword, path: e.instancePath })));
  return freezeTree(structuredClone(value));
}
