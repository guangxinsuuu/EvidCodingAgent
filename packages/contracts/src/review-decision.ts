import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { DecisionProposalError, type DecisionValidationIssue, type CheckExpectation, type CheckInput, type HypothesisUpdate } from "./verify.js";

export type ReviewAction = "READ" | "CLARIFY" | "NOVEL_CHECK" | "STOP" | "UPDATE_DIRECTION" | "SELECT_CAPABILITY" | "PLAN_DRAFT" | "ACCEPT_PLAN" | "REOPEN_PLANNING" | "REPORT_FINDING";
/** 简短、可核验的决策工作产物；不是要求模型披露隐藏推理过程。 */
export interface DecisionFrame {
  readonly unresolved_questions: readonly {
    readonly id: string; readonly question: string; readonly why_unresolved: string; readonly evidence_refs: readonly string[];
  }[];
  readonly selected_question_id: string;
  readonly outcome_branches: readonly { readonly observation: string; readonly implication: string; readonly next_action: ReviewAction }[];
}
/**
 * 主图先提交能力适用性判断，再由 Runtime 绑定选择身份并开放单能力规划。
 * 这里保存的是模型的可核验主张：真实引用、可达性与区分力仍须受信组件检查，
 * 接受选择不等于执行许可、实验成功或业务要求已经覆盖。
 */
export interface CapabilitySelection {
  readonly capability_ref: string;
  readonly requirement_ref: string;
  readonly hypothesis_ref: string;
  readonly diff_ref: string;
  readonly changed_fields: readonly string[];
  readonly observation_field: string;
  /** 当前假设要求测量发生在此登记阶段完成之后。历史选择和非时序能力可省略。 */
  readonly after_stage_ref?: string;
  readonly reachability_reason: string;
  readonly discrimination_reason: string;
}
/**
 * 能力缺口的可核验接口主张；不是“业务结果尚未知”，也不是安装或执行新工具的授权。
 * 已有 v3 归档仍可缺少此对象；CAPABILITY_FIRST Runtime 对新提案强制绑定真实合同。
 */
export type CapabilityGapSpec = {
  readonly version: 1;
  readonly requirement_ref: string;
  readonly hypothesis_ref: string;
  readonly diff_ref: string;
} & (
  | {readonly kind:"NO_REGISTERED_CAPABILITY";readonly required_operation:string}
  | ({readonly capability_ref:string} & (
    | {readonly kind:"INPUT_FIELD_MISSING";readonly input_name:string}
    | {readonly kind:"INPUT_VALUE_UNSUPPORTED";readonly input_name:string;readonly required_value:string}
    | {readonly kind:"OBSERVATION_MISSING";readonly observation_field:string}
    | {readonly kind:"STAGE_MISSING";readonly stage_ref:string;readonly after_stage_ref?:string}
    | {readonly kind:"INVOCATION_MASKS_CHANGE";readonly observation_field:string}
  ))
);
/**
 * Planner 提交业务选择，可信编译器填入固定能力/阶段/观察身份。
 * 部分草案合法，缺项由 Runtime 一次反馈；编译器不得替模型猜输入、断言和对照。
 */
export interface PlanDraft {
  readonly objective: string;
  /** 受信选择回执的绑定；共享协议允许旧/部分草案，具体模式由 Runtime 强制。 */
  readonly selection_ref?: string;
  readonly selection_digest?: string;
  readonly capability_ref?: string;
  readonly phase_stages?: readonly string[];
  readonly requirement_ref?: string;
  readonly diff_ref?: string;
  readonly changed_fields?: readonly string[];
  /** 显式嵌套版本；缺省仍按历史 claim 语义解析，不重写旧账本。 */
  readonly plan_semantics_version?: 2;
  /** 仅表达预测关系。新增/保留要求由 Runtime 从冻结审查请求绑定。 */
  readonly forecast_relation?: "SAME" | "DIFFERENT";
  readonly claim?: "MAY_CHANGE" | "SHOULD_PRESERVE";
  readonly inputs?: readonly CheckInput[];
  readonly control_inputs?: readonly CheckInput[];
  readonly observation_field?: string;
  readonly operator?: CheckExpectation["operator"];
  readonly expected_value?: string;
  readonly expected_baseline?: string;
  readonly expected_candidate?: string;
  readonly control_relation?: "SAME" | "DIFFERENT";
  /** 纯函数主组与对照可在两版表现不同。三组比较保留为预测，不能写入实际覆盖。 */
  readonly control_comparisons?: {
    readonly baseline_primary_to_control: "SAME" | "DIFFERENT";
    readonly candidate_primary_to_control: "SAME" | "DIFFERENT";
    readonly control_between_versions: "SAME" | "DIFFERENT";
  };
  /** 纯函数草案可保留两侧对照的具体预测值，实际关系仍由独立观察计算。 */
  readonly control_forecasts?: { readonly baseline: string; readonly candidate: string };
  /** 有来源绑定的阶段计划分别记录各版本内的主控关系及对照跨版本的关系。 */
  readonly phase_control_forecast_version?: 1;
  readonly control_reason?: string;
  readonly change_reason?: string;
}
interface ReviewDecisionBasis {
  readonly schema_version: 3;
  readonly proposal_id: string;
  readonly based_on_decision_revision: number;
  readonly candidate_epoch: number;
  readonly context_view_ref: string;
  readonly requirement_refs: readonly string[];
  readonly hypothesis_refs: readonly string[];
  readonly evidence_refs: readonly string[];
  readonly expected_information: string;
  readonly rationale: string;
  readonly hypothesis_updates: readonly HypothesisUpdate[];
  readonly decision_frame: DecisionFrame;
}
export type ReviewDecisionProposal = ReviewDecisionBasis & (
  | { readonly action_kind: "READ"; readonly payload: { readonly material_ref: string; readonly start_line: number; readonly end_line: number } }
  | { readonly action_kind: "CLARIFY"; readonly payload: { readonly question: string } }
  | { readonly action_kind: "NOVEL_CHECK"; readonly payload: { readonly objective: string; readonly capability_gap: string; readonly gap_spec?:CapabilityGapSpec } }
  | { readonly action_kind: "STOP"; readonly payload: { readonly reason: string } }
  | { readonly action_kind: "UPDATE_DIRECTION"; readonly payload: { readonly focus: string; readonly focus_requirement_ref?: string } }
  | { readonly action_kind: "SELECT_CAPABILITY"; readonly payload: { readonly selection: CapabilitySelection } }
  | { readonly action_kind: "PLAN_DRAFT"; readonly payload: { readonly draft: PlanDraft } }
  | { readonly action_kind: "ACCEPT_PLAN"; readonly payload: { readonly draft_ref: string; readonly draft_digest: string } }
  /** 只引用 Runtime 已核验的限定反例；summary 和原因仍是模型注解，不是独立裁决。 */
  | { readonly action_kind: "REPORT_FINDING"; readonly payload: {
      readonly version: 1; readonly basis_ref: string; readonly summary: string; readonly unresolved_causes: readonly string[];
    } }
  | { readonly action_kind: "REOPEN_PLANNING"; readonly payload: {
      readonly target: "CAPABILITY" | "PLAN"; readonly artifact_ref: string; readonly artifact_digest: string;
      readonly issue_paths: readonly string[]; readonly reason: string;
    } }
);
function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}
export const reviewDecisionProposalSchema = freezeTree(JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/v3/decision-proposal.schema.json", import.meta.url,
), "utf8")) as Record<string, unknown>);
const ajv = new Ajv2020({ strict: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
const validate = ajv.compile<ReviewDecisionProposal>(reviewDecisionProposalSchema);

/** Graph/模型 → 共享协议 → Runtime 准入；引用、预算与草案接受资格仍由 Runtime 判定。 */
export function parseReviewDecisionProposal(value: unknown): ReviewDecisionProposal {
  if (!validate(value)) {
    // if 是条件分支失败的汇总，不是可修字段；先返回实际 required/type 错误。
    // 缺少字段来自已安装 Schema。拒绝复制未知字段名、原始取值或错误 message，
    // 让模型知道“哪里缺什么”，同时不把异常对象当作新的可信业务材料。
    const issues: DecisionValidationIssue[] = (validate.errors ?? []).filter(error => error.keyword !== "if").slice(0, 8).map(error => ({
      keyword: error.keyword,
      path: /^\/[A-Za-z0-9_/]{0,200}$/.test(error.instancePath) ? error.instancePath : "",
      ...(error.keyword === "required" && /^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(String(error.params.missingProperty))
        ? {missing_field: String(error.params.missingProperty)} : {}),
      ...(error.keyword === "type" && ["object","array","string","integer","number","boolean","null"].includes(String(error.params.type))
        ? {expected_type: String(error.params.type)} : {}),
    }));
    throw new DecisionProposalError(issues);
  }
  return freezeTree(structuredClone(value));
}
