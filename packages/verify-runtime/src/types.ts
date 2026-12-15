import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { PlanningConfirmation } from "./planning-confirmation.js";
import type { RegisteredReviewProject } from "./registered-review.js";
import { validateProductBinding, type ProductBinding } from "./product-authority.js";
import { validateSourceBindings, type SourceBinding, type SourceReader } from "./source-authority.js";
import { validateSourceStructures } from "./source-investigation.js";
import {validatePhaseResultBinding,type PhaseResultTaskBinding,type PhaseResultSourcePort} from "./phase-result-source.js";
import {validateRepairRecheckSource,type RepairRecheckSourceBinding,type RepairRecheckSourcePort} from "./repair-recheck-source.js";
import { parseReviewRequest, type ReviewRequest, type ReviewTask, type ReviewDecisionProposal,
  type DecisionProposal, type HypothesisUpdate, type ReviewableEvidenceInput, type EvidenceDecisionProposal } from "@egap/contracts";

export type Json = Record<string, unknown>;
export interface Material {
  material_ref: string; kind: string; title: string; git_commit: string;
  path: string; sha256: string; content: string;
  /** 独立产品的真实仓库/路径；path 保留历史能力合同使用的逻辑命名空间。 */
  repository_id?: string; source_path?: string;
  external_source_ref?: string; source_byte_start?: number; source_byte_end?: number;
  /** 非 Git 的实验原件使用受信装配器登记的父 Run、permit 与 B/C 来源身份。 */
  provenance?:Json;
}
export interface ReleaseBundle {
  schema_version: 1 | 2; task_mode: "RELEASE_VERIFICATION"; scope: "LOCAL_SYNTHETIC_PLANNING";
  input_provenance: string; goal: string; baseline_sha: string; candidate_sha: string;
  catalog_commit: string; catalog_basis_commit: string; requirement_refs: string[];
  changes: Json[]; materials: Material[]; catalog: Json; gaps: unknown[];
  current_candidate_coverage: never[]; evaluation_status: "NOT_RUN";
  planning_contracts?: Json[];
  /** v2 的任务依据由可信装配器冻结；不是模型可编辑的审批或执行授权。 */
  review_request?: ReviewRequest;
  product_binding?: ProductBinding;
  external_sources?: SourceBinding[];
  /** 受信实验结果续查；独立身份/权限与 MCP 原件，不继承父 Run 的覆盖或预算。 */
  phase_result_source?:PhaseResultTaskBinding;
  /** 新候选的独立复验原件。保留比较基线、修复输入和本次验证的不同身份。 */
  repair_recheck_source?:RepairRecheckSourceBinding;
}
export type RuntimeBundle = ReleaseBundle | ReviewableEvidenceInput;
export type RuntimeProposal = DecisionProposal | EvidenceDecisionProposal | ReviewDecisionProposal;
export interface EvidenceReadSelector {
  run_id:string;operation_id:string;material_ref:string;sha256:string;start_line:number;end_line:number;
}
/** 来源的落盘回执只传关联身份和摘要。缺行与未完成的行都不能证明已成功读取。 */
export interface EvidenceReadWitness {
  protocol:"MCP_READ_RECEIPT_V1";run_id:string;operation_id:string;binding_sha256:string;request_sha256:string;
  state:"CONFIRMED"|"UNCONFIRMED"|"NOT_OBSERVED";segment_sha256?:string;
}
/** 仅冻结档案的有界读接口；MCP adapter 不获得数据库事务或写入工作台的权限。 */
export interface EvidenceReadPort {
  read(request:EvidenceReadSelector): Promise<{ material_ref: string; sha256: string; start_line: number; end_line: number; content: string; segment_sha256: string }>;
  lookupReceipt?(request:EvidenceReadSelector):Promise<EvidenceReadWitness>;
}
export interface RuntimeConfig {
  databaseUrl: string;
  model: { endpoint: string; name: string; digest: string; timeoutMs: number; maxOutputTokens: number; seed?: number;
    /** 启动器冻结的服务器二进制/配置摘要；不作为实际内核或企业执行隔离证明。 */
    serverProfileDigest?:string };
  plannerPrompt: string;
  evidenceReadPort?: EvidenceReadPort;
  /** 仅有来源端持久回执的可信组件 Worker 可启用。重用原 Run 的预算、材料和候选绑定。 */
  componentReadReceiptRecovery?:"MCP_READ_RECEIPT_V1";
  /** 受信 Worker 在重新取得规划账本及独立来源后绑定这一份预测对照。 */
  forecastEvidenceReview?:{runId:string;inputSha256:string};
  /** 组件续查的可信 Worker 绑定唯一 Run 和原件任务。HTTP/模型无法从历史审查切换到该范围。 */
  componentEvidenceReview?: { runId: string; inputSha256: string };
  /** 相同的独立读取边界，绑定原生重放对照的专用 MCP 来源。 */
  nativeReplayEvidenceReview?: { runId: string; inputSha256: string };
  sourceReader?: SourceReader;
  phaseResultSource?:PhaseResultSourcePort;
  /** 仅 GitHub 结果 Worker 为一份准确结果安装。Runtime 要求同时存在登记 PR 当前修订的事务屏障。 */
  githubPhaseResultBinding?:string;
  /** 仅结果 Worker 可开启。先从 MCP 核对本轮必需原件，再让 Graph 选择新调查。 */
  phaseResultIntake?:"BOUND_ORIGINALS_V1"|"BOUND_ORIGINALS_AND_RULE_V1";
  phaseResultClosure?:"NATIVE_LEASE_PRESERVATION_V1"|"NATIVE_QUEUE_CAPACITY_PRESERVATION_V1";
  repairRecheckSource?:RepairRecheckSourcePort;
  /** 只有受信的 GitHub 修复复验启动器可绑定已关闭许可的 C1 原件。运行仍处于只读验收范围。 */
  githubRepairRecheckBinding?:string;
  /** 由复验启动器选择，使用相同 READ 预算和出箱核对 C1 的执行状态或独立 QA。 */
  repairRecheckIntake?:"BOUND_ORIGINALS_V1";
  /** 受信复验 Worker 可在确定性原件齐备后登记限定收尾。模型、请求和候选不能设置此策略。 */
  repairRecheckClosure?:"SCOPED_NATIVE_QA_V1";
  /** 仅受信启动器可提供；不从 bundle/HTTP/模型读取确认权限。 */
  planningConfirmation?: PlanningConfirmation;
  /** 受信启动配置选择；默认先选能力。DIRECT_DRAFT 仅保留历史接口的对比/兼容路径。 */
  reviewPlanningMode?: "CAPABILITY_FIRST" | "DIRECT_DRAFT";
  /** 受信启动器可启用唯一窗口取证；READ 入账，Agent 继续负责调查方向和能力选择。 */
  planningPrerequisiteReads?: "SINGLE_WINDOW_V1";
  /** Workbench 撤回/租约 fence 检查；在数据库事务外调用，失败不释放已预留额度。 */
  assertEvidenceDispatchAllowed?: (runId: string) => Promise<void>;
  /** 仅受信 App/Worker 启动参数提供。旧本地任务沿用未登记的本地校准命名空间。 */
  registeredProject?: RegisteredReviewProject;
  /**
   * 仅同一个 PostgreSQL 中的可信调度账本可以提供。准入和派发读取/更新原授权行，
   * 不在事务中访问 GitHub 或调用模型。已经登记派发的调用仍按正常回执和费用对账。
   */
  registeredRunFence?: {
    admit(client: PoolClient, runId: string, scopeSha: string, task: ReviewTask, leaseId: string): Promise<boolean>;
    mayDispatch(client: PoolClient, runId: string, scopeSha: string): Promise<boolean>;
    leaseCurrent(client: PoolClient, runId: string, scopeSha: string, leaseId: string): Promise<boolean>;
  };
}
/** plan_repairs 从 model_calls 总额内预留，不能作为额外、未计费调用。 */
export interface Limits { model_calls: number; reads: number; no_progress: number; plan_repairs?: number }
export type ReviewRepairAction = "SELECT_CAPABILITY"|"PLAN_DRAFT"|"NOVEL_CHECK"|"REPORT_FINDING";
export interface CheckRepair {
  status: "PENDING" | "SATISFIED" | "EXHAUSTED";
  root_proposal_id: string; latest_proposal_id: string;
  attempts_used: number; attempts_limit: number;
  latest_proposal: Extract<DecisionProposal, { action_kind: "CHECK_INTENT" }>;
  quality: Json;
}
export interface RunState {
  run_id: string; status: "ACTIVE" | "PLANNED" | "STOPPED" | "CANCELLED" | "BLOCKED";
  candidate_epoch: number; decision_basis_revision: number; event_seq: number;
  config_digest: string; limits: Limits; model_calls_used: number; reads_used: number;
  no_progress: number; hypotheses: HypothesisUpdate[]; read_receipts: Json[];
  /** Runtime 已完成 READ/缓存回看的当前正文焦点；只改变工作视图，不改变观察或计划依据。 */
  working_evidence_focus?:string;
  latest_feedback: Json | null; stop_reason: string | null;
  scoped_recheck_closure?:{command_id:string;based_on_decision_revision:number;candidate_sha:string;permit_id:string;
    evidence_digest:string;verdict_material_ref:string;business_verdict:string;release_authorized:false};
  scoped_phase_preservation?:{command_id:string;based_on_decision_revision:number;candidate_sha:string;permit_id:string;
    evidence_digest:string;requirement_ref:string;obligation_ref:string;observation_field:string;
    verdict:"SCOPED_RECOVERY_PRESERVED"|"SCOPED_QUEUE_CAPACITY_PRESERVED";
    evidence_material_refs:string[];read_receipt_refs:string[];current_candidate_coverage_updated:false;release_authorized:false};
  review_task?: ReviewTask;
  project_scope_sha256?: string;
  identities?: Json;
  planning_confirmation?: PlanningConfirmation;
  review_planning_mode?: "CAPABILITY_FIRST" | "DIRECT_DRAFT";
  /** 终止时已核实的工具输入限制，独立于模型请求结果和当前候选业务覆盖。 */
  registered_contrast_limitations?: Json[];
  /** 与 latest_feedback 分开持久化：后续 READ 回执不能抹掉待补缺项或重置次数。 */
  check_repair?: CheckRepair;
  /** 主图工作产物：原提案仍在 operations，投影只保留最新草案与有界方向历史。 */
  review_cycle?: {
    last_frame?: ReviewDecisionProposal["decision_frame"];
    directions: { proposal_id: string; focus: string; evidence_refs: readonly string[]; observation_basis_digest?: string;
      requirement_refs?: readonly string[]; focus_requirement_ref?: string; focus_diff_refs?: readonly string[] }[];
    /** 仅动作/无效输出完成结算时递增，不能在模型预留时使本轮 context 自行改变。 */
    decisions_completed?: number;
    /** 已结算的修正调用快照；不能用已预留 attempts_used 反算同轮决策上下文。 */
    repair_calls_used?:number;
    closure_calls_used?: number;
    /** 能力选择不是已执行结果；新来源回执或假设改变后，basis_digest 立即失效。 */
    selection?: { ref: string; digest: string; basis_digest: string; status: "BOUND_CAPABILITY" | "REOPENED";
      proposal: Extract<ReviewDecisionProposal, { action_kind: "SELECT_CAPABILITY" }>;
      capability_ref: string; requirement_ref: string; hypothesis_ref: string; diff_ref: string;
      observation_field: string; contract_digest: string;
      observation_timing?: {capture_stage:string;after_stage_ref:string} };
    draft?: { ref: string; digest: string; basis_digest: string; status: "NEEDS_REVISION" | "BOUND_PLAN" | "REOPENED";
      proposal: Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>;
      compiled: DecisionProposal | null; phase_plan?: Json; planning_semantics?: Json; baseline_source_review?:Json;
      progress_fingerprint?: string; issues: readonly unknown[] };
    /** 明确重新审议有界产物；不删除原件、不重置预算，理由本身不算新证据。 */
    reopen_count?: number;
    last_reopening?: {operation_id:string;target:"CAPABILITY"|"PLAN";artifact_ref:string;artifact_digest:string;issue_paths:readonly string[];reason:string};
    accepted_plan_ref?: string;
    /** 限定反例登记身份；完整受信依据与模型注解保存在原 operation.result。 */
    registered_finding_ref?: string;
  };
  review_repair?: { status: "PENDING" | "SATISFIED" | "EXHAUSTED"; root_proposal_id: string;
    latest_proposal_id: string; attempts_used: number; attempts_limit: number;
    /** 未完成的工作层次；补充 READ/选择不能把待修草案误记为已完成。 */
    pending_action?:ReviewRepairAction;
    /** 最近一份可信拒绝说明独立保存，避免 READ/缓存/重启覆盖 latest_feedback 后丢失缺项。 */
    latest_rejection?:{rejected_ref:string;issues:readonly unknown[];correction:string|null;kind:"SCHEMA"|"SEMANTIC";
      error_code?:string;draft_ref?:string;registered_observation?:Json};
    /** 只有已登记选择的唯一缺项是“假设未关联该 diff”才开放；READ/重启不能丢失此受信修正范围。 */
    hypothesis_grounding?: { hypothesis_ref: string; diff_ref: string } };
  /** 总额内独立预留的最后一次主图审阅调用；未知或无效也不释放额度。 */
  review_close_calls_reserved?: number;
}
export class RuntimeError extends Error {
  constructor(readonly code: string, readonly statusCode = 409) { super(code); }
}
export function requireThat(value: unknown, code: string, status = 409): asserts value {
  if (!value) throw new RuntimeError(code, status);
}
/** 规范摘要只由 TS authority 产生；跨语言消费者保存引用，不自行重算 JSON 摘要。 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}
export function digest(value: unknown): string { return sha(canonical(value)); }
export function sha(text: string): string { return createHash("sha256").update(text).digest("hex"); }

/** 发布计划需要实际变化。App 的只读证据预览可以核对不同提交中的同一棵 Git 树。 */
export function validateBundle(value: unknown, purpose?: "GITHUB_NATIVE_EVIDENCE_PREVIEW"): ReleaseBundle {
  requireThat(value && typeof value === "object", "INVALID_RELEASE_BUNDLE", 400);
  const b = value as ReleaseBundle;
  requireThat([1, 2].includes(b.schema_version) && b.task_mode === "RELEASE_VERIFICATION" &&
    b.scope === "LOCAL_SYNTHETIC_PLANNING" && ["LOCAL_COMMITTED_RELEASE", "CALIBRATION_SYNTHETIC", "REGISTERED_EXTERNAL_PRODUCT"].includes(b.input_provenance), "INVALID_RELEASE_SCOPE", 400);
  for (const id of [b.baseline_sha, b.candidate_sha, b.catalog_commit, b.catalog_basis_commit])
    requireThat(typeof id === "string" && /^[0-9a-f]{40}$/.test(id), "INVALID_COMMIT_IDENTITY", 400);
  // 恢复基线全部内容时 Git 仍可能有新提交。仅 App 原件预览走此分支，Runtime 默认准入
  // 继续要求有实际差异或独立复验来源。后面的产品绑定验证仍核对两侧树与 Git 身份。
  const restoredTree = purpose === "GITHUB_NATIVE_EVIDENCE_PREVIEW" && b.product_binding?.schema_version === 2 &&
    b.baseline_sha !== b.candidate_sha && b.product_binding.baseline?.tree === b.product_binding.candidate?.tree;
  requireThat(typeof b.goal === "string" && b.goal.length > 0 && b.goal.length <= 4000 &&
    Array.isArray(b.changes) && (b.changes.length > 0 || !!b.repair_recheck_source || restoredTree) && b.changes.length <= 100 &&
    Array.isArray(b.materials) && b.materials.length <= 200 &&
    Array.isArray(b.requirement_refs) && (b.schema_version === 2 || b.requirement_refs.length > 0) &&
    Array.isArray(b.current_candidate_coverage) && b.current_candidate_coverage.length === 0 &&
    b.evaluation_status === "NOT_RUN", "INVALID_RELEASE_BUNDLE", 400);
  requireThat(b.catalog?.status === "DRAFT" && b.catalog.dispatch_authorized === false, "CATALOG_AUTHORITY_INVALID", 400);
  for (const key of ["requirements", "capabilities", "scenarios", "sources"]) {
    const rows = b.catalog[key];
    requireThat(rows === undefined || Array.isArray(rows) && rows.every(row => row && typeof row === "object" && !Array.isArray(row)),
      "CATALOG_ENTRIES_INVALID", 400);
  }
  if (b.schema_version === 2) {
    const r = parseReviewRequest(b.review_request);
    requireThat(r.baseline.commit === b.baseline_sha && r.candidate.commit === b.candidate_sha && r.goal === b.goal,
      "REVIEW_REQUEST_IDENTITY_MISMATCH", 400);
    requireThat(canonical(r.requirements.map(item => item.id).sort()) === canonical([...b.requirement_refs].sort()),
      "REVIEW_REQUIREMENT_SCOPE_MISMATCH", 400);
  } else requireThat(b.review_request === undefined, "LEGACY_REVIEW_REQUEST_NOT_SUPPORTED", 400);
  validateProductBinding(b);
  validateSourceBindings(b);
  requireThat(Buffer.byteLength(canonical(b)) <= 1_500_000, "BUNDLE_TOO_LARGE", 400);
  const refs = new Set<string>();
  for (const m of b.materials) {
    requireThat(typeof m.material_ref === "string" && m.material_ref.length <= 300 && !refs.has(m.material_ref) &&
      typeof m.content === "string" && Buffer.byteLength(m.content) <= 300_000 && sha(m.content) === m.sha256 &&
      typeof m.path === "string" && !/(^|\/)\.env(?:\.|$)|(?:^|\/)(?:artifacts|reports|\.git|output)\//.test(m.path), "MATERIAL_INTEGRITY_INVALID", 400);
    refs.add(m.material_ref);
  }
  validateSourceStructures(b);
  validatePhaseResultBinding(b);
  validateRepairRecheckSource(b);
  return structuredClone(b);
}
