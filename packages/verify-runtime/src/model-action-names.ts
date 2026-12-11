import type {Json} from "./types.js";

export const modelActionEncoding="REVIEW_ACTION_NAMES_V2";
export const capabilityGapModelName="DECLARE_CAPABILITY_GAP";
export const capabilityGapLedgerName="NOVEL_CHECK";
export const planHandoffModelName="SUBMIT_PLAN_FOR_REVIEW";
export const actionNameAliases=[
  { model_name:capabilityGapModelName, ledger_name:capabilityGapLedgerName,
    meaning:"Declare an unavailable input, observation or stage. Use PLAN_DRAFT to design a test with an existing interface." },
  { model_name:planHandoffModelName, ledger_name:"ACCEPT_PLAN",
    meaning:"Hand off the current experiment design for independent review. Candidate behavior still needs measurement. No dispatch is authorized." },
] as const;
/** 模型接口用明确的意图名称；账本继续保存原 v3 动作，以免重写历史协议。 */
export const modelActionName=(name:string):string=>actionNameAliases.find(alias=>alias.ledger_name===name)?.model_name??name;
export const runtimeActionName=(name:unknown):unknown=>actionNameAliases.find(alias=>alias.model_name===name)?.ledger_name??name;

/**
 * ModelPort 原始 JSON → 固定名称反解 → 原 v3 Schema/权限/能力门禁。
 * 只反解动作与条件分支的名称，不改目标、证据、缺口字段或模型文字；未知结构保留
 * 给共享 Schema 拒绝。原始 wire 已独立保存，解码不能被当作模型作出了另一项决定。
 */
export function expandModelActionNames(body:Json):Json {
  const frame=body.decision_frame;
  const isObject=(v:unknown):v is Json=>v!==null&&typeof v==="object"&&!Array.isArray(v);
  return {...body,action_kind:runtimeActionName(body.action_kind),
    ...(isObject(frame)&&Array.isArray(frame.outcome_branches)?{decision_frame:{...frame,
      outcome_branches:frame.outcome_branches.map(branch=>isObject(branch)?
        {...branch,next_action:runtimeActionName(branch.next_action)}:branch)}}:{})};
}
