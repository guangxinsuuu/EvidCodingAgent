import {randomUUID} from "node:crypto";
import type {PoolClient} from "pg";
import {baselineHistoryKind,httpReplayKind,keyProbeKind,lookupComponentKind,forecastMaterialKind} from "@egap/contracts";
import {Store,type RunRow} from "./store.js";
import {digest,requireThat,sha,type EvidenceReadPort,type Json,type RunState} from "./types.js";

export const componentReadRecovery = "MCP_READ_RECEIPT_V1" as const;
const maxAttempts=2;
const queryTimeoutMs=25_000;
/** 对账使用单独的有限查询次数。UNKNOWN 与成功后移入回执的计数都必须对工作台可见。 */
export function componentRecoveryBudget(operations:{result:Json|null}[]) {
  const used=operations.reduce((n,op)=>{
    const marker=(op.result?.receipt_reconciliation??op.result?.reconciliation) as {attempts?:number}|undefined;
    return Math.max(n,Number(marker?.attempts??0));
  },0);
  return {protocol:componentReadRecovery,limit:maxAttempts,used};
}
export function recoverableReadBlock(state:RunState) {
  return state.status==="BLOCKED" && (state.stop_reason==="MCP_READ_UNCERTAIN" || state.stop_reason==="READ_RECONCILIATION_UNAVAILABLE");
}

interface RecoveryOptions {
  store:Store;configDigest:string;binding:{runId:string;inputSha256:string};
  source:"LOOKUP_COMPONENT"|"PLAN_FORECAST"|"BASELINE_HISTORY"|"KEY_PROBE"|"HTTP_REPLAY";
  lookup:NonNullable<EvidenceReadPort["lookupReceipt"]>;
  authorize:()=>Promise<boolean>;
  feedback:(row:RunRow,result:Json)=>void;
}
type PendingRead={
  id:string;proposal:{action_kind:string;candidate_epoch:number;origin?:string;payload:{material_ref:string;start_line:number;end_line:number}};
  result:Json&{receipt_reconciliation?:{attempts:number;attempt_id:string;expires_ms:number;outcome?:string}};
};

/** 持 Run 行锁筛选原操作，查询、派发和结算均沿用它的身份。只开放单原件、单 READ 的组件审查。 */
async function pending(c:PoolClient,row:RunRow,config:RecoveryOptions) {
  const {state,bundle}=row;
  if (!recoverableReadBlock(state) || state.run_id!==config.binding.runId || state.config_digest!==config.configDigest ||
      state.read_receipts.length || state.limits.reads!==1 || state.reads_used!==1 ||
      bundle.task_mode!=="EVIDENCE_REVIEW" || digest(bundle)!==config.binding.inputSha256) return;
  const forecast=config.source==="PLAN_FORECAST"||config.source==="BASELINE_HISTORY";
  if(bundle.scope!==(forecast?"LOCAL_PLAN_FORECAST_REVIEW":"LOCAL_COMPONENT_OBSERVATION"))return;
  const material=bundle.materials[0];
  const kind=config.source==="HTTP_REPLAY"?httpReplayKind:config.source==="KEY_PROBE"?keyProbeKind:config.source==="BASELINE_HISTORY"?baselineHistoryKind:forecast?forecastMaterialKind:lookupComponentKind;
  if(bundle.materials.length!==1 || material?.kind!==kind || sha(material.content)!==material.sha256) return;
  const result=await c.query<PendingRead>(`SELECT o.id,o.proposal,o.result FROM verify_runtime.operations o
    JOIN verify_runtime.outbox b ON b.id=o.id AND b.run_id=o.run_id
    WHERE o.run_id=$1 AND o.status='UNKNOWN' AND b.kind='READ' AND b.status='UNKNOWN'
    AND NOT EXISTS(SELECT 1 FROM verify_runtime.operations s WHERE s.run_id=o.run_id AND s.id<>o.id AND s.status IN ('UNKNOWN','DISPATCHED','QUEUED'))
    AND NOT EXISTS(SELECT 1 FROM verify_runtime.calls s WHERE s.run_id=o.run_id AND s.status IN ('UNKNOWN','DISPATCHED','RESERVED'))`,[state.run_id]);
  const op=result.rows[0];
  if(result.rows.length!==1 || !op || op.proposal.action_kind!=="READ" || op.proposal.candidate_epoch!==state.candidate_epoch ||
      !["MCP_READ_UNCERTAIN","READ_RECONCILIATION_UNAVAILABLE"].includes(String(op.result?.error_code))) return;
  if(config.source==="HTTP_REPLAY"&&op.proposal.origin!=="MATCHED_HTTP_ORIGINAL")return;
  const {material_ref,start_line,end_line}=op.proposal.payload;
  const lines=material.content.split("\n");
  if(material_ref!==material.material_ref || !Number.isSafeInteger(start_line)||!Number.isSafeInteger(end_line)||
      start_line<1||end_line<start_line||end_line>lines.length||end_line-start_line>=200) return;
  const content=lines.slice(start_line-1,end_line).join("\n");
  if(Buffer.byteLength(content)>16_384)return;
  return {op,material,content,input:{run_id:state.run_id,operation_id:op.id,material_ref,sha256:material.sha256,start_line,end_line}};
}

/**
 * Worker 启动时显式调用。先在 PostgreSQL 预留至多两次对账查询，再读来源端的持久回执。
 * 查询从不重新派发原 READ。进程中断消耗一次查询额度；同一时刻只有一位 Worker 能提交回执。
 * 只有摘要、原操作、版本、租约授权均仍匹配时，才给原 Graph 恢复 ACTIVE。
 */
export async function recoverComponentRead(options:RecoveryOptions):Promise<string> {
  const {store,binding}=options,id=binding.runId,attempt=randomUUID();
  if(!await options.authorize())return "SOURCE_UNAVAILABLE";
  const claimed=await store.transaction(async c=>{
    const row=await store.lock(c,id),stored=await pending(c,row,options);
    if(!stored)return;
    const previous=stored.op.result.receipt_reconciliation;
    const now=Number((await c.query("SELECT extract(epoch FROM clock_timestamp())*1000 AS ms")).rows[0].ms);
    if(previous && (previous.attempts>=maxAttempts || previous.expires_ms>now))return;
    const marker={attempt_id:attempt,attempts:(previous?.attempts??0)+1,expires_ms:Math.ceil(now)+queryTimeoutMs+5_000};
    await c.query("UPDATE verify_runtime.operations SET result=result||$2::jsonb WHERE id=$1",[stored.op.id,{receipt_reconciliation:marker}]);
    await store.event(c,row.state,"READ_RECEIPT_LOOKUP_RESERVED",{operation_id:stored.op.id,attempt:marker.attempts});
    await store.save(c,row.state);
    return stored;
  });
  if(!claimed)return "NO_ELIGIBLE_ATTEMPT";
  let outcome="SOURCE_UNAVAILABLE",timeout:ReturnType<typeof setTimeout>|undefined;
  try {
    const witness=await Promise.race([options.lookup(claimed.input),new Promise<never>((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error("MCP_RECEIPT_LOOKUP_TIMEOUT")),queryTimeoutMs);
    })]);
    requireThat(witness?.protocol===componentReadRecovery && witness.run_id===id && witness.operation_id===claimed.op.id &&
      witness.request_sha256===digest(claimed.input) && witness.binding_sha256===binding.inputSha256 &&
      ["CONFIRMED","UNCONFIRMED","NOT_OBSERVED"].includes(witness.state) &&
      (witness.state==="CONFIRMED"?witness.segment_sha256===sha(claimed.content):witness.segment_sha256===undefined),
      "MCP_RECOVERY_WITNESS_MISMATCH");
    outcome=witness.state;
  } catch {outcome="UNVERIFIED";}
  finally {if(timeout)clearTimeout(timeout);}
  if(!await options.authorize())outcome="SOURCE_UNAVAILABLE";
  return store.transaction(async c=>{
    const row=await store.lock(c,id),stored=await pending(c,row,options);
    if(!stored || stored.op.id!==claimed.op.id || stored.op.result.receipt_reconciliation?.attempt_id!==attempt)return "SUPERSEDED";
    const marker={...stored.op.result.receipt_reconciliation,outcome};
    if(outcome!=="CONFIRMED") {
      await c.query("UPDATE verify_runtime.operations SET result=result||$2::jsonb WHERE id=$1",[stored.op.id,{receipt_reconciliation:marker}]);
    } else {
      const {input,material,content}=stored;
      const history=options.source==="BASELINE_HISTORY",keyProbe=options.source==="KEY_PROBE",forecast=history||options.source==="PLAN_FORECAST";
      const receipt={status:"COMPLETED",receipt_ref:"read:"+stored.op.id,material_ref:input.material_ref,candidate_epoch:row.state.candidate_epoch,
        start_line:input.start_line,end_line:input.end_line,source_sha256:input.sha256,fragment_sha256:sha(content),content,
        evidence_kind:history?"HISTORICAL_BASELINE_COMPARISON":forecast?"HISTORICAL_PLAN_FORECAST_COMPARISON":"CURRENT_COMPONENT_OBSERVATION",
        transport:options.source==="HTTP_REPLAY"?"MCP_HTTP_REPLAY":keyProbe?"MCP_KEY_PROBE":history?"MCP_BASELINE_HISTORY":forecast?"MCP_PLAN_FORECAST":"MCP_COMPONENT_RESULT",provenance:material.provenance,
        ...(history?{read_origin:"BASELINE_HISTORY_INTAKE"}:keyProbe?{read_origin:"MATCHED_KEY_PROBE_INTAKE"}:
          options.source==="HTTP_REPLAY"?{read_origin:"MATCHED_HTTP_ORIGINAL"}:{}),
        proves_scoped_execution_observations:!forecast,proves_current_business_behavior:false,proves_full_business_correctness:false,
        reconciliation:{protocol:componentReadRecovery,operation_id:stored.op.id,request_sha256:digest(input),binding_sha256:binding.inputSha256,
          prior_error_code:stored.op.result.error_code,attempts:marker.attempts}};
      row.state.status="ACTIVE";row.state.stop_reason=null;
      row.state.read_receipts.push(receipt);
      options.feedback(row,receipt);
      await c.query("UPDATE verify_runtime.operations SET status='COMPLETED',result=$2 WHERE id=$1",[stored.op.id,receipt]);
      await c.query("UPDATE verify_runtime.outbox SET status='DONE' WHERE id=$1",[stored.op.id]);
    }
    await store.event(c,row.state,"READ_RECEIPT_LOOKUP_SETTLED",{operation_id:stored.op.id,outcome,attempt:marker.attempts});
    await store.save(c,row.state);
    return outcome;
  });
}
