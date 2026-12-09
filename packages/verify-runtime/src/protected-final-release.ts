import {createPublicKey,randomUUID,verify,type KeyObject} from "node:crypto";
import type {PoolClient} from "pg";
import {validateFinalCandidateScope,type FinalCandidateScope,type ProtectedFinalStore} from "./protected-final-store.js";
import {Store} from "./store.js";
import {canonical,digest,requireThat} from "./types.js";

interface ReleaseAuthorizationIdentity {
  schema_version:1;purpose:"PUBLISH_PROTECTED_FINAL_CHECK";approval_id:string;decision_ref:string;scope_sha256:string;
  reviewer_ref:string;issued_at:string;
}
export type FinalReleaseAuthorization=ReleaseAuthorizationIdentity & (
  {action:"APPROVE";expires_at:string}|{action:"REVOKE"});
export interface SignedFinalReleaseAuthorization {
  key_id:string;signature:string;authorization:FinalReleaseAuthorization;
}
export interface ProtectedReleaseKey {
  key_id:string;reviewer_ref:string;tenant_id:string;project_id:string;public_key:KeyObject;
}
interface LedgerRow {
  approval:SignedFinalReleaseAuthorization;approval_sha256:string;scope:FinalCandidateScope;
  reserved_at:Date|null;revocation:SignedFinalReleaseAuthorization|null;revoked_at:Date|null;
}
export interface FinalPublisherIdentity {
  app_id:string;installation_id:string;repository_id:string;
}
type PreparationRow={operation_ref:string;binding:unknown;prepared_at:Date};
type DispatchStart={operation_ref:string;dispatch_id:string;scope_sha256:string;started_at:Date};
type DispatchObservation={kind:"OUTCOME_UNCONFIRMED";remote_check_id:null}|{kind:"REMOTE_CHECK_VERIFIED";remote_check_id:string};
type DispatchHistory=DispatchStart&{uncertain_at:Date|null;confirmed_at:Date|null;remote_check_id:string|null};
const identifier=/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ref=/^final:[0-9a-f]{64}$/;
const operation=/^final-check:[0-9a-f]{64}$/;
const roleName=/^[a-z_][a-z0-9_]{0,62}$/;

/** 接收独立发布岗位的公钥配置。调用方按当前私有装配读取，签名文件自身不能携带信任根。 */
export function parseActiveReleaseKeys(input:unknown):ProtectedReleaseKey[] {
  type Row=Omit<ProtectedReleaseKey,"public_key">&{public_key_pem:string;active:boolean};
  requireThat(Array.isArray(input)&&input.length>0&&input.length<=32,"FINAL_RELEASE_KEYRING_INVALID",400);
  const keys:ProtectedReleaseKey[]=[];
  for(const value of input) {
    const row=value as Row;
    requireThat(exact(row,["key_id","reviewer_ref","tenant_id","project_id","public_key_pem","active"])&&
      [row.key_id,row.reviewer_ref,row.tenant_id,row.project_id].every(part=>typeof part==="string"&&identifier.test(part))&&
      typeof row.active==="boolean"&&typeof row.public_key_pem==="string"&&row.public_key_pem.length<=512&&
      /^-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----(?:\r?\n)?$/.test(row.public_key_pem),
      "FINAL_RELEASE_KEYRING_INVALID",400);
    const {public_key_pem,active,...identity}=row;
    let key:KeyObject;
    try {key=createPublicKey(public_key_pem);}
    catch {requireThat(false,"FINAL_RELEASE_KEYRING_INVALID",400);}
    requireThat(key.asymmetricKeyType==="ed25519","FINAL_RELEASE_KEYRING_INVALID",400);
    if(active)keys.push({...identity,public_key:key});
  }
  return keys;
}

export function finalReleaseSigningBytes(authorization:FinalReleaseAuthorization){
  return Buffer.from(canonical(authorization),"utf8");
}
function instant(value:unknown){
  const parsed=typeof value==="string"?Date.parse(value):NaN;
  return Number.isFinite(parsed)&&new Date(parsed).toISOString()===value?parsed:NaN;
}
function exact(value:unknown,fields:string[]){
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&
    Object.keys(value).length===fields.length&&fields.every(field=>Object.hasOwn(value,field));
}
function checkedScope(scope:FinalCandidateScope){
  validateFinalCandidateScope(scope);
  requireThat(scope.github_target?.final_check_app_id,"FINAL_RELEASE_INDEPENDENT_PUBLISHER_REQUIRED",400);
  return structuredClone(scope);
}

/** 准备与历史回读共用同一份外部操作身份。它绑定发布者的真实安装及准确的合并树。 */
function checkPreparation(scope:FinalCandidateScope,approvalId:string,decisionRef:string,publisher:FinalPublisherIdentity|undefined){
  const target=scope.github_target!;
  requireThat(publisher&&exact(publisher,["app_id","installation_id","repository_id"])&&
    typeof publisher.installation_id==="string"&&/^[1-9][0-9]{0,19}$/.test(publisher.installation_id)&&
    publisher.app_id===target.final_check_app_id&&publisher.repository_id===target.repository_id,
    "FINAL_RELEASE_PUBLICATION_TARGET_INVALID",400);
  return {schema_version:1,purpose:"PREPARE_PROTECTED_FINAL_CHECK",approval_id:approvalId,decision_ref:decisionRef,
    scope_sha256:digest(scope),candidate_sha:scope.candidate_commit,candidate_tree:scope.candidate_tree,publisher:{...publisher}};
}

/**
 * Final 资格确认与人员发布授权分别留证。发布岗位加载独立签名公钥，用本库事务
 * 保存原授权、预约和撤回。预约只固定待复核动作，未取得 GitHub 发布资格。
 */
export class ProtectedFinalReleaseApprovals {
  private readonly db:Store;
  constructor(url:string,private readonly final?:Pick<ProtectedFinalStore,"verifyPublicationOriginals">,
    private readonly readActiveReleaseKeys:()=>readonly ProtectedReleaseKey[]=()=>[]){
    this.db=new Store(url);
  }
  async close(){await this.db.close();}

  /** 由独立部署身份初始化。这里的表与 QA 原件、Final 决定使用不同的写入职责。 */
  async migrate(writerRole?:string){
    await this.db.transaction(async client=>{
      await client.query("SELECT pg_advisory_xact_lock(671894234)");
      await client.query(`CREATE SCHEMA IF NOT EXISTS protected_final_release;
        CREATE TABLE IF NOT EXISTS protected_final_release.approvals(
          approval_id uuid PRIMARY KEY,
          approval jsonb NOT NULL,approval_sha256 text NOT NULL,scope jsonb NOT NULL,
          reserved_at timestamptz,revocation jsonb,revoked_at timestamptz,
          CHECK((revocation IS NULL)=(revoked_at IS NULL))
        );
        CREATE TABLE IF NOT EXISTS protected_final_release.prepared_checks(
          approval_id uuid PRIMARY KEY REFERENCES protected_final_release.approvals(approval_id),
          operation_ref text UNIQUE NOT NULL, binding jsonb NOT NULL, prepared_at timestamptz NOT NULL
        );
        CREATE TABLE IF NOT EXISTS protected_final_release.check_dispatches(
          operation_ref text PRIMARY KEY REFERENCES protected_final_release.prepared_checks(operation_ref),
          dispatch_id uuid UNIQUE NOT NULL,scope_sha256 text UNIQUE NOT NULL,started_at timestamptz NOT NULL
        );
        CREATE TABLE IF NOT EXISTS protected_final_release.check_dispatch_observations(
          dispatch_id uuid REFERENCES protected_final_release.check_dispatches(dispatch_id),
          kind text,remote_check_id text,observed_at timestamptz NOT NULL,
          PRIMARY KEY(dispatch_id,kind),
          CHECK((kind='OUTCOME_UNCONFIRMED' AND remote_check_id IS NULL) OR
                (kind='REMOTE_CHECK_VERIFIED' AND remote_check_id IS NOT NULL AND remote_check_id ~ '^[1-9][0-9]{0,19}$'))
        );
        CREATE OR REPLACE FUNCTION protected_final_release.keep_approval_history()
          RETURNS trigger LANGUAGE plpgsql AS $history$
        BEGIN
          IF (NEW.approval_id, NEW.approval, NEW.approval_sha256, NEW.scope)
              IS DISTINCT FROM (OLD.approval_id, OLD.approval, OLD.approval_sha256, OLD.scope)
            OR (OLD.reserved_at IS NOT NULL OR OLD.revoked_at IS NOT NULL)
              AND NEW.reserved_at IS DISTINCT FROM OLD.reserved_at
            OR OLD.revoked_at IS NOT NULL AND (NEW.revocation,NEW.revoked_at)
              IS DISTINCT FROM (OLD.revocation,OLD.revoked_at) THEN
            RAISE EXCEPTION 'FINAL_RELEASE_HISTORY_IMMUTABLE' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $history$;
        DO $install$
        BEGIN
          IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='protected_final_release.approvals'::regclass
            AND tgname='keep_approval_history') THEN
            CREATE TRIGGER keep_approval_history BEFORE UPDATE ON protected_final_release.approvals
              FOR EACH ROW EXECUTE FUNCTION protected_final_release.keep_approval_history();
          END IF;
        END;
        $install$;`);
      if(writerRole!==undefined){
        requireThat(typeof writerRole==="string"&&roleName.test(writerRole),"FINAL_RELEASE_WRITER_ROLE_INVALID",400);
        const {rows}=await client.query<{usable:boolean}>(`SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole
          AND NOT rolreplication AND NOT rolbypassrls AS usable FROM pg_roles WHERE rolname=$1`,[writerRole]);
        requireThat(rows[0]?.usable,"FINAL_RELEASE_WRITER_ROLE_INVALID",400);
        // 派发与对账只追加历史，发布角色没有改写原操作、远端回执或独立验收的权限。
        const role='"'+writerRole+'"';
        await client.query(`GRANT USAGE ON SCHEMA protected_final_release TO ${role};
          GRANT SELECT, INSERT (approval_id,approval,approval_sha256,scope), UPDATE (reserved_at,revocation,revoked_at)
          ON protected_final_release.approvals TO ${role};
          GRANT SELECT, INSERT ON protected_final_release.prepared_checks,protected_final_release.check_dispatches,
            protected_final_release.check_dispatch_observations TO ${role};`);
      }
    });
  }

  private verifyOwner(scope:FinalCandidateScope,envelope:SignedFinalReleaseAuthorization,action:"APPROVE"|"REVOKE"){
    const auth=envelope?.authorization,fields=["schema_version","purpose","approval_id","decision_ref","scope_sha256",
      "reviewer_ref","issued_at","action",...(action==="APPROVE"?["expires_at"]:[])];
    requireThat(exact(envelope,["authorization","key_id","signature"])&&exact(auth,fields)&&auth.schema_version===1&&
      auth.purpose==="PUBLISH_PROTECTED_FINAL_CHECK"&&auth.action===action&&typeof auth.approval_id==="string"&&uuid.test(auth.approval_id)&&
      typeof auth.decision_ref==="string"&&ref.test(auth.decision_ref)&&auth.scope_sha256===digest(scope)&&
      typeof auth.reviewer_ref==="string"&&identifier.test(auth.reviewer_ref)&&Number.isFinite(instant(auth.issued_at))&&
      (auth.action!=="APPROVE"||instant(auth.issued_at)<instant(auth.expires_at))&&
      typeof envelope.key_id==="string"&&identifier.test(envelope.key_id)&&
      typeof envelope.signature==="string"&&/^[A-Za-z0-9_-]{86}$/.test(envelope.signature),"FINAL_RELEASE_APPROVAL_SCOPE_INVALID",400);
    const keys=this.readActiveReleaseKeys().filter(key=>key.key_id===envelope.key_id&&key.reviewer_ref===auth.reviewer_ref&&
      key.tenant_id===scope.tenant_id&&key.project_id===scope.project_id);
    requireThat(keys.length===1&&keys[0]!.public_key.type==="public"&&keys[0]!.public_key.asymmetricKeyType==="ed25519"&&
      verify(null,finalReleaseSigningBytes(auth),keys[0]!.public_key,Buffer.from(envelope.signature,"base64url")),
      "FINAL_RELEASE_APPROVAL_SIGNATURE_INVALID",403);
    return auth;
  }

  private checkRow(row:LedgerRow|undefined,id:string,scope:FinalCandidateScope):asserts row is LedgerRow {
    requireThat(row&&digest(row.scope)===digest(scope)&&row.approval_sha256===digest(row.approval)&&
      row.approval.authorization.approval_id===id,"FINAL_RELEASE_APPROVAL_MISMATCH",404);
  }

  private checkActive(scope:FinalCandidateScope,row:LedgerRow,decisionRef:string,currentAt:Date){
    const auth=this.verifyOwner(scope,row.approval,"APPROVE");
    requireThat(auth.action==="APPROVE"&&auth.decision_ref===decisionRef&&row.revoked_at===null&&
      instant(auth.issued_at)<=currentAt.getTime()&&currentAt.getTime()<instant(auth.expires_at),
      "FINAL_RELEASE_APPROVAL_INACTIVE",409);
    return auth;
  }

  private async lock(client:PoolClient,id:string,scope:FinalCandidateScope){
    await client.query("SET LOCAL statement_timeout = '5s'");
    const row=(await client.query<LedgerRow>(`SELECT approval,approval_sha256,scope,reserved_at,revocation,revoked_at
      FROM protected_final_release.approvals WHERE approval_id=$1 FOR UPDATE`,[id])).rows[0];
    this.checkRow(row,id,scope);
    // 在取得行锁之后读数据库时间，阻止排队等待期间到期的签名进入新预约。
    const currentAt=(await client.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0]!.now;
    return {row,currentAt};
  }

  /** 已锁定批准后读取准确待派发对象。用原序列重建身份，拒绝以同一批准换 App 安装或候选。 */
  private async prepared(client:PoolClient,scope:FinalCandidateScope,id:string,decisionRef:string,
    publisher:FinalPublisherIdentity,operationRef:string){
    const expected=checkPreparation(scope,id,decisionRef,publisher);
    const saved=(await client.query<PreparationRow>(`SELECT operation_ref,binding,prepared_at
      FROM protected_final_release.prepared_checks WHERE approval_id=$1`,[id])).rows[0];
    requireThat(saved&&saved.operation_ref===operationRef&&operationRef==="final-check:"+digest(expected)&&
      digest(saved.binding)===digest(expected),"FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT",409);
    return {saved,expected};
  }

  private async readDispatch(client:PoolClient,operationRef:string){
    return (await client.query<DispatchHistory>(`SELECT d.operation_ref,d.dispatch_id,d.scope_sha256,d.started_at,
      u.observed_at AS uncertain_at,c.observed_at AS confirmed_at,c.remote_check_id
      FROM protected_final_release.check_dispatches d
      LEFT JOIN protected_final_release.check_dispatch_observations u ON u.dispatch_id=d.dispatch_id AND u.kind='OUTCOME_UNCONFIRMED'
      LEFT JOIN protected_final_release.check_dispatch_observations c ON c.dispatch_id=d.dispatch_id AND c.kind='REMOTE_CHECK_VERIFIED'
      WHERE d.operation_ref=$1`,[operationRef])).rows[0];
  }

  /**
   * GitHub 资格审计在读取原投递和规则前、后调用。同一查询截面核对原签名、预约、撤回与时效。
   * 使用只读数据库角色即可。结果只陈述此时观察到的权限，未锁定未来派发。
   */
  async readReservation(scope:FinalCandidateScope,approvalId:string,decisionRef:string){
    const subject=checkedScope(scope);
    requireThat(typeof approvalId==="string"&&uuid.test(approvalId)&&typeof decisionRef==="string"&&ref.test(decisionRef),
      "FINAL_RELEASE_RESERVATION_INPUT_INVALID",400);
    return this.db.transaction(async client=>{
      await client.query("SET TRANSACTION READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const row=(await client.query<LedgerRow&{checked_at:Date}>(`SELECT approval,approval_sha256,scope,
        reserved_at,revocation,revoked_at,clock_timestamp() AS checked_at FROM protected_final_release.approvals WHERE approval_id=$1`,
        [approvalId])).rows[0];
      this.checkRow(row,approvalId,subject);
      const auth=this.checkActive(subject,row,decisionRef,row.checked_at);
      requireThat(row.reserved_at,"FINAL_RELEASE_RESERVATION_REQUIRED",409);
      return {status:"FINAL_RELEASE_RESERVATION_CURRENT" as const,approval_id:approvalId,scope_sha256:auth.scope_sha256,
        decision_ref:decisionRef,reserved_at:row.reserved_at.toISOString(),checked_at:row.checked_at.toISOString(),release_authorized:false};
    });
  }

  /** 签名明确覆盖候选、发布者和原决定。重复提交只能恢复同一份签名。 */
  async register(scope:FinalCandidateScope,input:SignedFinalReleaseAuthorization){
    const subject=checkedScope(scope),envelope=structuredClone(input),auth=this.verifyOwner(subject,envelope,"APPROVE");
    requireThat(auth.action==="APPROVE","FINAL_RELEASE_APPROVAL_ACTION_INVALID",400);
    const fingerprint=digest(envelope);
    return this.db.transaction(async client=>{
      // 授权时间使用数据库时钟，避免由调用方指定。冲突后只返回原有身份。
      const inserted=await client.query(`
        INSERT INTO protected_final_release.approvals(approval_id,approval,approval_sha256,scope)
        SELECT $1,$2,$3,$4 WHERE $5::timestamptz<=statement_timestamp() AND statement_timestamp()<$6::timestamptz
        ON CONFLICT DO NOTHING`,[auth.approval_id,envelope,fingerprint,subject,auth.issued_at,auth.expires_at]);
      if(!inserted.rowCount){
        const old=await client.query<{approval_sha256:string}>(
          "SELECT approval_sha256 FROM protected_final_release.approvals WHERE approval_id=$1",[auth.approval_id]);
        requireThat(old.rows[0],"FINAL_RELEASE_APPROVAL_OUTSIDE_TIME_WINDOW",409);
        requireThat(old.rows[0].approval_sha256===fingerprint,"FINAL_RELEASE_APPROVAL_CONFLICT",409);
      }
      return {status:"FINAL_RELEASE_APPROVAL_RECORDED",approval_id:auth.approval_id,scope_sha256:auth.scope_sha256,
        decision_ref:auth.decision_ref,release_authorized:false};
    });
  }

  /** 预约引用已通过的原裁决。事务重查时间、签名当前权限和撤回，避免慢原件读取跨越授权时限。 */
  async reserve(scope:FinalCandidateScope,approvalId:string,decisionRef:string){
    const subject=checkedScope(scope);
    requireThat(typeof approvalId==="string"&&uuid.test(approvalId)&&typeof decisionRef==="string"&&ref.test(decisionRef),
      "FINAL_RELEASE_RESERVATION_INPUT_INVALID",400);
    requireThat(this.final,"FINAL_RELEASE_FINAL_READER_REQUIRED");
    const proof=await this.final.verifyPublicationOriginals(subject,decisionRef);
    requireThat(proof.status==="FINAL_ORIGINALS_VERIFIED"&&proof.decision_ref===decisionRef,"FINAL_RELEASE_CURRENT_ORIGINALS_REQUIRED",409);
    return this.db.transaction(async client=>{
      const {row,currentAt}=await this.lock(client,approvalId,subject);
      const auth=this.checkActive(subject,row,decisionRef,currentAt);
      // 同一已批准身份只预约一次。原件核对的时间保留给未来派发前的资格重验。
      const reservedAt=row.reserved_at??currentAt;
      if(!row.reserved_at)await client.query("UPDATE protected_final_release.approvals SET reserved_at=$2 WHERE approval_id=$1",
        [approvalId,reservedAt]);
      return {status:"FINAL_CHECK_RESERVED_FOR_REVALIDATION",approval_id:approvalId,scope_sha256:auth.scope_sha256,
        decision_ref:decisionRef,reserved_at:reservedAt.toISOString(),release_authorized:false};
    });
  }

  /**
   * GitHub 资格审计完成后保存待派发的准确对象。预约、撤回和准备共用授权行锁。
   * 相同批准只登记一次。此表只接受追加，后续派发仍必须读取批准当前状态和实时门禁。
   */
  async prepareCheck(scope:FinalCandidateScope,approvalId:string,decisionRef:string,publisher:FinalPublisherIdentity){
    const subject=checkedScope(scope);
    requireThat(typeof approvalId==="string"&&uuid.test(approvalId)&&typeof decisionRef==="string"&&ref.test(decisionRef),
      "FINAL_RELEASE_RESERVATION_INPUT_INVALID",400);
    const binding=checkPreparation(subject,approvalId,decisionRef,publisher);
    const operationRef="final-check:"+digest(binding);
    requireThat(this.final,"FINAL_RELEASE_FINAL_READER_REQUIRED");
    const proof=await this.final.verifyPublicationOriginals(subject,decisionRef);
    requireThat(proof.status==="FINAL_ORIGINALS_VERIFIED"&&proof.decision_ref===decisionRef,"FINAL_RELEASE_CURRENT_ORIGINALS_REQUIRED",409);
    return this.db.transaction(async client=>{
      const {row,currentAt}=await this.lock(client,approvalId,subject);
      this.checkActive(subject,row,decisionRef,currentAt);
      requireThat(row.reserved_at,"FINAL_RELEASE_RESERVATION_REQUIRED",409);
      const inserted=await client.query(`INSERT INTO protected_final_release.prepared_checks
        (approval_id,operation_ref,binding,prepared_at) VALUES($1,$2,$3,$4) ON CONFLICT(approval_id) DO NOTHING`,
        [approvalId,operationRef,binding,currentAt]);
      const {saved}=await this.prepared(client,subject,approvalId,decisionRef,publisher,operationRef);
      return {status:"FINAL_CHECK_PREPARED_FOR_REVALIDATION",operation_ref:operationRef,approval_id:approvalId,
        decision_ref:decisionRef,scope_sha256:binding.scope_sha256,prepared_at:saved.prepared_at.toISOString(),
        replayed:!inserted.rowCount,check_published:false,release_authorized:false};
    });
  }

  /**
   * 实时资格核验通过后使用。拿到批准行锁、核对当前签名和到期时间后追加唯一派发身份。
   * 只有首次插入的调用者拥有发送资格。回执丢失时只能按原操作对账，含发送前进程退出的情况。
   */
  async beginPreparedCheck(scope:FinalCandidateScope,approvalId:string,decisionRef:string,
    publisher:FinalPublisherIdentity,operationRef:string){
    const subject=checkedScope(scope);
    requireThat(uuid.test(approvalId)&&ref.test(decisionRef)&&operation.test(operationRef),"FINAL_RELEASE_DISPATCH_INPUT_INVALID",400);
    requireThat(this.final,"FINAL_RELEASE_FINAL_READER_REQUIRED");
    const proof=await this.final.verifyPublicationOriginals(subject,decisionRef);
    requireThat(proof.status==="FINAL_ORIGINALS_VERIFIED"&&proof.decision_ref===decisionRef,"FINAL_RELEASE_CURRENT_ORIGINALS_REQUIRED",409);
    return this.db.transaction(async client=>{
      const {row,currentAt}=await this.lock(client,approvalId,subject);
      this.checkActive(subject,row,decisionRef,currentAt);
      const {saved,expected}=await this.prepared(client,subject,approvalId,decisionRef,publisher,operationRef);
      requireThat(row.reserved_at&&row.reserved_at<=saved.prepared_at&&saved.prepared_at<=currentAt,
        "FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT",409);
      const {rows}=await client.query<DispatchStart>(`INSERT INTO protected_final_release.check_dispatches
        (operation_ref,dispatch_id,scope_sha256,started_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *`,
        [operationRef,randomUUID(),expected.scope_sha256,currentAt]);
      if(rows[0])return {status:"FINAL_CHECK_DISPATCH_STARTED" as const,dispatch_id:rows[0].dispatch_id,
        operation_ref:operationRef,candidate_sha:expected.candidate_sha,publisher:expected.publisher,
        source_app_id:subject.github_target!.app_id};
      const prior=await this.readDispatch(client,operationRef);
      // 换一个批准 ID 不能重新发送同一范围。只有原批准及操作身份可以继续对账。
      requireThat(prior&&prior.scope_sha256===expected.scope_sha256,"FINAL_RELEASE_SCOPE_DISPATCH_ALREADY_EXISTS",409);
      return {status:"FINAL_CHECK_DISPATCH_ALREADY_STARTED" as const,dispatch_id:prior.dispatch_id,operation_ref:operationRef};
    });
  }

  /**
   * 发布适配器提交已核验的回执。撤回或过期仍允许结算原在途操作；UNKNOWN 不恢复发送资格。
   * 两种观察均为追加，确认前的未知历史保留。同一回执可重放，不同远端 ID 会发生冲突。
   */
  async recordPreparedCheckObservation(scope:FinalCandidateScope,approvalId:string,decisionRef:string,
    publisher:FinalPublisherIdentity,operationRef:string,dispatchId:string,observation:DispatchObservation){
    const subject=checkedScope(scope),input=structuredClone(observation);
    requireThat(uuid.test(approvalId)&&ref.test(decisionRef)&&operation.test(operationRef)&&uuid.test(dispatchId)&&
      exact(input,["kind","remote_check_id"])&&(input.kind==="OUTCOME_UNCONFIRMED"&&input.remote_check_id===null||
        input.kind==="REMOTE_CHECK_VERIFIED"&&typeof input.remote_check_id==="string"&&/^[1-9][0-9]{0,19}$/.test(input.remote_check_id)),
      "FINAL_RELEASE_DISPATCH_OBSERVATION_INVALID",400);
    return this.db.transaction(async client=>{
      const {currentAt}=await this.lock(client,approvalId,subject);
      const {saved,expected}=await this.prepared(client,subject,approvalId,decisionRef,publisher,operationRef);
      const prior=await this.readDispatch(client,operationRef);
      requireThat(prior?.dispatch_id===dispatchId&&prior.scope_sha256===expected.scope_sha256&&
        saved.prepared_at<=prior.started_at&&prior.started_at<=currentAt,"FINAL_RELEASE_DISPATCH_MISMATCH",409);
      if(prior.confirmed_at)requireThat(input.kind==="OUTCOME_UNCONFIRMED"||input.remote_check_id===prior.remote_check_id,
        "FINAL_RELEASE_REMOTE_CHECK_ID_CONFLICT",409);
      if(!prior.confirmed_at&&!((input.kind==="OUTCOME_UNCONFIRMED")&&prior.uncertain_at)){
        await client.query(`INSERT INTO protected_final_release.check_dispatch_observations(dispatch_id,kind,remote_check_id,observed_at)
          VALUES($1,$2,$3,$4)`,[dispatchId,input.kind,input.remote_check_id,currentAt]);
      }
      const remoteId=prior.remote_check_id??input.remote_check_id;
      return {status:remoteId?"FINAL_CHECK_REMOTE_RECEIPT_RECORDED" as const:"FINAL_CHECK_OUTCOME_UNKNOWN" as const,
        operation_ref:operationRef,dispatch_id:dispatchId,remote_check_id:remoteId,release_authorized:false};
    });
  }

  /**
   * 已登记对象、原授权和已结算回执取同一次数据库读截面。撤回保留准确的原操作 ID。
   * 可辨别尚未派发、已记录派发但结果未确认，以及收到并登记过远端回执。
   */
  async inspectPreparedCheck(scope:FinalCandidateScope,approvalId:string,decisionRef:string){
    const subject=checkedScope(scope);
    requireThat(typeof approvalId==="string"&&uuid.test(approvalId)&&typeof decisionRef==="string"&&ref.test(decisionRef),
      "FINAL_RELEASE_RESERVATION_INPUT_INVALID",400);
    return this.db.transaction(async client=>{
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      type Row=LedgerRow&{operation_ref:string;prepared_binding:ReturnType<typeof checkPreparation>;prepared_at:Date;checked_at:Date};
      const row=(await client.query<Row>(`SELECT a.approval,a.approval_sha256,a.scope,a.reserved_at,a.revocation,a.revoked_at,
        p.operation_ref,p.binding AS prepared_binding,p.prepared_at,clock_timestamp() AS checked_at
        FROM protected_final_release.approvals a JOIN protected_final_release.prepared_checks p USING(approval_id)
        WHERE approval_id=$1`,[approvalId])).rows[0];
      requireThat(row,"FINAL_RELEASE_PUBLICATION_PREPARATION_NOT_FOUND",404);
      this.checkRow(row,approvalId,subject);
      const auth=this.verifyOwner(subject,row.approval,"APPROVE");
      const binding=checkPreparation(subject,approvalId,decisionRef,row.prepared_binding?.publisher);
      const prepared=row.prepared_at.getTime(),checked=row.checked_at.getTime();
      requireThat(auth.action==="APPROVE"&&auth.decision_ref===decisionRef&&row.reserved_at&&
        instant(auth.issued_at)<=row.reserved_at.getTime()&&row.reserved_at.getTime()<=prepared&&
        prepared<instant(auth.expires_at)&&prepared<=checked&&
        digest(row.prepared_binding)===digest(binding)&&row.operation_ref==="final-check:"+digest(binding),
        "FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT",409);
      if(row.revoked_at) {
        requireThat(row.revocation,"FINAL_RELEASE_REVOCATION_MISMATCH",409);
        const revoked=this.verifyOwner(subject,row.revocation,"REVOKE"),at=row.revoked_at.getTime();
        requireThat(revoked.approval_id===approvalId&&revoked.decision_ref===decisionRef&&revoked.reviewer_ref===auth.reviewer_ref&&
          instant(auth.issued_at)<=instant(revoked.issued_at)&&instant(revoked.issued_at)<=at&&prepared<=at&&at<=checked,
          "FINAL_RELEASE_REVOCATION_MISMATCH",409);
      }
      const dispatch=await this.readDispatch(client,row.operation_ref);
      if(dispatch){
        const started=dispatch.started_at.getTime(),uncertain=dispatch.uncertain_at?.getTime(),confirmed=dispatch.confirmed_at?.getTime();
        requireThat(dispatch.scope_sha256===binding.scope_sha256&&prepared<=started&&started<instant(auth.expires_at)&&started<=checked&&
          (!row.revoked_at||started<=row.revoked_at.getTime())&&(uncertain===undefined||started<=uncertain&&uncertain<=checked)&&
          (confirmed===undefined||started<=confirmed&&confirmed<=checked&&(uncertain===undefined||uncertain<=confirmed)),
          "FINAL_RELEASE_DISPATCH_HISTORY_MISMATCH",409);
      }
      return {status:row.revoked_at?"FINAL_CHECK_PREPARATION_WITHDRAWN" as const:
        checked>=instant(auth.expires_at)?"FINAL_CHECK_PREPARATION_EXPIRED" as const:"FINAL_CHECK_PREPARED_FOR_REVALIDATION" as const,
        operation_ref:row.operation_ref,approval_id:approvalId,decision_ref:decisionRef,scope_sha256:binding.scope_sha256,
        publisher:binding.publisher,
        prepared_at:row.prepared_at.toISOString(),revoked_at:row.revoked_at?.toISOString()??null,
        checked_at:row.checked_at.toISOString(),
        dispatch:dispatch?{status:dispatch.confirmed_at?"REMOTE_RECEIPT_RECORDED":dispatch.uncertain_at?"UNKNOWN":"STARTED",
          dispatch_id:dispatch.dispatch_id,started_at:dispatch.started_at.toISOString(),remote_check_id:dispatch.remote_check_id,
          uncertain_at:dispatch.uncertain_at?.toISOString()??null,confirmed_at:dispatch.confirmed_at?.toISOString()??null}:null,
        check_published:dispatch?.confirmed_at!=null,release_authorized:false};
    });
  }

  /** 即使已经预约仍可撤回。撤回留下同一授权和原预约的持久记录。 */
  async revoke(scope:FinalCandidateScope,input:SignedFinalReleaseAuthorization){
    const subject=checkedScope(scope),envelope=structuredClone(input),auth=this.verifyOwner(subject,envelope,"REVOKE");
    return this.db.transaction(async client=>{
      const {row,currentAt}=await this.lock(client,auth.approval_id,subject);
      const original=row.approval.authorization;
      requireThat(original.decision_ref===auth.decision_ref&&original.reviewer_ref===auth.reviewer_ref&&
        instant(original.issued_at)<=instant(auth.issued_at)&&instant(auth.issued_at)<=currentAt.getTime(),
        "FINAL_RELEASE_REVOCATION_MISMATCH",409);
      requireThat(!row.revocation||digest(row.revocation)===digest(envelope),"FINAL_RELEASE_REVOCATION_CONFLICT",409);
      const at=row.revoked_at??currentAt;
      if(!row.revocation)await client.query("UPDATE protected_final_release.approvals SET revocation=$2,revoked_at=$3 WHERE approval_id=$1",
        [auth.approval_id,envelope,at]);
      return {status:"FINAL_RELEASE_APPROVAL_REVOKED",approval_id:auth.approval_id,scope_sha256:auth.scope_sha256,
        revoked_at:at.toISOString(),previously_reserved:row.reserved_at!==null,release_authorized:false};
    });
  }
}
