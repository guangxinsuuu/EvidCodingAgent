import type {Pool,PoolClient} from "pg";
import {canonical,digest} from "./store.js";
import {ReviewError,type Actor} from "./types.js";
import type {LocalWordingReviewSource} from "./wording-review-source.js";

const decisions=["MEETS_SCOPED_WORDING_RULE","WORDING_REVISION_REQUIRED","WORDING_INCONCLUSIVE"] as const;
type Decision=typeof decisions[number];
type CommandKind="decision"|"revoke";
type Choice={command_id:string;packet_digest:string;reason:string;decision?:Decision};
type SubjectKey={tenant_id:string;reviewer_actor_id:string;packet_digest:string};
type Subject={key:SubjectKey;candidate_sha:string;baseline_sha:string;case:string;stage:string;qa_review_item:string;rule_excerpt_sha256:string};
type Target={id:string;subject:Subject;source:LocalWordingReviewSource};
type Receipt={review_id:string;command_id:string;packet_digest:string;actor_ref:string;kind:CommandKind;decision:Decision|null;
  reason:string;at:string;scope:"HISTORICAL_STAGE_WORDING";current_candidate_coverage:never[];release_authorized:false};
type HistoryRow={command_id:string;command_digest:string;receipt:Receipt};
function check(ok:unknown,code:string,status=409):asserts ok{if(!ok)throw new ReviewError(code,status);}
function parseChoice(input:unknown,kind:CommandKind):Choice{
  const v=input as Choice|undefined;
  const fields=["command_id","packet_digest","reason",...(kind==="decision"?["decision"]:[])];
  check(v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===fields.length&&fields.every(key=>Object.hasOwn(v,key))&&
    typeof v.command_id==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.command_id)&&
    typeof v.packet_digest==="string"&&/^[a-f0-9]{64}$/.test(v.packet_digest)&&
    typeof v.reason==="string"&&v.reason.trim().length>0&&v.reason.length<=1200&&
    (kind==="revoke"||v.decision&&decisions.includes(v.decision)),"WORDING_REVIEW_COMMAND_INVALID",400);
  return {...v,reason:v.reason.trim()};
}

/** 已安装归档 → 指派 QA → 只读审查或追加意见。该账本不接 Execution、Finding 和 Final。 */
export class WordingReviewStore {
  private readonly installed=new Map<string,Target>();
  constructor(private readonly pool:Pool){}
  async migrate(){
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS egap_wording_review;
      CREATE TABLE IF NOT EXISTS egap_wording_review.packets(id text PRIMARY KEY,subject jsonb NOT NULL);
      CREATE TABLE IF NOT EXISTS egap_wording_review.commands(
        review_id text NOT NULL REFERENCES egap_wording_review.packets(id),
        command_id uuid NOT NULL, command_digest text NOT NULL,
        kind text NOT NULL CHECK(kind IN ('decision','revoke')), receipt jsonb NOT NULL,
        PRIMARY KEY(review_id,command_id),UNIQUE(review_id,kind));`);
  }
  async install(source:LocalWordingReviewSource){
    const {tenant_id,reviewer_actor_id,packet_digest}=source;
    const key={tenant_id,reviewer_actor_id,packet_digest};
    const id=digest(canonical(key));
    let subject=(await this.pool.query<{subject:Subject}>(
      "SELECT subject FROM egap_wording_review.packets WHERE id=$1",[id])).rows[0]?.subject;
    // 已安装的对象即使原件暂时不可读，也允许恢复决定历史和撤回。
    if(!subject){
      const packet=await source.readCurrent();
      subject={key,candidate_sha:packet.candidate.candidate_sha,baseline_sha:packet.baseline.candidate_sha,case:packet.case,
        stage:packet.stage,qa_review_item:packet.qa_review_item,rule_excerpt_sha256:packet.reference_rule.excerpt_sha256};
      await this.pool.query("INSERT INTO egap_wording_review.packets VALUES ($1,$2) ON CONFLICT DO NOTHING",[id,subject]);
      const existing=(await this.pool.query<{subject:Subject}>(
        "SELECT subject FROM egap_wording_review.packets WHERE id=$1",[id])).rows[0]?.subject;
      check(existing&&canonical(existing)===canonical(subject),"WORDING_REVIEW_INSTALLATION_CONFLICT");
    }
    check(digest(canonical(subject.key))===id,"WORDING_REVIEW_INSTALLATION_CONFLICT");
    this.installed.set(id,{id,subject,source});
    return id;
  }
  private visible(row:Target,actor:Actor){
    return actor.role==="QA"&&actor.id===row.subject.key.reviewer_actor_id&&actor.tenant_id===row.subject.key.tenant_id;
  }
  hasReviews(actor:Actor){return [...this.installed.values()].some(row=>this.visible(row,actor));}
  private target(id:string,actor:Actor){
    const row=this.installed.get(id);
    check(row&&this.visible(row,actor),"WORDING_REVIEW_NOT_FOUND",404);
    return row;
  }
  private async read(db:Pool|PoolClient,id:string){
    return (await db.query<HistoryRow>(
      "SELECT command_id::text,command_digest,receipt FROM egap_wording_review.commands WHERE review_id=$1",[id])).rows;
  }
  private status(history:HistoryRow[]){
    const decision=history.find(row=>row.receipt.kind==="decision")?.receipt??null;
    const revocation=history.find(row=>row.receipt.kind==="revoke")?.receipt??null;
    return {decision,revocation,status:revocation?"REVOKED":decision?.decision??"AWAITING_QA"};
  }
  async list(actor:Actor){
    return Promise.all([...this.installed.values()].filter(row=>this.visible(row,actor)).map(async row=>{
      const {case:caseLabel,stage,qa_review_item,candidate_sha}=row.subject;
      return {id:row.id,case:caseLabel,stage,qa_review_item,candidate_sha,status:this.status(await this.read(this.pool,row.id)).status};
    }));
  }
  async view(id:string,actor:Actor){
    const dest=this.target(id,actor);
    const packet=await dest.source.readCurrent().catch(()=>null);
    return {id,subject:dest.subject,packet,...this.status(await this.read(this.pool,id)),release_authorized:false};
  }
  /** 同一事务锁住审查对象，让决定、撤回和重复提交都读取同一序列。撤回不要求原件在线。 */
  async command(id:string,actor:Actor,input:unknown,kind:CommandKind){
    const dest=this.target(id,actor),choice=parseChoice(input,kind);
    check(choice.packet_digest===dest.subject.key.packet_digest,"WORDING_REVIEW_STALE");
    const commandDigest=digest(canonical({kind,choice}));
    const client=await this.pool.connect();
    try{
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const {rows}=await client.query<{subject:Subject}>("SELECT subject FROM egap_wording_review.packets WHERE id=$1 FOR UPDATE",[id]);
      check(rows[0]&&canonical(rows[0].subject)===canonical(dest.subject),"WORDING_REVIEW_STALE");
      const history=await this.read(client,id);
      const prior=history.find(row=>row.command_id===choice.command_id);
      if(prior){
        check(prior.command_digest===commandDigest,"WORDING_REVIEW_COMMAND_CONFLICT");
        await client.query("COMMIT");
        return prior.receipt;
      }
      const {decision,revocation}=this.status(history);
      check(kind==="decision"?!decision:decision&&!revocation,"WORDING_REVIEW_TRANSITION_REJECTED");
      if(kind==="decision"){
        // 安装源只读有界本机文件。网络、模型和产品执行均不进入人员决定事务。
        await dest.source.readCurrent();
      }
      const {rows:clock}=await client.query<{at:Date}>("SELECT clock_timestamp() AS at");
      const receipt:Receipt={review_id:id,command_id:choice.command_id,packet_digest:choice.packet_digest,actor_ref:actor.id,kind,
        decision:choice.decision??null,reason:choice.reason,at:clock[0]!.at.toISOString(),scope:"HISTORICAL_STAGE_WORDING",
        current_candidate_coverage:[],release_authorized:false};
      await client.query("INSERT INTO egap_wording_review.commands VALUES($1,$2,$3,$4,$5)",[id,choice.command_id,commandDigest,kind,receipt]);
      await client.query("COMMIT");
      return receipt;
    }catch(error){
      await client.query("ROLLBACK");throw error;
    }finally{client.release();}
  }
}
