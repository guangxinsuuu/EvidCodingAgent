import {createHash,createPublicKey} from "node:crypto";
import type {PoolClient} from "pg";
import {Store} from "./store.js";
import {evaluateProtectedFinal,finalOriginalByteLimit,validateFinalCandidateScope,validateFinalRegistryReview,
  type FinalReadSnapshot,type FinalEvidenceKey,type FinalCandidateScope} from "./protected-final.js";
import {digest,requireThat} from "./types.js";
export {isFinalMergeQueueRef,isFinalTargetBranch,validateFinalCandidateScope,finalAssertionSigningBytes,finalOriginalByteLimit,type FinalCandidateScope,
  type FinalGitHubTarget,type FinalAssertionReceipt,type ProtectedAcceptanceProfile} from "./protected-final.js";

interface FinalSubjectKey {tenant_id:string;project_id:string;run_id:string}
export interface FinalAuthoritySnapshot {
  review:FinalReadSnapshot;
  issuer_keys:readonly (Omit<FinalEvidenceKey,"public_key">&{public_key_pem:string})[];
}
interface RegistryRow {revision:string;snapshot:FinalAuthoritySnapshot}
interface DecisionRow extends RegistryRow {
  snapshot_sha256:string;registry_revision:string;checked_at:Date;recorded_at:Date;gate_version:string;originals_present:boolean;
  decision:{scope_sha256:string;status:string;final_eligible:boolean;release_authorized:boolean};
}
export interface FinalDatabaseRoles {registry_writer:string;qa_original_writer:string;evaluator:string}
const ref=/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
const finalRef=/^final:[a-f0-9]{64}$/;
const roleName=/^[a-z_][a-z0-9_]{0,62}$/;
const version="protected-final.v2";
const readableVersions=new Set(["protected-final.v1",version]);

function finalSubjectParameters(key:FinalSubjectKey):string[] {
  const params=[key.tenant_id,key.project_id,key.run_id];
  requireThat(params.every(value=>typeof value==="string"&&ref.test(value)),"FINAL_SUBJECT_KEY_INVALID");
  return params;
}

function referenceForDecision(key:string[],revision:string,snapshotHash:string,decision:unknown,gateVersion=version) {
  return "final:"+digest({key,revision,snapshotHash,version:gateVersion,decision});
}

function registryKeys(issuerKeys:FinalAuthoritySnapshot["issuer_keys"]):FinalEvidenceKey[]{
  requireThat(Array.isArray(issuerKeys)&&issuerKeys.length<=32,"FINAL_REGISTRY_KEYRING_INVALID");
  return issuerKeys.map(row=>{
    requireThat(row&&typeof row.public_key_pem==="string"&&row.public_key_pem.length<=512&&
      row.public_key_pem.startsWith("-----BEGIN PUBLIC KEY-----"),"FINAL_REGISTRY_KEYRING_INVALID");
    const {public_key_pem,...metadata}=row;
    const publicKey=createPublicKey(public_key_pem);
    requireThat(publicKey.asymmetricKeyType==="ed25519","FINAL_REGISTRY_KEYRING_INVALID");
    return {...metadata,public_key:publicKey};
  });
}

/**
 * 独立业务 Registry 和 QA 使用各自的 PostgreSQL 登录身份写入受保护资料。
 * Registry 可以推进快照代次，QA 只能添加原件。此适配器没有签发签名和写 Final 决定的入口。
 */
export class ProtectedFinalAuthorityWriter {
  private readonly db:Store;
  constructor(url:string){this.db=new Store(url);}
  async close(){await this.db.close();}

  /**
   * Registry 导入已发布的快照。expectedRevision=0 表示首次登记。
   * 同一输入因回执不明重送时返回原代次；并发更新需要使用新的权威快照重新发起。
   */
  async registerSnapshot(input:FinalAuthoritySnapshot,expectedRevision:string){
    requireThat(typeof expectedRevision==="string"&&/^(0|[1-9][0-9]{0,18})$/.test(expectedRevision)&&
      BigInt(expectedRevision)<9223372036854775807n,"FINAL_REGISTRY_REVISION_INVALID",400);
    requireThat(input&&typeof input==="object"&&Object.keys(input).length===2,"FINAL_REGISTRY_SNAPSHOT_INVALID",400);
    const snapshot=structuredClone(input);
    validateFinalRegistryReview(snapshot.review);
    const scope=snapshot.review.subject,params=finalSubjectParameters(scope),keys=registryKeys(snapshot.issuer_keys);
    // Registry 只保存公钥与作用域。禁止在 PEM 后附带私钥或在条目中夹带额外字段。
    const keyFields=["key_id","issuer_ref","tenant_id","project_id","profile_sha256","active","public_key_pem"];
    requireThat(snapshot.issuer_keys.every(row=>Object.keys(row).length===keyFields.length&&
      keyFields.every(field=>Object.hasOwn(row,field))&&
      /^-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----(?:\r?\n)?$/.test(row.public_key_pem)),
      "FINAL_REGISTRY_PUBLIC_KEY_REQUIRED",400);
    requireThat(keys.every(key=>typeof key.active==="boolean"&&typeof key.key_id==="string"&&ref.test(key.key_id)&&
      key.issuer_ref===snapshot.review.profile.publisher_ref&&key.tenant_id===scope.tenant_id&&key.project_id===scope.project_id&&
      key.profile_sha256===scope.acceptance_profile_sha256)&&new Set(keys.map(key=>key.key_id)).size===keys.length,
      "FINAL_REGISTRY_KEY_SCOPE_INVALID",400);
    const revision=(BigInt(expectedRevision)+1n).toString(),snapshotHash=digest(snapshot);
    return this.db.transaction(async client=>{
      await client.query("SET LOCAL statement_timeout = '5s'");
      const change=expectedRevision==="0"?await client.query(`INSERT INTO protected_final.registry
        (tenant_id,project_id,run_id,revision,snapshot) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [...params,revision,snapshot]):await client.query(`UPDATE protected_final.registry SET revision=$4,snapshot=$5
          WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3 AND revision=$6`,[...params,revision,snapshot,expectedRevision]);
      if(change.rowCount)return {status:"FINAL_REGISTRY_REGISTERED",revision,snapshot_sha256:snapshotHash};
      const current=(await client.query<RegistryRow>(`SELECT revision::text,snapshot FROM protected_final.registry
        WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3`,params)).rows[0];
      requireThat(current?.revision===revision&&digest(current.snapshot)===snapshotHash,"FINAL_REGISTRY_REVISION_CONFLICT",409);
      return {status:"FINAL_REGISTRY_ALREADY_REGISTERED",revision,snapshot_sha256:snapshotHash};
    });
  }

  /** QA 原件的期望摘要来自签发端。写入副本的摘要必须一致，重送只命中既有不可变记录。 */
  async addOriginal(scope:FinalCandidateScope,evidenceRef:string,expectedSha:string,bytes:Uint8Array){
    validateFinalCandidateScope(scope);
    requireThat(typeof evidenceRef==="string"&&ref.test(evidenceRef)&&typeof expectedSha==="string"&&
      /^[a-f0-9]{64}$/.test(expectedSha)&&bytes instanceof Uint8Array&&bytes.byteLength>0&&bytes.byteLength<=finalOriginalByteLimit,
      "FINAL_ORIGINAL_INPUT_INVALID",400);
    const original=Buffer.from(bytes),scopeHash=digest(scope);
    requireThat(createHash("sha256").update(original).digest("hex")===expectedSha,"FINAL_ORIGINAL_DIGEST_MISMATCH",400);
    // QA 没有原件 SELECT 或 UPDATE。冲突时保留原记录，内容可用性由后续 Final 角色复验。
    const result=await this.db.pool.query(`INSERT INTO protected_final.originals(scope_sha256,evidence_ref,evidence_sha256,bytes)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[scopeHash,evidenceRef,expectedSha,original]);
    return {status:result.rowCount?"FINAL_ORIGINAL_RECORDED":"FINAL_ORIGINAL_ALREADY_INDEXED",
      scope_sha256:scopeHash,evidence_sha256:expectedSha};
  }
}

/** 部署者先创建各自的登录身份。此处只授予现有角色在 Final schema 内的权限。 */
async function grantFinalRoles(client:PoolClient,roles:FinalDatabaseRoles):Promise<void>{
  const names=[roles.registry_writer,roles.qa_original_writer,roles.evaluator];
  requireThat(names.every(name=>typeof name==="string"&&roleName.test(name))&&new Set(names).size===3,
    "FINAL_DATABASE_ROLES_INVALID");
  const [registry,qa,evaluator]=names.map(name=>`"${name}"`);
  const {rows}=await client.query<{usable:boolean}>(`SELECT count(*)=3 AND
    bool_and(rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls)
    AND NOT EXISTS(SELECT 1 FROM pg_roles member CROSS JOIN pg_roles owner
      WHERE member.rolname=ANY($1::text[]) AND owner.rolname=ANY($1::text[])
        AND member.oid<>owner.oid AND pg_has_role(member.oid,owner.oid,'MEMBER')) AS usable
    FROM pg_roles WHERE rolname=ANY($1::text[])`,[names]);
  requireThat(rows[0]?.usable,"FINAL_DATABASE_ROLES_NOT_INDEPENDENT");
  await client.query(`GRANT USAGE ON SCHEMA protected_final TO ${registry},${qa},${evaluator};
    GRANT SELECT, INSERT (tenant_id,project_id,run_id,revision,snapshot), UPDATE (revision,snapshot)
      ON protected_final.registry TO ${registry};
    GRANT INSERT ON protected_final.originals TO ${qa};
    GRANT SELECT ON protected_final.registry, protected_final.originals, protected_final.decisions TO ${evaluator};
    GRANT UPDATE (lock_guard) ON protected_final.registry TO ${evaluator};
    GRANT INSERT (decision_ref,tenant_id,project_id,run_id,registry_revision,snapshot_sha256,gate_version,decision)
      ON protected_final.decisions TO ${evaluator};`);
}

/**
 * 独立 Registry 发布当前审查快照，QA 保存原件并签名。Final 角色读取快照和原件，
 * 只向决定表追加记录。PostgreSQL 行锁还要求 UPDATE(lock_guard)，这一列只能为零。
 * 迁移和 Registry 写入均使用另外的数据库角色。
 * 入口仅提供读入已有审查身份、核对证据和登记决定。没有 Agent token 或外部发布权限。
 */
export class ProtectedFinalStore {
  private readonly db:Store;
  constructor(url:string){this.db=new Store(url);}
  async close(){await this.db.close();}

  /** 部署阶段执行。并发迁移在专用事务锁下安装独立 schema，不触碰已有 Runtime Run。 */
  async migrate(roles?:FinalDatabaseRoles):Promise<void>{
    await this.db.transaction(async client=>{
      await client.query("SELECT pg_advisory_xact_lock(671894233)");
      await client.query(`CREATE SCHEMA IF NOT EXISTS protected_final;
        CREATE TABLE IF NOT EXISTS protected_final.registry (
          tenant_id text NOT NULL, project_id text NOT NULL, run_id text NOT NULL,
          revision bigint NOT NULL CHECK(revision>0), snapshot jsonb NOT NULL,
          lock_guard smallint NOT NULL DEFAULT 0 CHECK(lock_guard=0),
          PRIMARY KEY(tenant_id,project_id,run_id));
        CREATE TABLE IF NOT EXISTS protected_final.originals (
          scope_sha256 text NOT NULL CHECK(scope_sha256~'^[a-f0-9]{64}$'), evidence_ref text NOT NULL,
          evidence_sha256 text NOT NULL CHECK(evidence_sha256~'^[a-f0-9]{64}$'), bytes bytea NOT NULL,
          CHECK(octet_length(bytes) BETWEEN 1 AND ${finalOriginalByteLimit}),
          PRIMARY KEY(scope_sha256,evidence_ref,evidence_sha256));
        CREATE TABLE IF NOT EXISTS protected_final.decisions (
          decision_ref text PRIMARY KEY, tenant_id text NOT NULL, project_id text NOT NULL, run_id text NOT NULL,
          registry_revision bigint NOT NULL, snapshot_sha256 text NOT NULL, gate_version text NOT NULL,
          decision jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          FOREIGN KEY(tenant_id,project_id,run_id) REFERENCES protected_final.registry(tenant_id,project_id,run_id));
        CREATE OR REPLACE FUNCTION protected_final.ensure_forward_registry_revision()
          RETURNS trigger LANGUAGE plpgsql AS $guard$
        BEGIN
          IF NEW.revision < OLD.revision OR
            (NEW.snapshot IS DISTINCT FROM OLD.snapshot AND NEW.revision = OLD.revision) THEN
            RAISE EXCEPTION 'FINAL_REGISTRY_REVISION_MUST_ADVANCE' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END;
        $guard$;
        DO $install$
        BEGIN
          IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='protected_final.registry'::regclass
            AND tgname='ensure_forward_registry_revision') THEN
            CREATE TRIGGER ensure_forward_registry_revision BEFORE UPDATE ON protected_final.registry
              FOR EACH ROW EXECUTE FUNCTION protected_final.ensure_forward_registry_revision();
          END IF;
        END;
        $install$;`);
      if(roles)await grantFinalRoles(client,roles);
    });
  }

  /**
   * 发布预检或 Workbench 读取既有决定时，以同一数据库快照核对 Registry 代次和作用域。
   * 返回该时点的收据新鲜度。真正发出远端动作前还要核对原件和远端版本及发布授权。
   */
  async receiptFreshness(scope:FinalCandidateScope,decisionRef:string){
    validateFinalCandidateScope(scope);
    const params=finalSubjectParameters(scope);
    requireThat(typeof decisionRef==="string"&&finalRef.test(decisionRef),"FINAL_DECISION_REF_INVALID");
    const scopeSha=digest(scope);
    return this.db.transaction(async client=>{
      await client.query("SET TRANSACTION READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const {receipt}=await this.readReceipt(client,params,scopeSha,decisionRef);
      return receipt;
    });
  }

  /**
   * GitHub 资格预检 → 已登记决定 → 在同一只读快照中重验原件、签名及适用范围。
   * 校验期间发生的规则撤销或原件下线由事务结束后的新读捕获。只返回复核状态和问题码。
   */
  async verifyPublicationOriginals(scope:FinalCandidateScope,decisionRef:string){
    validateFinalCandidateScope(scope);
    const expected=structuredClone(scope),params=finalSubjectParameters(expected),scopeSha=digest(expected);
    requireThat(typeof decisionRef==="string"&&finalRef.test(decisionRef),"FINAL_DECISION_REF_INVALID");
    const sampled=await this.db.transaction(async client=>{
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const {row,receipt}=await this.readReceipt(client,params,scopeSha,decisionRef);
      const verdict=receipt.status==="REGISTRY_RECEIPT_CURRENT"&&receipt.recorded_status==="ELIGIBLE"?
        await this.evaluateSnapshot(client,params,row,row.checked_at):null;
      const verified=!!verdict?.final_eligible&&
        referenceForDecision(params,row.revision,row.snapshot_sha256,verdict)===decisionRef;
      return {receipt,verified,issue_codes:verdict?.issues.map(issue=>issue.code)??[]};
    });
    // REPEATABLE READ 保证跨原件读的一致性。新事务确认原快照的决定仍可用。
    const receipt=sampled.verified?await this.receiptFreshness(expected,decisionRef):sampled.receipt;
    const status=receipt.status!=="REGISTRY_RECEIPT_CURRENT"?"FINAL_ORIGINALS_RECEIPT_NOT_CURRENT":
      receipt.recorded_status!=="ELIGIBLE"?"FINAL_ORIGINALS_RECEIPT_NOT_ELIGIBLE":
        sampled.verified?"FINAL_ORIGINALS_VERIFIED":"FINAL_ORIGINALS_REJECTED";
    return {status,receipt_status:receipt.status,decision_ref:decisionRef,checked_at:receipt.checked_at,
      issue_codes:sampled.issue_codes};
  }

  private async readReceipt(client:PoolClient,params:string[],scopeSha:string,decisionRef:string){
    const {rows}=await client.query<DecisionRow>(`SELECT r.revision::text,r.snapshot,d.snapshot_sha256,
        d.registry_revision::text,d.gate_version,d.decision,d.recorded_at,statement_timestamp() AS checked_at,
        CASE WHEN d.decision->>'status'='ELIGIBLE' AND d.gate_version=$6 THEN
          CASE WHEN jsonb_typeof(r.snapshot->'review'->'receipts')='array' THEN
            jsonb_array_length(r.snapshot->'review'->'receipts')>0 AND NOT EXISTS(
              SELECT 1 FROM jsonb_array_elements(r.snapshot->'review'->'receipts') AS signed(envelope)
              WHERE NOT EXISTS(
                SELECT 1 FROM protected_final.originals o WHERE o.scope_sha256=$5
                  AND o.evidence_ref=signed.envelope->'receipt'->>'evidence_ref'
                  AND o.evidence_sha256=signed.envelope->'receipt'->>'evidence_sha256'))
            ELSE false END
          ELSE true END AS originals_present
      FROM protected_final.decisions d JOIN protected_final.registry r USING(tenant_id,project_id,run_id)
      WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.run_id=$3 AND d.decision_ref=$4`,[...params,decisionRef,scopeSha,version]);
    const row=rows[0];
    requireThat(row,"FINAL_DECISION_NOT_FOUND",404);
    const {decision}=row;
    requireThat(readableVersions.has(row.gate_version)&&["ELIGIBLE","BLOCKED","INCOMPLETE"].includes(decision?.status)&&
      decision.final_eligible===(decision.status==="ELIGIBLE")&&decision.release_authorized===false&&
      decisionRef===referenceForDecision(params,row.registry_revision,row.snapshot_sha256,decision,row.gate_version),
      "FINAL_DECISION_RECORD_MISMATCH");
    const sameScope=decision.scope_sha256===scopeSha&&digest(row.snapshot.review?.subject??null)===scopeSha;
    const current=sameScope&&row.revision===row.registry_revision&&digest(row.snapshot)===row.snapshot_sha256;
    const profile=row.snapshot.review?.profile,time=row.checked_at.getTime();
    const reviewable=current&&profile?.authority==="INDEPENDENT_PROTECTED_RELEASE"&&row.snapshot.review.profile_status==="CURRENT_APPROVED"&&
      Date.parse(profile.valid_from)<=time&&time<Date.parse(profile.expires_at);
    // 旧裁决仍可审计。新版预检要求当前裁决规则以及同一快照下仍能定位的原件。
    const status=!current?"REGISTRY_RECEIPT_SUPERSEDED":
      !reviewable?"REGISTRY_PROFILE_UNAVAILABLE":row.gate_version!==version?"REGISTRY_GATE_SUPERSEDED":
      !row.originals_present?"REGISTRY_ORIGINALS_UNAVAILABLE":"REGISTRY_RECEIPT_CURRENT";
    return {row,receipt:{status,
      decision_ref:decisionRef,recorded_status:decision.status,expected_scope_sha256:scopeSha,
      recorded_scope_sha256:decision.scope_sha256,recorded_at:row.recorded_at.toISOString(),
      checked_at:row.checked_at.toISOString(),recorded_revision:row.registry_revision,current_revision:row.revision,
      release_authorized:false}};
  }

  /**
   * v2 部署 CLI 实际连接后检查 current_user。宽权限、表归属或可切换到可写角色时停在裁决前。
   * 注册表唯一可 UPDATE 的列专供 FOR SHARE 锁，约束只允许零。决策时间由数据库时钟提供。
   */
  async assertEvaluatorRole(expected:string):Promise<void>{
    requireThat(typeof expected==="string"&&roleName.test(expected),"FINAL_DATABASE_EVALUATOR_ROLE_INVALID");
    const {rows}=await this.db.pool.query<{allowed:boolean}>(`SELECT current_user::text=$1
      AND has_schema_privilege(current_user,'protected_final','USAGE')
      AND has_table_privilege(current_user,'protected_final.registry','SELECT')
      AND has_table_privilege(current_user,'protected_final.originals','SELECT')
      AND has_table_privilege(current_user,'protected_final.decisions','SELECT')
      AND has_column_privilege(current_user,'protected_final.registry','lock_guard','UPDATE')
      AND has_column_privilege(current_user,'protected_final.decisions','decision','INSERT')
      AND NOT EXISTS (
        SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER') AND (
          r.rolsuper OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
          OR has_schema_privilege(r.oid,'protected_final','CREATE')
          OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
            WHERE n.nspname='protected_final' AND c.relname IN ('registry','originals','decisions')
            AND (c.relowner=r.oid OR has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,TRIGGER')
              OR (c.relname IN ('registry','originals') AND has_any_column_privilege(r.oid,c.oid,'INSERT'))
              OR EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
                AND ((c.relname<>'registry' OR a.attname<>'lock_guard')
                  AND has_column_privilege(r.oid,c.oid,a.attname,'UPDATE')
                  OR c.relname='decisions' AND a.attname='recorded_at'
                  AND has_column_privilege(r.oid,c.oid,a.attname,'INSERT')))))
        )
      ) AS allowed`,[expected]);
    requireThat(rows[0]?.allowed,"FINAL_DATABASE_EVALUATOR_ROLE_UNSAFE",403);
  }

  /**
   * 读取当前独立发布的规则与签名索引 → 在事务外读原件 → 比较并提交决定。
   * Registry 变更后重试会使用新版本。调用者拿到的是本次裁决收据，发布前须现场复核。
   */
  async evaluate(key:FinalSubjectKey) {
    const params=finalSubjectParameters(key);
    const row=(await this.db.pool.query<RegistryRow&{read_at:Date}>(
      `SELECT revision::text,snapshot,clock_timestamp() AS read_at FROM protected_final.registry
       WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3`,params)).rows[0];
    requireThat(row,"FINAL_SUBJECT_NOT_REGISTERED",404);
    const snapshotHash=digest(row.snapshot);
    const decision=await this.evaluateSnapshot(this.db.pool,params,row,row.read_at);
    return this.db.transaction(async client=>{
      await client.query("SET LOCAL lock_timeout = '3s'");
      const current=await this.lockSnapshot(client,params);
      requireThat(current?.revision===row.revision&&digest(current.snapshot)===snapshotHash,"FINAL_SNAPSHOT_CHANGED");
      // 原件读取可能跨越到期时刻。在短事务中使用数据库时钟复核，拒绝登记已过期的通过。
      if(decision.final_eligible) {
        const databaseNow=(await client.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0]!.now;
        requireThat(databaseNow.getTime()<Date.parse(row.snapshot.review.profile.expires_at),"FINAL_PROFILE_EXPIRED");
      }
      const decisionRef=referenceForDecision(params,row.revision,snapshotHash,decision);
      await client.query(`INSERT INTO protected_final.decisions
        (decision_ref,tenant_id,project_id,run_id,registry_revision,snapshot_sha256,gate_version,decision)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(decision_ref) DO NOTHING`,
      [decisionRef,...params,row.revision,snapshotHash,version,decision]);
      const recorded=(await client.query<{recorded_at:Date;decision:unknown}>(
        "SELECT recorded_at,decision FROM protected_final.decisions WHERE decision_ref=$1",[decisionRef])).rows[0];
      requireThat(recorded&&digest(recorded.decision)===digest(decision),"FINAL_DECISION_RECORD_MISMATCH");
      return {...decision,decision_ref:decisionRef,recorded_at:recorded.recorded_at.toISOString(),registry_revision:row.revision,
        snapshot_sha256:snapshotHash,gate_version:version};
    });
  }

  /** 首次裁决和只读资格复核使用同一套密钥读取、候选作用域与断言校验。 */
  private async evaluateSnapshot(db:Pick<PoolClient,"query">,params:string[],row:RegistryRow,checkedAt:Date){
    const {review,issuer_keys:issuerKeys}=row.snapshot;
    const subject=review?.subject;
    requireThat(subject&&subject.tenant_id===params[0]&&subject.project_id===params[1]&&subject.run_id===params[2],
      "FINAL_REGISTRY_SUBJECT_MISMATCH");
    const keys=registryKeys(issuerKeys);
    return evaluateProtectedFinal(review,keys,{read:async(scope,evidenceRef,sha256)=>{
      // 同一个 ref 可以跨候选出现。原件必须同时命中完整 scope hash、对象名和摘要。
      const original=(await db.query<{bytes:Buffer}>(
        "SELECT bytes FROM protected_final.originals WHERE scope_sha256=$1 AND evidence_ref=$2 AND evidence_sha256=$3",
        [digest(scope),evidenceRef,sha256])).rows[0];
      requireThat(original,"FINAL_ORIGINAL_NOT_REGISTERED",404);
      return original.bytes;
    }},checkedAt);
  }

  private async lockSnapshot(client:PoolClient,params:string[]):Promise<RegistryRow|undefined>{
    // FOR SHARE 允许相同输入的并发评价，阻止规则、候选和签名身份在登记提交前被替换。
    return (await client.query<RegistryRow>(
      `SELECT revision::text,snapshot FROM protected_final.registry
      WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3 FOR SHARE`,params)).rows[0];
  }
}
