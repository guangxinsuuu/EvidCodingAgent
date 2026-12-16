import pg from "pg";
import {readForecastOrigins} from "./forecast-origin-audit.js";
import {randomBytes,randomUUID} from "node:crypto";
import {link,lstat,mkdir,open,realpath,unlink} from "node:fs/promises";
import path from "node:path";
import {digest,requireUnresolvedSaasModelCall,type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

const requireThat=(ok:unknown,code:string):void=>{if(!ok)throw new Error(code);};
const uuid=(value:string)=>/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

/**
 * 一个结果审查 Run 只允许一个启动器。使用独占 PG session advisory lock，
 * 连接断开即失效，不用 PID/文件时间推测旧进程死亡，也不会自动重新连接夺锁。
 * Runtime 的行锁、预算与 command_id 去重仍负责原操作恢复；此锁不是 exactly-once。
 */
export class PhaseResultLease {
  private readonly client:pg.Client;
  private readonly controller=new AbortController();
  readonly signal:AbortSignal=this.controller.signal;
  private released=false;
  private constructor(databaseUrl:string,readonly runId:string) {
    this.client=new pg.Client({connectionString:databaseUrl,connectionTimeoutMillis:3000,
      query_timeout:3000,statement_timeout:2500,application_name:"egap_phase_result_worker"});
    this.client.on("error",()=>this.controller.abort());
    this.client.on("end",()=>this.controller.abort());
  }
  static async acquire(databaseUrl:string,runId:string):Promise<PhaseResultLease> {
    assertLocalDatabase(databaseUrl);requireThat(uuid(runId),"PHASE_WORKER_RUN_ID_INVALID");
    const lease=new PhaseResultLease(databaseUrl,runId);
    try {
      await lease.client.connect();
      const result=await lease.client.query<{held:boolean}>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 935678)) AS held",[runId]);
      requireThat(result.rows[0]?.held===true,"PHASE_WORKER_ALREADY_RUNNING");
      return lease;
    } catch(error){await lease.close();throw error;}
  }
  /** 原连接现场探活；绝不再次调用 pg_try_advisory_lock 增加递归锁计数。 */
  async assertHeld():Promise<void> {
    requireThat(!this.released&&!this.signal.aborted,"PHASE_WORKER_LEASE_LOST");
    try{await this.client.query("SELECT 1");}
    catch{this.controller.abort();throw new Error("PHASE_WORKER_LEASE_LOST");}
    requireThat(!this.released&&!this.signal.aborted,"PHASE_WORKER_LEASE_LOST");
  }
  /** 用同一已加锁连接读取父 Run；不接受磁盘伪造的 Bundle/确认或 Agent 自报状态。 */
  async parent(runId:string):Promise<{bundle:unknown;bundle_digest:string;state:Json}> {
    await this.assertHeld();
    const row=(await this.client.query<{bundle:unknown;bundle_digest:string;state:Json}>(
      "SELECT bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=$1",[runId])).rows[0];
    requireThat(row,"PHASE_WORKER_PARENT_NOT_FOUND");return row!;
  }
  /** 只读取前驱已结束的同一账本截面。后续复验另由原生只读端口核验许可和 QA。 */
  async settledParent(runId:string):Promise<{bundle:unknown;bundle_digest:string;state:Json}> {
    await this.assertHeld();
    const row=(await this.client.query<{bundle:unknown;bundle_digest:string;state:Json}>(`
      SELECT r.bundle,r.bundle_digest,r.state FROM verify_runtime.runs r
      WHERE r.id=$1 AND r.state->>'status'='STOPPED'
        AND NOT EXISTS (SELECT 1 FROM verify_runtime.calls c WHERE c.run_id=r.id AND c.status IN ('RESERVED','QUEUED','DISPATCHED','UNKNOWN'))
        AND NOT EXISTS (SELECT 1 FROM verify_runtime.operations o WHERE o.run_id=r.id AND o.status IN ('RESERVED','QUEUED','DISPATCHED','UNKNOWN'))
    `,[runId])).rows[0];
    requireThat(row,"REPAIR_RECHECK_WORKER_FOLLOWUP_PREDECESSOR_UNSETTLED");
    return row!;
  }
  async exists():Promise<boolean> {
    await this.assertHeld();
    return (await this.client.query("SELECT 1 FROM verify_runtime.runs WHERE id=$1",[this.runId])).rowCount===1;
  }
  /** 先核对原调用再生成新 Run 凭据。Runtime 持久化前在登记事务中再次核对。 */
  async verifyRecoveryCall(previousRunId:string,callId:string):Promise<void> {
    await this.assertHeld();
    await requireUnresolvedSaasModelCall(this.client,previousRunId,callId);
  }
  /** 原审查与已记账的消耗在同一个只读截面中取得。无需启动凭据，也不结算迟到操作。 */
  async auditSnapshot(parentRunId:string,verifyForecastOrigins=false) {
    await this.assertHeld();
    await this.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const row=await this.parent(this.runId);
      const calls=(await this.client.query<{run_id:string;status:string;usage:Json|null;action_kind:string|null;
        proposal_id:string|null;applied:boolean;error_code:string|null;transport_phase:string|null;transport_failure:string|null}>(
        "SELECT run_id::text,status,usage,applied,error_code,proposal->>'action_kind' AS action_kind,proposal->>'proposal_id' AS proposal_id, "+
        "transport_observation->>'phase' AS transport_phase,transport_observation->>'failure_code' AS transport_failure "+
        "FROM verify_runtime.calls WHERE run_id=ANY($1::uuid[]) ORDER BY created_at,id",
        [[this.runId,parentRunId]])).rows;
      const operations=(await this.client.query<{id:string;origin:string|null;status:string;action_kind:string;finding_ref:string|null;basis_ref:string|null;
        proposal_id:string;error_code:string|null;job_gap_assessment:Json|null;job_followup_assessment:Json|null;lookup_assessment:Json|null;
        forecast_payload:Json|null;followup:Json|null;http_choice:Json|null;http_followup:Json|null}>(`
        SELECT id::text,proposal->>'origin' AS origin,status,proposal_id::text,result->>'error_code' AS error_code,
               proposal->>'action_kind' AS action_kind,proposal->'payload'->'replay_job_gap_assessment' AS job_gap_assessment,
               proposal->'payload'->'job_followup_assessment' AS job_followup_assessment,proposal->'payload'->'lookup_assessment' AS lookup_assessment,
               CASE WHEN proposal->>'action_kind'='PROPOSE_FOLLOWUP' THEN proposal->'payload' END AS forecast_payload,result->'followup' AS followup,
               proposal->'payload'->'http_replay_choice' AS http_choice,result->'http_followup' AS http_followup,
               result->'finding'->>'ref' AS finding_ref,
               result->'finding'->'basis'->>'ref' AS basis_ref
          FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at,id`,[this.runId])).rows;
      const ownCalls=calls.filter(call=>call.run_id===this.runId);
      // 连接原提案与已消费的操作。只返回有限状态和固定码，原始回复继续留在私有账本。
      const byProposal=new Map(operations.map(op=>[op.proposal_id,op]));
      const stableCode=(value:string|null|undefined)=>value&&/^[A-Z0-9_]{1,100}$/.test(value)?value:null;
      const modelDecisions=ownCalls.map(call=>{
        const op=call.proposal_id?byProposal.get(call.proposal_id):undefined;
        return {call_status:call.status,action_kind:stableCode(call.action_kind),applied:call.applied,
          operation_status:op?.status??null,error_code:stableCode(op?.error_code??call.error_code),
          ...(call.transport_failure?{transport_phase:stableCode(call.transport_phase),
            transport_failure:stableCode(call.transport_failure)}:{})};
      });
      const forecastOrigins=verifyForecastOrigins?await readForecastOrigins(this.client,this.runId,row.state):null;
      return {row,calls:ownCalls,planningCalls:calls.filter(call=>call.run_id===parentRunId),operations,modelDecisions,forecastOrigins};
    } finally {await this.client.query("ROLLBACK");}
  }
  async close():Promise<void> {
    if(this.released)return;
    this.released=true;this.controller.abort();
    // 释放整个专用 session。崩溃时 PostgreSQL 也用连接生命周期释放同一把锁。
    await this.client.end().catch(()=>{});
  }
}

/** 规范化、权限独占的目录；预先存在的软链接/共享目录不能承接凭据。 */
export async function phasePrivateDirectory(directory:string):Promise<void> {
  requireThat(path.isAbsolute(directory),"PHASE_WORKER_PRIVATE_DIRECTORY_REQUIRED");
  await mkdir(directory,{recursive:true,mode:0o700});
  const info=await lstat(directory);
  requireThat(info.isDirectory()&&!info.isSymbolicLink()&&!(info.mode&0o077)&&await realpath(directory)===directory&&
    (process.getuid===undefined||info.uid===process.getuid()),"PHASE_WORKER_PRIVATE_DIRECTORY_REQUIRED");
}

/**
 * 先把本次私有临时文件完整写入/fsync，再原子 link 到目标且禁止覆盖。
 * 进程崩溃最多留下不被读取的临时文件；并发者只会读到一份完整凭据。
 * 与直接 writeFile(flag=wx) 不同，不会把半写 JSON 暴露给恢复进程。
 */
export async function publishPrivateOnce(filename:string,bytes:Buffer):Promise<void> {
  const directory=path.dirname(filename),temporary=path.join(directory,`.${path.basename(filename)}.${randomUUID()}.tmp`);
  await phasePrivateDirectory(directory);
  const file=await open(temporary,"wx",0o600);
  try {await file.writeFile(bytes);await file.sync();}finally{await file.close();}
  try {
    try {await link(temporary,filename);}
    catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
    const dir=await open(directory,"r");try{await dir.sync();}finally{await dir.close();}
  } finally {await unlink(temporary).catch(()=>{});}
}

export interface PhaseLaunchIdentity {schema_version:1;run_id:string;spec_digest:string;token:string}
/** 固定 Run 下的启动规格、预算、凭据不可覆盖；恢复只能复用原来的 token。 */
export async function phaseLaunchCredential(directory:string,runId:string,spec:Json,create:boolean) {
  requireThat(uuid(runId),"PHASE_WORKER_RUN_ID_INVALID");
  const filename=path.join(directory,"launch.private.json"),tokenFile=path.join(directory,"runtime-token.private");
  const expected=digest(spec);
  if(create)await publishPrivateOnce(filename,Buffer.from(JSON.stringify({schema_version:1,run_id:runId,
    spec_digest:expected,token:randomBytes(32).toString("hex")})));
  const value=JSON.parse((await readPhasePrivateFile(filename,8192)).toString("utf8")) as PhaseLaunchIdentity;
  requireThat(value&&Object.keys(value).length===4&&value.schema_version===1&&value.run_id===runId&&
    value.spec_digest===expected&&/^[a-f0-9]{64}$/.test(value.token),"PHASE_WORKER_LAUNCH_CONFLICT");
  // 崩溃可能发生在 launch 已写入、token 文件未产生之间：从原凭据重建，不生成新身份。
  if(create)await publishPrivateOnce(tokenFile,Buffer.from(value.token));
  requireThat((await readPhasePrivateFile(tokenFile,1024)).toString("utf8")===value.token,"PHASE_WORKER_TOKEN_CONFLICT");
  return {identity:value,tokenFile};
}
