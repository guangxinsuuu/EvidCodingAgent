import type {Client} from "pg";
import {evidenceReviewDigest as digest,parseEvidenceDecisionProposal,type ForecastFollowup} from "@egap/contracts";
import {createHash} from "node:crypto";
import type {Json} from "@egap/verify-runtime/review-inputs";

const owned=["schema_version","proposal_id","based_on_decision_revision","candidate_epoch","context_view_ref"];
const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
function check(ok:unknown):asserts ok {if(!ok)throw new Error("FORECAST_MODEL_ORIGIN_CHANGED");}
const record=(v:unknown):v is Json=>v!==null&&typeof v==="object"&&!Array.isArray(v);
export interface ForecastCallRow {
  id:string;status:string;basis:number;context_ref:string;raw_response:string|null;proposal:Json|null;
  applied:boolean;usage:Json|null;operation_id:string|null;stored_proposal:Json|null;operation_status:string|null;error_code:string|null;
}

/** 从供应方原回复重建每份已解析的动作。决策说明留在原账本，对外只交工况、选择和值及其来源摘要。 */
export function verifyForecastCall(row:ForecastCallRow,model:string,epoch:number) {
  const raw=row.raw_response,base={call_id:row.id,call_status:row.status,operation_id:row.operation_id,
    operation_status:row.operation_status,raw_sha256:raw===null?null:sha(raw),action_kind:null as string|null,
    selection:null as ForecastFollowup|null,error_code:row.error_code};
  if(row.status!=="COMPLETED"){
    check(!row.applied&&row.proposal===null&&row.stored_proposal===null&&row.operation_id===null);
    return base;
  }
  check(typeof raw==="string"&&record(row.proposal)&&raw.length<=131072);
  const wire:unknown=JSON.parse(raw);
  check(record(wire)&&wire.model===model&&wire.done===true&&!wire.error&&record(wire.message)&&typeof wire.message.content==="string");
  const body:unknown=JSON.parse(wire.message.content),p=row.proposal;
  check(record(body)&&owned.every(k=>!Object.hasOwn(body,k))&&p.based_on_decision_revision===row.basis&&p.candidate_epoch===epoch&&p.context_view_ref===row.context_ref);
  const identity=Object.fromEntries(owned.map(k=>[k,p[k]]));
  const proposal=parseEvidenceDecisionProposal({...body,...identity});
  check(digest(proposal)===digest(p)&&(row.applied?
    !!row.operation_id&&record(row.stored_proposal)&&digest(row.stored_proposal)===digest(proposal):row.operation_id===null&&row.stored_proposal===null));
  for(const [field,reported] of [["prompt_tokens",wire.prompt_eval_count],["output_tokens",wire.eval_count]] as const)
    check(row.usage?.[field]===(Number.isSafeInteger(reported)&&Number(reported)>=0?reported:null));
  return {...base,action_kind:proposal.action_kind,selection:proposal.action_kind==="PROPOSE_FOLLOWUP"?proposal.payload:null};
}

/** 工作台私有 Worker 在同一只读 MVCC 截面核对原响应、操作及最后序号。Graph 和 QA 不接触数据库原文。 */
export async function readForecastOrigins(client:Pick<Client,"query">,runId:string,state:Json) {
  const ids=state.identities;
  check(record(ids)&&typeof ids.model_name==="string"&&state.run_id===runId&&state.candidate_epoch===1);
  const found=await client.query<ForecastCallRow>(`
    SELECT c.id,c.status,c.basis,c.context_ref,c.raw_response,c.proposal,c.applied,c.usage,
           o.id AS operation_id,o.proposal AS stored_proposal,o.status AS operation_status,o.result->>'error_code' AS error_code
      FROM verify_runtime.calls c LEFT JOIN verify_runtime.operations o
        ON o.run_id=c.run_id AND o.proposal_id::text=c.proposal->>'proposal_id'
     WHERE c.run_id=$1 ORDER BY c.created_at,c.id LIMIT 4`,[runId]);
  check(found.rows.length===state.model_calls_used&&found.rows.length<=3);
  const last=(await client.query<{seq:number;at:Date}>(
    "SELECT seq,created_at AS at FROM verify_runtime.events WHERE run_id=$1 ORDER BY seq DESC LIMIT 1",[runId])).rows[0];
  check(last&&last.seq===state.event_seq&&last.at instanceof Date);
  return {event_seq:last.seq,recorded_at:last.at.toISOString(),turns:found.rows.map(row=>verifyForecastCall(row,String(ids.model_name),1))};
}
