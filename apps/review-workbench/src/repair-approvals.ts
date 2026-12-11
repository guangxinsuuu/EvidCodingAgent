import {createHash,randomUUID} from "node:crypto";
import type {Pool,PoolClient} from "pg";
import {digest} from "@egap/verify-runtime/review-inputs";
import {ReviewError,type Actor} from "./types.js";
import type {LocalRepairBrief} from "./repair-follow-up.js";
import {parseGitHubRepairBrief,type GitHubRepairBrief,type GitHubRepairSource} from "./github-repair-source.js";
import {parseGitHubReplayRepairBrief} from "./github-replay-repair-source.js";
import {gitBaselineRestoreAdapter,hasScopedR6Regression} from "./git-baseline-restore.js";
import {usesVerifiedRepairBehavior} from "./repair-behavior-context.js";
import {anchoredScopeRepairAdapter,followUpComparisonRepairAdapter,followUpRestoreRepairAdapter,isRepairScopeRequest,
  referenceScopeRepairAdapter,usesCheckedScopeAdapter,type RepairScopeRequest} from "./repair-scope-request.js";

export interface LocalRepairPolicy {
  approver_actor_id:string;
  allowed_paths:readonly string[];
  approval_ttl_seconds:number;
  max_run_seconds:number;
  provider?:LiveRepairProvider;
}
export interface RepairReviewObject {
  schema_version:1;
  action:"LOCAL_ISOLATED_CODE_REPAIR";
  brief:LocalRepairBrief|GitHubRepairBrief;
  approver_actor_id:string;
  allowed_paths:readonly string[];
  approval_ttl_seconds:number;
  budget:{attempts:1;max_run_seconds:number};
  approved_provider?:LiveRepairProvider;
  continuation_of?:string;
  release_authorized:false;
}
interface Installation {id:string;object:RepairReviewObject;readCurrent:()=>Promise<RepairReviewObject["brief"]>}
type Decision="APPROVED"|"REJECTED";
interface DecisionRecord {
  decision:Decision;actor_ref:string;reason:string;recorded_at:string;expires_at:string|null;
}
interface Revocation {actor_ref:string;reason:string;recorded_at:string}
interface ApprovalRow {
  id:string;reviewed_object:RepairReviewObject;version:number;
  decision:DecisionRecord|null;revocation:Revocation|null;
}
type AttemptState="RESERVED"|"BLOCKED_BEFORE_DISPATCH"|"DISPATCH_ADMITTED";
interface Attempt {
  id:string;input_digest:string;state:AttemptState;reserved_at:Date;dispatch_id:string|null;dispatch_at:Date|null;
}
interface Command {
  command_id:string;reviewed_object_digest:string;reason:string;expected_version?:number;decision?:Decision;
}
interface CommandReceipt {approval_id:string;command_id:string;recorded_version:number;decision:DecisionRecord|null;revocation:Revocation|null}
export interface RepairReservation {approval_id:string;reviewed_object_digest:string;attempt_id:string;payload_digest:string}
export type RepairAttemptResult=
  |{status:"CANDIDATE_PROPOSED";candidate_digest:string;candidate_commit:string;candidate_tree:string}
  |{status:"NO_CHANGE_PROPOSED"}
  |{status:"SCOPE_CHANGE_REQUEST";scope_request?:RepairScopeRequest}
  |{status:"PROPOSAL_REJECTED"|"UNKNOWN";code:string};
type RepairProviderIdentity={adapter:string;execution_mode:"scripted-fake"|"live";identity_digest:string};
type LiveRepairProvider=RepairProviderIdentity&{execution_mode:"live"};
export interface RepairDispatchReceipt {
  result:RepairAttemptResult;
  provider:RepairProviderIdentity;
  usage:{input_tokens:number|null;output_tokens:number|null};
  business_verified:false;
  release_authorized:false;
}

export const repairApprovalId=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const personnelId=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function requireThat(ok:unknown,code:string,status=409):asserts ok {if(!ok)throw new ReviewError(code,status);}
function object(value:unknown):value is Record<string,unknown> {
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function exact(value:Record<string,unknown>,keys:string[]):boolean {
  return Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
function positive(value:unknown,max:number):value is number {
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=1&&value<=max;
}
function isRepairProvider(value:unknown):value is RepairProviderIdentity {
  return object(value)&&exact(value,["adapter","execution_mode","identity_digest"])&&
    typeof value.adapter==="string"&&personnelId.test(value.adapter)&&
    (value.execution_mode==="scripted-fake"||value.execution_mode==="live")&&
    typeof value.identity_digest==="string"&&repairApprovalId.test(value.identity_digest);
}

/**
 * 固定人员批准覆盖具体编码通道。旧审批未登记模型身份，仍可走原脚本校准；
 * Live 需要审批正文中的适配器及身份摘要完全一致。
 */
export function assertRepairProvider(review:RepairReviewObject,provider:unknown):void {
  requireThat(review.approved_provider ?
    isRepairProvider(provider)&&digest(provider)===digest(review.approved_provider) :
    provider===undefined||isRepairProvider(provider)&&provider.execution_mode==="scripted-fake",
    "REPAIR_PROVIDER_OUTSIDE_APPROVAL");
}

/** 回执只允许稳定状态、标识和计量。模型正文留在私有提案原件，不进审批详情。 */
export function validateRepairDispatchReceipt(value:unknown):asserts value is RepairDispatchReceipt {
  const validUsage=(count:unknown)=>count===null||typeof count==="number"&&Number.isSafeInteger(count)&&count>=0;
  requireThat(object(value)&&exact(value,["result","provider","usage","business_verified","release_authorized"])&&
    value.business_verified===false&&value.release_authorized===false&&
    isRepairProvider(value.provider)&&
    object(value.usage)&&exact(value.usage,["input_tokens","output_tokens"])&&
    validUsage(value.usage.input_tokens)&&validUsage(value.usage.output_tokens)&&object(value.result),
    "REPAIR_OUTCOME_INVALID",400);
  const result=value.result;
  if(result.status==="CANDIDATE_PROPOSED") {
    const gitId=/^[a-f0-9]{40}$/;
    requireThat(exact(result,["status","candidate_digest","candidate_commit","candidate_tree"])&&
      typeof result.candidate_digest==="string"&&repairApprovalId.test(result.candidate_digest)&&
      typeof result.candidate_commit==="string"&&gitId.test(result.candidate_commit)&&
      typeof result.candidate_tree==="string"&&gitId.test(result.candidate_tree),"REPAIR_OUTCOME_INVALID",400);
  } else if(result.status==="PROPOSAL_REJECTED"||result.status==="UNKNOWN") {
    requireThat(exact(result,["status","code"])&&typeof result.code==="string"&&/^REPAIR_[A-Z0-9_]{1,90}$/.test(result.code),
      "REPAIR_OUTCOME_INVALID",400);
  } else if(result.status==="SCOPE_CHANGE_REQUEST"&&usesCheckedScopeAdapter(value.provider.adapter)) {
    requireThat(exact(result,["status","scope_request"])&&isRepairScopeRequest(result.scope_request),
      "REPAIR_OUTCOME_INVALID",400);
  } else {
    requireThat(exact(result,["status"])&&(result.status==="NO_CHANGE_PROPOSED"||result.status==="SCOPE_CHANGE_REQUEST"),
      "REPAIR_OUTCOME_INVALID",400);
  }
}

/** 只接受安装者选择的明确源码路径。浏览器不能在批准时扩大写范围或追加预算。 */
export function validateLocalRepairPolicy(value:unknown):LocalRepairPolicy {
  requireThat(object(value)&&exact(value,["approver_actor_id","allowed_paths","approval_ttl_seconds","max_run_seconds",
    ...(Object.hasOwn(value,"provider")?["provider"]:[])])&&
    typeof value.approver_actor_id==="string"&&personnelId.test(value.approver_actor_id)&&
    Array.isArray(value.allowed_paths)&&value.allowed_paths.length>=1&&value.allowed_paths.length<=32&&
    new Set(value.allowed_paths).size===value.allowed_paths.length&&value.allowed_paths.every(path=>
      typeof path==="string"&&path.length<=512&&/^[A-Za-z0-9_./-]+$/.test(path)&&
      path.split("/").every(part=>part&&part!=="."&&part!==".."&&!part.startsWith(".")))&&
    positive(value.approval_ttl_seconds,86_400)&&positive(value.max_run_seconds,3_600)&&
    (!Object.hasOwn(value,"provider")||isRepairProvider(value.provider)&&value.provider.execution_mode==="live"),
    "REPAIR_POLICY_INVALID",400);
  return value as unknown as LocalRepairPolicy;
}

function makeReviewObject(brief:RepairReviewObject["brief"],policyInput:LocalRepairPolicy):RepairReviewObject {
  const policy=validateLocalRepairPolicy(policyInput);
  const {brief_ref,brief_digest,...basis}=brief;
  requireThat(brief.kind==="PROPOSED_REPAIR_BRIEF"&&
    brief.authorization_status==="PENDING_REVIEW"&&brief.repair_authorized===false&&brief.release_authorized===false&&
    brief_ref==="repair-brief:"+brief_digest&&brief_digest===digest(basis),"REPAIR_BRIEF_INVALID",400);
  requireThat(policy.allowed_paths.every(path=>brief.proposed_source_paths.some(proposed=>proposed.path===path)),
    "REPAIR_POLICY_EXCEEDS_BRIEF",400);
  return {schema_version:1,action:"LOCAL_ISOLATED_CODE_REPAIR",brief:structuredClone(brief),
    approver_actor_id:policy.approver_actor_id,allowed_paths:[...policy.allowed_paths].sort(),
    approval_ttl_seconds:policy.approval_ttl_seconds,budget:{attempts:1,max_run_seconds:policy.max_run_seconds},
    ...(policy.provider?{approved_provider:structuredClone(policy.provider)}:{}),
    release_authorized:false};
}
/** 内部执行器的输入摘要来自已审对象和一次尝试，不能传入另一份补丁范围或执行预算。 */
export function bindRepairReservation(reviewed:RepairReviewObject,attemptId:string):RepairReservation {
  const approval=digest(reviewed);
  return {approval_id:approval,reviewed_object_digest:approval,attempt_id:attemptId,
    payload_digest:digest({kind:"LOCAL_ISOLATED_CODE_REPAIR_ATTEMPT",version:1,approved_object:reviewed,attempt_id:attemptId})};
}
/** 执行、恢复和复验使用同一批准的稳定尝试身份。换进程不能形成新的预算项。 */
export function localRepairReservation(reviewed:RepairReviewObject):RepairReservation {
  const bytes=createHash("sha256").update("egap-approved-repair-attempt.v1/"+digest(reviewed)).digest().subarray(0,16);
  bytes[6]=(bytes[6]!&0x0f)|0x50;
  bytes[8]=(bytes[8]!&0x3f)|0x80;
  const hex=bytes.toString("hex");
  const id=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  return bindRepairReservation(reviewed,id);
}
function parseCommand(value:unknown,revoke:boolean):Command {
  const keys=["command_id","reviewed_object_digest","reason",...(revoke?[]:["expected_version","decision"])];
  requireThat(object(value)&&exact(value,keys)&&typeof value.command_id==="string"&&uuid.test(value.command_id)&&
    typeof value.reviewed_object_digest==="string"&&repairApprovalId.test(value.reviewed_object_digest)&&
    typeof value.reason==="string"&&value.reason.trim()&&value.reason.length<=1500&&
    (revoke||positive(value.expected_version,2147483647)&&(value.decision==="APPROVED"||value.decision==="REJECTED")),
    "REPAIR_COMMAND_INVALID",400);
  return value as unknown as Command;
}

/**
 * Workbench 会话 → 精确审阅对象 → PostgreSQL 决定与审计。专用安装配置划定负责人；
 * SOURCE 角色本身不产生修复权。执行端须用同一受信对象先 reserve、再 beginDispatch。
 * 撤销与准入按同一顺序锁批准行，再访问尝试。决策、占用和撤销分别可追溯。
 */
export class RepairApprovalStore {
  private readonly installed=new Map<string,Installation>();
  constructor(readonly pool:Pool) {}

  private async tx<T>(fn:(c:PoolClient)=>Promise<T>):Promise<T> {
    const c=await this.pool.connect();
    try {await c.query("BEGIN");const value=await fn(c);await c.query("COMMIT");return value;}
    catch(error){await c.query("ROLLBACK");throw error;}finally{c.release();}
  }
  async migrate():Promise<void> {
    await this.tx(async c=>{
      await c.query("SELECT pg_advisory_xact_lock(184321,8)");
      // 用两个唯一槽位替换旧的每 Run 唯一约束。原行保留在首单，续单不能覆盖原批准或消费记录。
      await c.query(`CREATE SCHEMA IF NOT EXISTS egap_repair_reviews;
        CREATE TABLE IF NOT EXISTS egap_repair_reviews.approvals (
          id text PRIMARY KEY, review_run_id uuid NOT NULL, reviewed_object jsonb NOT NULL, version integer NOT NULL DEFAULT 1,
          decision jsonb, revocation jsonb, continuation_of text REFERENCES egap_repair_reviews.approvals(id));
        ALTER TABLE egap_repair_reviews.approvals ADD COLUMN IF NOT EXISTS continuation_of text REFERENCES egap_repair_reviews.approvals(id);
        ALTER TABLE egap_repair_reviews.approvals DROP CONSTRAINT IF EXISTS approvals_review_run_id_key;
        CREATE UNIQUE INDEX IF NOT EXISTS repair_first_approval_per_run ON egap_repair_reviews.approvals(review_run_id)
          WHERE continuation_of IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS repair_one_continuation ON egap_repair_reviews.approvals(continuation_of)
          WHERE continuation_of IS NOT NULL;
        CREATE TABLE IF NOT EXISTS egap_repair_reviews.attempts (
          id uuid PRIMARY KEY, approval_id text NOT NULL UNIQUE REFERENCES egap_repair_reviews.approvals(id),
          input_digest text NOT NULL, state text NOT NULL CHECK(state IN ('RESERVED','BLOCKED_BEFORE_DISPATCH','DISPATCH_ADMITTED')),
          reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(), dispatch_id uuid, dispatch_at timestamptz);
        CREATE TABLE IF NOT EXISTS egap_repair_reviews.commands (
          approval_id text NOT NULL REFERENCES egap_repair_reviews.approvals(id),
          command_id uuid NOT NULL, command_digest text NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(approval_id,command_id));
        CREATE TABLE IF NOT EXISTS egap_repair_reviews.outcomes (
          attempt_id uuid PRIMARY KEY REFERENCES egap_repair_reviews.attempts(id),
          dispatch_id uuid NOT NULL, receipt_digest text NOT NULL, receipt jsonb NOT NULL);
        CREATE TABLE IF NOT EXISTS egap_repair_reviews.events (
          seq bigserial PRIMARY KEY, approval_id text NOT NULL REFERENCES egap_repair_reviews.approvals(id),
          kind text NOT NULL, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());`);
    });
  }

  /** 受信启动器登记待审对象。一次续单绑定已结算的原范围请求或受支持的定位纠正。 */
  async install(readCurrent:()=>Promise<LocalRepairBrief>,policy:LocalRepairPolicy,expectedId?:string,
    continuationOf?:string):Promise<string> {
    const brief=await readCurrent();
    requireThat(brief.authority==="LOCAL_SCOPED_VERIFICATION","REPAIR_BRIEF_INVALID",400);
    return this.installBound(brief,readCurrent,policy,expectedId,continuationOf);
  }

  /** 单 PR 的只读源 → 待审对象。重启时保留历史批准和撤销路径，实际占用或派发仍走 App 重验。 */
  async installGitHub(source:GitHubRepairSource,policy:LocalRepairPolicy,expectedId?:string):Promise<string> {
    return this.installGitHubBound(source,parseGitHubRepairBrief,policy,expectedId);
  }

  /** 新的原键重放协议复用同一来源屏障和一次修复预算，由安装配置选择专用解析器。 */
  async installGitHubReplay(source:GitHubRepairSource,policy:LocalRepairPolicy,expectedId?:string):Promise<string> {
    return this.installGitHubBound(source,parseGitHubReplayRepairBrief,policy,expectedId);
  }

  private async installGitHubBound(source:GitHubRepairSource,parse:(brief:unknown)=>GitHubRepairBrief,
    policy:LocalRepairPolicy,expectedId?:string):Promise<string> {
    requireThat(!policy.provider||usesVerifiedRepairBehavior(policy.provider.adapter),"REPAIR_GITHUB_PROVIDER_CONTEXT_REQUIRED",400);
    const readCurrent=async()=>{
      const current=parse(await source.readCurrent());
      requireThat(current.project.tenant_id===source.tenant_id&&current.project.project_id===source.project_id&&
        current.brief_digest===source.expected_brief_digest,"REPAIR_SOURCE_CHANGED");
      return current;
    };
    // 从同一数据库受信审批行还原审查身份。不能通过离线材料登记新的批准。
    const existing=(await this.pool.query<{id:string;reviewed_object:RepairReviewObject}>(`
      SELECT id,reviewed_object FROM egap_repair_reviews.approvals
      WHERE reviewed_object->'brief'->>'brief_digest'=$1 AND reviewed_object->'brief'->>'authority'='GITHUB_SCOPED_VERIFICATION'
        AND reviewed_object->'brief'->'project'->>'tenant_id'=$2 AND reviewed_object->'brief'->'project'->>'project_id'=$3
      LIMIT 2`,[source.expected_brief_digest,source.tenant_id,source.project_id])).rows;
    requireThat(existing.length<=1,"REPAIR_REVIEW_OBJECT_CONFLICT");
    const prior=existing[0];
    if(prior)requireThat(digest(prior.reviewed_object)===prior.id&&(!expectedId||expectedId===prior.id),"REPAIR_REVIEW_OBJECT_CONFLICT");
    const brief=prior?parse(prior.reviewed_object.brief):await readCurrent();
    return this.installBound(brief,readCurrent,policy,prior?.id??expectedId);
  }

  private async installBound(brief:RepairReviewObject["brief"],readCurrent:Installation["readCurrent"],policy:LocalRepairPolicy,
    expectedId?:string,continuationOf?:string):Promise<string> {
    const base=makeReviewObject(brief,policy);
    requireThat(continuationOf===undefined||repairApprovalId.test(continuationOf),"REPAIR_CONTINUATION_ID_INVALID",400);
    requireThat(![followUpRestoreRepairAdapter,gitBaselineRestoreAdapter].includes(base.approved_provider?.adapter??"")||continuationOf,
      "REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED");
    const reviewed:RepairReviewObject={...base,...(continuationOf?{continuation_of:continuationOf}:{})},id=digest(reviewed);
    requireThat(expectedId===undefined||id===expectedId,"REPAIR_REVIEW_OBJECT_CONFLICT");
    await this.tx(async c=>{
      const slot=[reviewed.brief.review_run_id,continuationOf??null];
      const current=async()=>(await c.query<{id:string}>("SELECT id FROM egap_repair_reviews.approvals "+
        "WHERE review_run_id=$1 AND continuation_of IS NOT DISTINCT FROM $2",slot)).rows[0];
      const existing=await current();
      if(continuationOf&&!existing)await this.assertContinuation(c,continuationOf,reviewed);
      const inserted=await c.query(`INSERT INTO egap_repair_reviews.approvals(id,review_run_id,reviewed_object,continuation_of)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[id,reviewed.brief.review_run_id,reviewed,continuationOf??null]);
      const active=await current();
      // 原槽位和唯一续单都只能恢复同一对象。并发进程无法为一个范围申请登记多个预算。
      requireThat(active?.id===id,"REPAIR_REVIEW_ALREADY_BOUND");
      await this.lock(c,id);
      if(inserted.rowCount)await this.event(c,id,"REPAIR_REVIEW_REGISTERED",{brief_digest:reviewed.brief.brief_digest,
        ...(continuationOf?{continuation_of:continuationOf}:{})});
    });
    this.installed.set(id,{id,object:reviewed,readCurrent});
    return id;
  }

  /** 仅一次续单。原尝试已结算且未生成候选，新通道和原代码范围仍交同一负责人确认。 */
  private async assertContinuation(c:PoolClient,priorId:string,next:RepairReviewObject) {
    const before=await this.lock(c,priorId),prior=before.reviewed_object;
    const restoreAdapter=next.approved_provider?.adapter;
    const restore=prior.approved_provider?.adapter===followUpComparisonRepairAdapter&&
      (restoreAdapter===followUpRestoreRepairAdapter||restoreAdapter===gitBaselineRestoreAdapter&&
        hasScopedR6Regression(prior.brief.follow_up?.recurrence.observations))&&
      prior.brief.follow_up&&next.brief.follow_up&&prior.brief.recheck.source_result_protocol==="saas-reevaluation-admission-v1"&&
      prior.brief.finding.requirement_ref==="R6"&&prior.brief.finding.obligation_ref==="R6:NEW_FACTS_NEW_ASSESSMENT"&&
      digest(prior.brief)===digest(next.brief);
    const scopeContinuation=!prior.brief.follow_up&&!next.brief.follow_up&&usesCheckedScopeAdapter(next.approved_provider?.adapter);
    requireThat(!prior.continuation_of&&(restore||scopeContinuation)&&before.decision?.decision==="APPROVED"&&
      before.decision.actor_ref===prior.approver_actor_id&&
      before.revocation===null&&prior.brief.review_run_id===next.brief.review_run_id&&
      prior.approver_actor_id===next.approver_actor_id&&digest(prior.brief.project)===digest(next.brief.project)&&
      digest(prior.brief.source)===digest(next.brief.source)&&digest(prior.brief.finding)===digest(next.brief.finding)&&
      prior.brief.review_bundle_digest===next.brief.review_bundle_digest&&
      digest(prior.allowed_paths)===digest(next.allowed_paths)&&next.budget.max_run_seconds<=prior.budget.max_run_seconds&&
      next.approval_ttl_seconds<=prior.approval_ttl_seconds&&
      digest(prior.approved_provider??null)!==digest(next.approved_provider),"REPAIR_CONTINUATION_OUTSIDE_SCOPE");
    const {behavior_context:oldContext,...oldObligation}=prior.brief.recheck;
    const {behavior_context:context,...newObligation}=next.brief.recheck;
    requireThat(restore||context&&digest(oldObligation)===digest(newObligation),"REPAIR_CONTINUATION_ORIGINALS_CHANGED");
    const reservation=localRepairReservation(prior);
    const row=(await c.query<{receipt:unknown;receipt_digest:string;dispatch_at:Date}>(`
      SELECT o.receipt,o.receipt_digest,t.dispatch_at FROM egap_repair_reviews.attempts t
      JOIN egap_repair_reviews.outcomes o ON o.attempt_id=t.id AND o.dispatch_id=t.dispatch_id
      WHERE t.id=$1 AND t.input_digest=$2 AND t.approval_id=$3 AND t.state='DISPATCH_ADMITTED'
    `,[reservation.attempt_id,reservation.payload_digest,priorId])).rows[0];
    requireThat(row&&digest(row.receipt)===row.receipt_digest&&
      Date.parse(before.decision.recorded_at)<=row.dispatch_at.getTime()&&
      row.dispatch_at.getTime()<Date.parse(before.decision.expires_at??""),"REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED");
    validateRepairDispatchReceipt(row.receipt);
    assertRepairProvider(prior,row.receipt.provider);
    const result=row.receipt.result;
    // v7 的模型文本位置已确定被拒绝，可以换成 v8 的真实坐标。续单不得新增上下文、
    // 扩大写入范围、沿用旧批准或动用此出口重试 UNKNOWN。
    const anchorCorrection=result.status==="PROPOSAL_REJECTED"&&result.code==="REPAIR_CODEX_EDIT_NOT_UNIQUE"&&
      prior.approved_provider?.adapter===anchoredScopeRepairAdapter&&next.approved_provider?.adapter===referenceScopeRepairAdapter&&
      digest(oldContext??null)===digest(context);
    // 比较式模型给出无效编辑时，只允许同一负责人确认一次已验证基线单行还原。未结算与已封存候选不进入该通道。
    const restoreCorrection=restore&&result.status==="PROPOSAL_REJECTED"&&result.code==="REPAIR_CODEX_EDIT_INVALID";
    requireThat(restore?restoreCorrection:result.status==="SCOPE_CHANGE_REQUEST"||anchorCorrection,"REPAIR_CONTINUATION_SCOPE_REQUEST_REQUIRED");
  }

  private target(id:string,actor?:Actor):Installation {
    const target=this.installed.get(id);
    requireThat(target&&(!actor||this.visible(target,actor)),"REPAIR_REVIEW_NOT_FOUND",404);
    return target;
  }
  private visible(target:Installation,actor:Actor):boolean {
    return this.visibleToOwner(target.object,actor);
  }
  private visibleToOwner(object:RepairReviewObject,actor:Actor):boolean {
    return actor.role==="SOURCE"&&actor.id===object.approver_actor_id&&actor.tenant_id===object.brief.project.tenant_id;
  }
  hasReviews(actor:Actor):boolean {return [...this.installed.values()].some(target=>this.visible(target,actor));}
  private async fresh(target:Installation):Promise<void> {
    let verified:RepairReviewObject["brief"];
    try {verified=await target.readCurrent();}
    catch {throw new ReviewError("REPAIR_SOURCE_UNVERIFIED",409);}
    requireThat(digest(verified)===digest(target.object.brief),"REPAIR_SOURCE_CHANGED");
  }
  private async lock(c:PoolClient,id:string):Promise<ApprovalRow> {
    const row=(await c.query<ApprovalRow>("SELECT * FROM egap_repair_reviews.approvals WHERE id=$1 FOR UPDATE",[id])).rows[0];
    requireThat(row&&digest(row.reviewed_object)===id,"REPAIR_REVIEW_OBJECT_CONFLICT");
    return row;
  }
  private async event(c:PoolClient,id:string,kind:string,payload:object):Promise<void> {
    await c.query("INSERT INTO egap_repair_reviews.events(approval_id,kind,payload) VALUES($1,$2,$3)",[id,kind,payload]);
  }
  private async replay(db:Pool|PoolClient,id:string,command:Command,commandDigest:string) {
    const prior=(await db.query<{command_digest:string;receipt:CommandReceipt}>(
      "SELECT command_digest,receipt FROM egap_repair_reviews.commands WHERE approval_id=$1 AND command_id=$2",[id,command.command_id])).rows[0];
    requireThat(!prior||prior.command_digest===commandDigest,"REPAIR_COMMAND_ID_CONFLICT");
    return prior?.receipt;
  }

  async list(actor:Actor) {
    const ids=[...this.installed.values()].filter(target=>this.visible(target,actor)).map(entry=>entry.id);
    if(!ids.length)return [];
    const rows=(await this.pool.query<{id:string;version:number;decision:DecisionRecord|null;revocation:Revocation|null}>(
      "SELECT id,version,decision,revocation FROM egap_repair_reviews.approvals WHERE id=ANY($1::text[]) ORDER BY id",[ids])).rows;
    return rows.map(row=>{
      const target=this.target(row.id,actor);
      return {approval_id:row.id,version:row.version,decision:row.decision?.decision??"PENDING_REVIEW",
        revoked:row.revocation!==null,candidate_sha:target.object.brief.source.candidate.commit,
        requirement_ref:target.object.brief.finding.requirement_ref};
    });
  }
  async view(id:string,actor:Actor) {
    this.target(id,actor);
    return this.readView(id);
  }

  /** 私有证据审计只检查已经登记的对象及原负责人。无需重安装或写入新的审批。 */
  async viewArchivedByOwner(id:string,actor:Actor) {
    return this.readView(id,actor);
  }

  private async readView(id:string,archiveOwner?:Actor) {
    // 单条只读查询给人同一时点的批准与执行视图。历史决定独立于实时资格。
    const row=(await this.pool.query<ApprovalRow & {now:Date;attempt:Attempt|null;outcome:RepairDispatchReceipt|null;
      outcome_digest:string|null;outcome_dispatch_id:string|null}>(`
      SELECT a.*,clock_timestamp() AS now,to_jsonb(t) AS attempt,o.receipt AS outcome,
        o.receipt_digest AS outcome_digest,o.dispatch_id AS outcome_dispatch_id
      FROM egap_repair_reviews.approvals a LEFT JOIN egap_repair_reviews.attempts t ON t.approval_id=a.id
      LEFT JOIN egap_repair_reviews.outcomes o ON o.attempt_id=t.id WHERE a.id=$1`,[id])).rows[0];
    if(archiveOwner)requireThat(row&&this.visibleToOwner(row.reviewed_object,archiveOwner),"REPAIR_REVIEW_NOT_FOUND",404);
    requireThat(row&&digest(row.reviewed_object)===id,"REPAIR_REVIEW_OBJECT_CONFLICT");
    if(row.outcome) {
      validateRepairDispatchReceipt(row.outcome);
      assertRepairProvider(row.reviewed_object,row.outcome.provider);
      requireThat(row.attempt?.state==="DISPATCH_ADMITTED"&&row.attempt.dispatch_id===row.outcome_dispatch_id,
        "REPAIR_OUTCOME_DISPATCH_CONFLICT");
      requireThat(row.outcome_digest===digest(row.outcome),"REPAIR_OUTCOME_DIGEST_CONFLICT");
    }
    const active=row.decision?.decision==="APPROVED"&&row.revocation===null&&
      Date.parse(row.decision.expires_at??"")>row.now.getTime();
    return {approval_id:id,version:row.version,reviewed_object_digest:id,reviewed_object:row.reviewed_object,
      decision_record:row.decision,revocation_record:row.revocation,attempt:row.attempt,outcome:row.outcome,
      eligible_for_fresh_dispatch_check:active&&(!row.attempt||row.attempt.state==="RESERVED"),
      possibly_dispatched:row.attempt?.state==="DISPATCH_ADMITTED"&&(!row.outcome||row.outcome.result.status==="UNKNOWN"),release_authorized:false};
  }

  async decide(id:string,actor:Actor,value:unknown) {return this.command(id,actor,value,false);}
  async revoke(id:string,actor:Actor,value:unknown) {return this.command(id,actor,value,true);}

  private async command(id:string,actor:Actor,value:unknown,revoke:boolean):Promise<CommandReceipt> {
    const target=this.target(id,actor),command=parseCommand(value,revoke);
    requireThat(command.reviewed_object_digest===id,"REPAIR_REVIEW_OBJECT_CONFLICT");
    const commandDigest=digest({kind:revoke?"REVOKE":"DECIDE",actor:actor.id,tenant:actor.tenant_id,command});
    const cached=await this.replay(this.pool,id,command,commandDigest);
    if(cached)return cached;
    // 撤销与拒绝即使来源不可读也有效；批准和派发各自重新核对当前原件。
    const github=target.object.brief.authority==="GITHUB_SCOPED_VERIFICATION";
    if(command.decision==="APPROVED"&&!github)await this.fresh(target);
    return this.tx(async c=>{
      const row=await this.lock(c,id);
      const prior=await this.replay(c,id,command,commandDigest);
      if(prior)return prior;
      if(github&&command.decision==="APPROVED") {
        requireThat(row.version===command.expected_version&&!row.decision,"REPAIR_DECISION_STALE");
        await this.fresh(target);
      }
      const timestamp=(await c.query<{t:Date}>("SELECT clock_timestamp() AS t")).rows[0]!.t;
      let payload:DecisionRecord|Revocation;
      if(revoke) {
        requireThat(row.decision?.decision==="APPROVED"&&!row.revocation,"REPAIR_APPROVAL_NOT_REVOCABLE");
        payload={actor_ref:actor.id,reason:command.reason,recorded_at:timestamp.toISOString()};
        row.revocation=payload;
        await c.query("UPDATE egap_repair_reviews.attempts SET state='BLOCKED_BEFORE_DISPATCH' WHERE approval_id=$1 AND state='RESERVED'",[id]);
      } else {
        requireThat(row.version===command.expected_version&&!row.decision,"REPAIR_DECISION_STALE");
        const decision=command.decision!;
        payload={decision,actor_ref:actor.id,reason:command.reason,recorded_at:timestamp.toISOString(),
          expires_at:decision==="APPROVED"?new Date(timestamp.getTime()+target.object.approval_ttl_seconds*1000).toISOString():null};
        row.decision=payload;
      }
      const receipt={approval_id:id,command_id:command.command_id,recorded_version:row.version+1,
        decision:row.decision,revocation:row.revocation};
      await c.query("UPDATE egap_repair_reviews.approvals SET version=$2,decision=$3,revocation=$4 WHERE id=$1",
        [id,receipt.recorded_version,row.decision,row.revocation]);
      await c.query("INSERT INTO egap_repair_reviews.commands VALUES($1,$2,$3,$4)",[id,command.command_id,commandDigest,receipt]);
      await this.event(c,id,revoke?"REPAIR_APPROVAL_REVOKED":"REPAIR_DECISION_RECORDED",payload);
      return receipt;
    });
  }

  private reservation(request:RepairReservation):Installation {
    const target=this.target(request.approval_id);
    requireThat(uuid.test(request.attempt_id)&&digest(request)===digest(bindRepairReservation(target.object,request.attempt_id)),
      "REPAIR_RESERVATION_INVALID",400);
    return target;
  }
  /** 供受信执行器装配固定输入。这个只读值没有准入权限。 */
  executionObject(id:string):RepairReviewObject {return structuredClone(this.target(id).object);}

  async outcome(request:RepairReservation):Promise<RepairDispatchReceipt|undefined> {
    return (await this.settledDispatch(request))?.receipt;
  }

  /** 验证端需要原 dispatch_id 来核对 C1，不从文件或模型接受一个自报派发。 */
  async settledDispatch(request:RepairReservation):Promise<{dispatch_id:string;receipt:RepairDispatchReceipt}|undefined> {
    const target=this.reservation(request);
    const row=(await this.pool.query<{receipt:RepairDispatchReceipt;receipt_digest:string;dispatch_id:string}>(`
      SELECT o.receipt,o.receipt_digest,o.dispatch_id FROM egap_repair_reviews.outcomes o
      JOIN egap_repair_reviews.attempts t ON t.id=o.attempt_id
      WHERE t.approval_id=$1 AND t.id=$2 AND t.input_digest=$3
        AND t.state='DISPATCH_ADMITTED' AND t.dispatch_id=o.dispatch_id`,[
      request.approval_id,request.attempt_id,request.payload_digest])).rows[0];
    requireThat(!row||row.receipt_digest===digest(row.receipt),"REPAIR_OUTCOME_DIGEST_CONFLICT");
    if(row) {
      validateRepairDispatchReceipt(row.receipt);
      assertRepairProvider(target.object,row.receipt.provider);
    }
    return row ? {dispatch_id:row.dispatch_id,receipt:row.receipt} : undefined;
  }

  /** 结算真实原尝试。撤销已在途的授权后仍保留事实；相同结算幂等，不开放再派发。 */
  async settleDispatch(request:RepairReservation,dispatchId:string,receipt:RepairDispatchReceipt):Promise<void> {
    const target=this.reservation(request);
    requireThat(uuid.test(dispatchId),"REPAIR_OUTCOME_INVALID",400);
    validateRepairDispatchReceipt(receipt);
    assertRepairProvider(target.object,receipt.provider);
    const fingerprint=digest(receipt);
    await this.tx(async c=>{
      const row=await this.lock(c,request.approval_id);
      const attempt=(await c.query<Attempt>("SELECT * FROM egap_repair_reviews.attempts WHERE approval_id=$1",[row.id])).rows[0];
      requireThat(attempt?.id===request.attempt_id&&attempt.input_digest===request.payload_digest&&
        attempt.state==="DISPATCH_ADMITTED"&&attempt.dispatch_id===dispatchId,"REPAIR_OUTCOME_DISPATCH_CONFLICT");
      const prior=(await c.query<{receipt_digest:string;dispatch_id:string}>("SELECT receipt_digest,dispatch_id FROM egap_repair_reviews.outcomes WHERE attempt_id=$1",
        [attempt.id])).rows[0];
      if(prior) {
        requireThat(prior.dispatch_id===dispatchId&&prior.receipt_digest===fingerprint,"REPAIR_OUTCOME_IMMUTABLE");
        return;
      }
      await c.query("INSERT INTO egap_repair_reviews.outcomes VALUES($1,$2,$3,$4)",[attempt.id,dispatchId,fingerprint,receipt]);
      await this.event(c,row.id,"REPAIR_DISPATCH_SETTLED",{attempt_id:attempt.id,dispatch_id:dispatchId,status:receipt.result.status,
        receipt_digest:fingerprint});
    });
  }
  private async assertActive(c:PoolClient,row:ApprovalRow):Promise<void> {
    const current=(await c.query<{t:Date}>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    requireThat(row.decision?.decision==="APPROVED"&&!row.revocation&&
      Date.parse(row.decision.expires_at??"")>current.getTime(),"REPAIR_APPROVAL_INACTIVE");
  }

  /** 仅内部执行器使用。唯一记录占用一次修复预算，尚未给外部进程派发资格。 */
  async reserve(request:RepairReservation):Promise<Attempt> {
    const target=this.reservation(request);
    return this.tx(async c=>{
      const row=await this.lock(c,target.id);
      const existing=(await c.query<Attempt>("SELECT * FROM egap_repair_reviews.attempts WHERE approval_id=$1",[row.id])).rows[0];
      if(existing) {
        requireThat(existing.id===request.attempt_id&&existing.input_digest===request.payload_digest,"REPAIR_ATTEMPT_ALREADY_BOUND");
        return existing;
      }
      await this.assertActive(c,row);
      if(target.object.brief.authority==="GITHUB_SCOPED_VERIFICATION") {
        await this.fresh(target);
        await this.assertActive(c,row);
      }
      const attempt=(await c.query<Attempt>(`INSERT INTO egap_repair_reviews.attempts(id,approval_id,input_digest,state)
        VALUES($1,$2,$3,'RESERVED') RETURNING *`,[request.attempt_id,row.id,request.payload_digest])).rows[0]!;
      await this.event(c,row.id,"REPAIR_ATTEMPT_RESERVED",{attempt_id:attempt.id,input_digest:attempt.input_digest});
      return attempt;
    });
  }

  /**
   * 与撤销共享批准行锁。只有首次成功的本地调用得到一次允许信号；断线后的重查
   * 只能显示原 dispatch_id 可能在途，不能凭重放再次启动 Codex。
   */
  async beginDispatch(request:RepairReservation,provider?:RepairProviderIdentity) {
    const target=this.reservation(request);
    assertRepairProvider(target.object,provider);
    const github=target.object.brief.authority==="GITHUB_SCOPED_VERIFICATION";
    if(!github)await this.fresh(target);
    return this.tx(async c=>{
      const row=await this.lock(c,target.id);
      const attempt=(await c.query<Attempt>("SELECT * FROM egap_repair_reviews.attempts WHERE approval_id=$1",[row.id])).rows[0];
      requireThat(attempt?.id===request.attempt_id&&attempt.input_digest===request.payload_digest,"REPAIR_ATTEMPT_BINDING_MISMATCH");
      if(attempt.state==="DISPATCH_ADMITTED")return {dispatch_authorized:false,status:"POSSIBLY_IN_FLIGHT",dispatch_id:attempt.dispatch_id};
      await this.assertActive(c,row);
      requireThat(attempt.state==="RESERVED","REPAIR_ATTEMPT_BLOCKED");
      if(github) {
        // 同一批准锁下重验当前 PR，再核对可能触到的有效期。已派发的重放只保留原派发身份。
        await this.fresh(target);
        await this.assertActive(c,row);
      }
      const dispatch=(await c.query<Attempt>(`UPDATE egap_repair_reviews.attempts
        SET state='DISPATCH_ADMITTED',dispatch_id=$2,dispatch_at=clock_timestamp() WHERE id=$1 RETURNING *`,
        [attempt.id,randomUUID()])).rows[0]!;
      await this.event(c,row.id,"REPAIR_DISPATCH_ADMITTED",{attempt_id:attempt.id,dispatch_id:dispatch.dispatch_id,
        ...(provider?{provider:provider}:{})});
      return {dispatch_authorized:true,status:"DISPATCH_ADMITTED",dispatch_id:dispatch.dispatch_id,
        max_run_until:new Date(dispatch.dispatch_at!.getTime()+target.object.budget.max_run_seconds*1000).toISOString(),
        reviewed_object:structuredClone(target.object)};
    });
  }
}
