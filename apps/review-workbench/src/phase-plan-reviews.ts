import type {Pool,PoolClient} from "pg";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import type {LocalPhasePlanReviewSource} from "./phase-plan-source.js";
import {ReviewError,type Actor} from "./types.js";

const sha256=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Decision="APPROVE_FOR_ADMISSION"|"NEEDS_REVISION";
type Kind="DECISION"|"REVOCATION";
interface Command {command_id:string;binding_digest:string;reason:string;decision?:Decision}
interface ReviewIdentity {
  schema_version:1;run_id:string;binding_digest:string;tenant_id:string;reviewer_actor_id:string;installation_digest:string;
}
interface Installed {id:string;identity:ReviewIdentity;source:LocalPhasePlanReviewSource}
interface Receipt {
  kind:Kind;review_id:string;binding_digest:string;actor_ref:string;command_id:string;reason:string;
  at:string;decision:Decision|null;execution_authorized:false;release_authorized:false;
}
interface CommandRow {command_id:string;command_digest:string;receipt:Receipt}
interface AdmissionRow {subject:ReviewIdentity;decision:Receipt|null;revocation:Receipt|null}
function check(ok:unknown,code:string,status=409):asserts ok {if(!ok)throw new ReviewError(code,status);}
function object(value:unknown):value is Json {return value!==null&&typeof value==="object"&&!Array.isArray(value);}

function parseCommand(value:unknown,kind:Kind):Command {
  const keys=["command_id","binding_digest","reason",...(kind==="DECISION"?["decision"]:[])];
  check(object(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))&&
    typeof value.command_id==="string"&&uuid.test(value.command_id)&&typeof value.binding_digest==="string"&&sha256.test(value.binding_digest)&&
    typeof value.reason==="string"&&value.reason.trim().length>0&&value.reason.length<=1200&&
    (kind==="REVOCATION"||value.decision==="APPROVE_FOR_ADMISSION"||value.decision==="NEEDS_REVISION"),
    "PHASE_PLAN_REVIEW_COMMAND_INVALID",400);
  return value as unknown as Command;
}

function validateDraft(value:Json) {
  const b=value.binding;
  check(value.schema_version===1&&value.status==="BOUND_PHASE_DRAFT_AWAITING_QA"&&object(b)&&
    typeof b.run_id==="string"&&uuid.test(b.run_id)&&value.binding_digest===digest(b)&&
    value.execution_authorized===false&&value.release_authorized===false&&value.final_eligible===false&&
    Array.isArray(value.current_candidate_coverage)&&value.current_candidate_coverage.length===0,
    "PHASE_PLAN_DRAFT_INVALID");
  return {run_id:b.run_id,binding_digest:String(value.binding_digest)};
}

/**
 * Workbench 会话 → 指派的 QA → 受信 Runtime 计划 → 不可覆盖的决定记录。
 * 一项决定加一次撤回。批准只表示允许提交独立执行准入，不能启动实验或填入覆盖。
 */
export class PhasePlanReviewStore {
  private readonly installed=new Map<string,Installed>();
  constructor(private readonly pool:Pool) {}
  async migrate() {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS egap_phase_plan_review;
      CREATE TABLE IF NOT EXISTS egap_phase_plan_review.objects (
        id text PRIMARY KEY, subject jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS egap_phase_plan_review.commands (
        review_id text NOT NULL REFERENCES egap_phase_plan_review.objects(id),
        command_id uuid NOT NULL, command_digest text NOT NULL, kind text NOT NULL CHECK(kind IN ('DECISION','REVOCATION')),
        receipt jsonb NOT NULL, PRIMARY KEY(review_id,command_id), UNIQUE(review_id,kind)
      );
    `);
  }
  async install(source:LocalPhasePlanReviewSource) {
    // 原件或 ACL 服务暂时不可用时，仍允许恢复同一安装的撤回和历史决定。
    // 任何需要来源权限的读取或批准继续调用 fresh()。
    const prior=(await this.pool.query<{id:string;subject:ReviewIdentity}>(`
      SELECT id,subject FROM egap_phase_plan_review.objects WHERE subject->>'installation_digest'=$1
        AND subject->>'tenant_id'=$2 AND subject->>'reviewer_actor_id'=$3 LIMIT 2
    `,[source.installation_digest,source.tenant_id,source.reviewer_actor_id])).rows;
    check(prior.length<=1,"PHASE_PLAN_REVIEW_INSTALLATION_CONFLICT");
    if(prior[0]) {
      const {id,subject}=prior[0];
      check(digest(subject)===id,"PHASE_PLAN_REVIEW_INSTALLATION_CONFLICT");
      this.installed.set(id,{id,identity:subject,source});
      return id;
    }
    const proof=validateDraft(await source.readCurrent());
    const identity:ReviewIdentity={schema_version:1,...proof,tenant_id:source.tenant_id,
      reviewer_actor_id:source.reviewer_actor_id,installation_digest:source.installation_digest};
    const id=digest(identity);
    await this.pool.query("INSERT INTO egap_phase_plan_review.objects VALUES($1,$2) ON CONFLICT DO NOTHING",[id,identity]);
    const original=(await this.pool.query<{subject:Json}>("SELECT subject FROM egap_phase_plan_review.objects WHERE id=$1",[id])).rows[0];
    check(original&&digest(original.subject)===id,"PHASE_PLAN_REVIEW_INSTALLATION_CONFLICT");
    this.installed.set(id,{id,identity,source});
    return id;
  }
  hasReviews(actor:Actor):boolean {return [...this.installed.values()].some(row=>this.visible(row,actor));}
  private visible(row:Installed,actor:Actor):boolean {
    return actor.role==="QA"&&actor.id===row.identity.reviewer_actor_id&&actor.tenant_id===row.identity.tenant_id;
  }
  private target(id:string,actor:Actor):Installed {
    const dest=this.installed.get(id);
    check(dest&&this.visible(dest,actor),"PHASE_PLAN_REVIEW_NOT_FOUND",404);
    return dest;
  }
  private async fresh(target:Installed):Promise<Json> {
    try {
      const value=await target.source.readCurrent(),proof=validateDraft(value);
      check(proof.binding_digest===target.identity.binding_digest,"PHASE_PLAN_REVIEW_STALE");
      return value;
    } catch(error) {
      if(error instanceof ReviewError)throw error;
      throw new ReviewError("PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE",503);
    }
  }
  private async history(query:Pool|PoolClient,id:string) {
    return (await query.query<CommandRow>(`
      SELECT command_id,command_digest,receipt FROM egap_phase_plan_review.commands WHERE review_id=$1
    `,[id])).rows;
  }
  private summary(target:Installed,history:CommandRow[]) {
    const decision=history.find(item=>item.receipt.kind==="DECISION")?.receipt??null;
    const revocation=history.find(item=>item.receipt.kind==="REVOCATION")?.receipt??null;
    return {id:target.id,run_id:target.identity.run_id,binding_digest:target.identity.binding_digest,decision,revocation,
      status:revocation?"REVOKED":decision?.decision??"AWAITING_QA",execution_authorized:false,release_authorized:false};
  }
  async list(actor:Actor) {
    return Promise.all([...this.installed.values()].filter(target=>this.visible(target,actor)).map(async target=>
      this.summary(target,await this.history(this.pool,target.id))));
  }
  async view(id:string,actor:Actor) {
    const target=this.target(id,actor);
    const history=await this.history(this.pool,id);
    try {
      return {...this.summary(target,history),draft:await this.fresh(target),source_status:"CURRENT"};
    } catch(error) {
      // 已建立的撤回权不依赖当前原件可读。失去来源时只回显授权对象和历史决定。
      if(!(error instanceof ReviewError))throw error;
      return {...this.summary(target,history),draft:null,source_status:error.code};
    }
  }
  /**
   * 受信准入进程读取，而非浏览器调用。两次读取当前批准包围来源重验，避免把历史回执
   * 当作有效授权。返回仅能进入实验自身的准入流程，不占实验预算，也不建立执行许可。
   */
  async verifyApprovalForAdmission(source:LocalPhasePlanReviewSource,id:string,expectedBinding:string) {
    return this.readApprovalBinding(source,id,expectedBinding,"ACTIVE");
  }
  /** 撤回阻止新的派发。已经完成的工具原件可凭当前资料读取权重新关联到原决定。 */
  async readApprovalHistory(source:LocalPhasePlanReviewSource,id:string,expectedBinding:string) {
    return this.readApprovalBinding(source,id,expectedBinding,"HISTORICAL");
  }
  private async readApprovalBinding(source:LocalPhasePlanReviewSource,id:string,expectedBinding:string,mode:"ACTIVE"|"HISTORICAL") {
    check(sha256.test(id)&&sha256.test(expectedBinding),"PHASE_PLAN_ADMISSION_IDENTITIES_REQUIRED",400);
    const current=async()=>{
      const row=(await this.pool.query<AdmissionRow>(`
        SELECT o.subject,d.receipt AS decision,r.receipt AS revocation
          FROM egap_phase_plan_review.objects o
          LEFT JOIN egap_phase_plan_review.commands d ON d.review_id=o.id AND d.kind='DECISION'
          LEFT JOIN egap_phase_plan_review.commands r ON r.review_id=o.id AND r.kind='REVOCATION'
         WHERE o.id=$1
      `,[id])).rows[0];
      check(row&&digest(row.subject)===id&&row.subject.installation_digest===source.installation_digest&&
        row.subject.tenant_id===source.tenant_id&&row.subject.reviewer_actor_id===source.reviewer_actor_id&&
        row.subject.binding_digest===expectedBinding,"PHASE_PLAN_ADMISSION_IDENTITY_MISMATCH");
      const decision=row.decision;
      check((mode==="HISTORICAL"||row.revocation===null)&&decision?.kind==="DECISION"&&decision.actor_ref===source.reviewer_actor_id&&
        decision.review_id===id&&decision.binding_digest===expectedBinding&&decision.decision==="APPROVE_FOR_ADMISSION"&&
        decision.execution_authorized===false&&decision.release_authorized===false,
        "PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE");
      return {subject:row.subject,decision,revocation:row.revocation};
    };
    const before=await current();
    const value=await this.fresh({id,identity:before.subject,source});
    const after=await current();
    check(digest(before)===digest(after),"PHASE_PLAN_ADMISSION_AUTHORITY_CHANGED");
    const binding={schema_version:1,authority:"LOCAL_QA_REVIEWED_SCOPED_PHASE",review_id:id,
      reviewer_actor_id:source.reviewer_actor_id,decision_command_id:after.decision.command_id,
      draft_binding_digest:expectedBinding,draft:value.binding};
    return {status:mode==="ACTIVE"?"SCOPED_PHASE_APPROVAL_REVALIDATED":"SCOPED_PHASE_APPROVAL_HISTORY_REVALIDATED",
      binding,binding_digest:digest(binding),approval_current_status:after.revocation?"REVOKED":"APPROVED_FOR_ADMISSION",
      handoff_scope:mode==="ACTIVE"?"EXECUTION_ADMISSION_ONLY":"HISTORICAL_OWNED_RESULTS_ONLY",
      execution_authorized:false,release_authorized:false,current_candidate_coverage:[]};
  }
  async command(id:string,actor:Actor,value:unknown,kind:Kind):Promise<Receipt> {
    const target=this.target(id,actor),command=parseCommand(value,kind);
    check(command.binding_digest===target.identity.binding_digest,"PHASE_PLAN_REVIEW_BINDING_CONFLICT");
    const commandDigest=digest({actor:actor.id,tenant:actor.tenant_id,kind,command});
    const replay=(history:CommandRow[])=>{
      const saved=history.find(row=>row.command_id===command.command_id);
      check(!saved||saved.command_digest===commandDigest,"PHASE_PLAN_REVIEW_COMMAND_CONFLICT");
      return saved?.receipt;
    };
    const cached=replay(await this.history(this.pool,id));
    if(cached)return cached;
    // ACL/原件读取在账本锁外。提交的是历史审查决定，执行准入仍必须实时复核它。
    if(command.decision==="APPROVE_FOR_ADMISSION")await this.fresh(target);
    const connection=await this.pool.connect();
    try {
      await connection.query("BEGIN");
      const locked=(await connection.query<{subject:Json}>(
        "SELECT subject FROM egap_phase_plan_review.objects WHERE id=$1 FOR UPDATE",[id])).rows[0];
      check(locked&&digest(locked.subject)===id,"PHASE_PLAN_REVIEW_INSTALLATION_CONFLICT");
      const history=await this.history(connection,id),duplicate=replay(history);
      if(duplicate){await connection.query("COMMIT");return duplicate;}
      const previous=this.summary(target,history);
      check(kind==="DECISION"?previous.decision===null:previous.status==="APPROVE_FOR_ADMISSION",
        "PHASE_PLAN_REVIEW_STATE_CONFLICT");
      const at=(await connection.query<{at:Date}>("SELECT clock_timestamp() AS at")).rows[0]!.at;
      const receipt:Receipt={kind,review_id:id,binding_digest:command.binding_digest,actor_ref:actor.id,
        command_id:command.command_id,reason:command.reason,at:at.toISOString(),decision:command.decision??null,
        execution_authorized:false,release_authorized:false};
      await connection.query("INSERT INTO egap_phase_plan_review.commands VALUES($1,$2,$3,$4,$5)",
        [id,command.command_id,commandDigest,kind,receipt]);
      await connection.query("COMMIT");
      return receipt;
    } catch(error){await connection.query("ROLLBACK");throw error;}
    finally {connection.release();}
  }
}
