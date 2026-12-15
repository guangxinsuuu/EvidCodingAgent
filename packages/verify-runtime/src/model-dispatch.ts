import {randomUUID} from "node:crypto";
import type {PoolClient} from "pg";
import type {ModelTransportObservation} from "./model.js";
import type {Store} from "./store.js";
import type {RunState} from "./types.js";

type PreparationRow={basis:number;preparations:number;waiting:boolean};
export type PreparationFailure={code:string;retryable:boolean;revoked:boolean;transport?:ModelTransportObservation};
const maxPreparations=3;

/** 仅撤销尚未提交派发的预留；在途请求继续记录真实回包。调用方已取得 Run 行锁。 */
export async function cancelReservedModels(c:PoolClient,run:string,code:string,call?:string) {
  await c.query(`WITH cancelled AS (
    UPDATE verify_runtime.calls SET status='CANCELLED',error_code=$2,preparation_id=NULL,deadline=NULL
    WHERE run_id=$1 AND status='RESERVED' AND ($3::uuid IS NULL OR id=$3) RETURNING id
  ) UPDATE verify_runtime.outbox SET status='CANCELLED' WHERE id IN (SELECT id FROM cancelled)`,[run,code,call??null]);
}

/**
 * 一个模型预留可多次核对身份/授权，但只可跨过一次 POST 派发边界。先锁已注册 PR、再锁 Run；
 * 两次事务之间 Worker 只持短租约。持有者或进程丢失时，下一位可恢复同一 command 和预算。
 */
export class ModelDispatchPreparation {
  private readonly token=randomUUID();
  constructor(private readonly store:Store,private readonly run:string,private readonly call:string,
    private readonly configDigest:string,private readonly timeoutMs:number,
    private readonly lockCurrent:(c:PoolClient)=>Promise<RunState>) {}

  private async end(c:PoolClient,state:RunState,f:PreparationFailure) {
    const status=f.revoked?"CANCELLED":"FAILED";
    await c.query(`UPDATE verify_runtime.calls SET status=$2,error_code=$3,preparation_id=NULL,deadline=NULL,
      transport_observation=COALESCE($4,transport_observation) WHERE id=$1`,[this.call,status,f.code,f.transport??null]);
    await c.query("UPDATE verify_runtime.outbox SET status=$2 WHERE id=$1",[this.call,f.revoked?"CANCELLED":"DONE"]);
    state.status=f.revoked?"CANCELLED":"STOPPED";state.stop_reason=f.code;state.decision_basis_revision++;
    state.latest_feedback={status,error_code:f.code,dispatched:false};
    await this.store.event(c,state,"MODEL_STOPPED_BEFORE_DISPATCH",{model_call_id:this.call,error_code:f.code});
    await this.store.save(c,state);
  }

  /** 并发 Worker 可读到同一预留，只有当前领取者可进行身份查询及之后的权限检查。 */
  async claim():Promise<boolean>{
    return this.store.transaction(async c=>{
      const s=await this.lockCurrent(c);
      const r=(await c.query<PreparationRow>(`SELECT basis,preparations,COALESCE(deadline>clock_timestamp(),false) AS waiting
        FROM verify_runtime.calls WHERE id=$1 AND run_id=$2 AND status='RESERVED'`,[this.call,this.run])).rows[0];
      if(!r)return false;
      if(s.status!=="ACTIVE"||s.config_digest!==this.configDigest||s.decision_basis_revision!==r.basis){
        await cancelReservedModels(c,this.run,"MODEL_RESERVATION_SUPERSEDED",this.call);return false;
      }
      if(r.waiting)return false;
      if(r.preparations>=maxPreparations){
        await this.end(c,s,{code:"MODEL_PREPARATION_ATTEMPTS_EXHAUSTED",retryable:false,revoked:false});return false;
      }
      await c.query(`UPDATE verify_runtime.calls SET preparation_id=$2,preparations=preparations+1,
        deadline=clock_timestamp()+interval '90 seconds' WHERE id=$1`,[this.call,this.token]);
      await this.store.event(c,s,"MODEL_PREPARATION_STARTED",{model_call_id:this.call,attempt:r.preparations+1});
      await this.store.save(c,s);return true;
    });
  }

  /** 身份及来源核对后由 invokeLocalModel 回调。成功提交后才能发送提示词，旧领取者或撤权只能收回。 */
  async settle(failure?:PreparationFailure):Promise<boolean>{
    return this.store.transaction(async c=>{
      const s=await this.lockCurrent(c);
      const row=(await c.query<PreparationRow>(`SELECT basis,preparations FROM verify_runtime.calls WHERE id=$1 AND run_id=$2
        AND status='RESERVED' AND preparation_id=$3 AND deadline>clock_timestamp()`,[this.call,this.run,this.token])).rows[0];
      if(!row)return false;
      if(s.status!=="ACTIVE"||s.config_digest!==this.configDigest||s.decision_basis_revision!==row.basis){
        await cancelReservedModels(c,this.run,"MODEL_RESERVATION_SUPERSEDED",this.call);return false;
      }
      if(failure){
        if(failure.retryable&&row.preparations<maxPreparations){
          // 只重试未派发的准备。首次准备的失败仍留在事件中，不重领模型额度。
          await c.query(`UPDATE verify_runtime.calls SET preparation_id=NULL,deadline=clock_timestamp()+interval '5 seconds',
            transport_observation=COALESCE($2,transport_observation) WHERE id=$1`,[this.call,failure.transport??null]);
          await this.store.event(c,s,"MODEL_PREPARATION_DEFERRED",{model_call_id:this.call,error_code:failure.code,attempt:row.preparations});
          await this.store.save(c,s);
        }else await this.end(c,s,failure);
        return false;
      }
      await c.query(`UPDATE verify_runtime.calls SET status='DISPATCHED',preparation_id=NULL,transport_observation=NULL,
        deadline=clock_timestamp()+$2*interval '1 millisecond' WHERE id=$1`,[this.call,this.timeoutMs+5000]);
      await c.query("UPDATE verify_runtime.outbox SET status='DISPATCHED' WHERE id=$1",[this.call]);
      await this.store.event(c,s,"MODEL_DISPATCHED",{model_call_id:this.call});await this.store.save(c,s);return true;
    });
  }
}
