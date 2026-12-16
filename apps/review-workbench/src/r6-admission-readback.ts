import {createHash} from "node:crypto";
import {join} from "node:path";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import type {projectHttpReviewHandoff} from "./r6-http-review-handoff.js";

type HttpView=ReturnType<typeof projectHttpReviewHandoff>;
const stages=["BEFORE_OTHER_REEVALUATION","OTHER_TICKET_REEVALUATED","OTHER_TICKET_REEVALUATED"];
const keys=["original","original","alias"];
const httpRows=["ORIGINAL_ONLY.ORIGINAL_KEY","OTHER_TICKET_REEVALUATED.ORIGINAL_KEY","OTHER_TICKET_REEVALUATED.DUPLICATE_INPUT_ALIAS"];
const h=/^[0-9a-f]{64}$/,jid=/^[0-9a-f]{32}$/;
const obj=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
function check(v:unknown):asserts v{if(!v)throw new Error("ADMISSION_EVIDENCE_BINDING_INVALID");}
const same=(a:unknown,b:unknown)=>digest(a)===digest(b);
const byteHash=(value:Buffer|string)=>createHash("sha256").update(value).digest("hex");
const counts=(tickets:number,jobs:number,outbox:number,events:number,nkeys:number,operations:number,inputs:number)=>({
  tickets,jobs,outbox,events,keys:nkeys,operations,inputs});
const scoped=(x:Json)=>x.scope==="NATIVE_ADMISSION_AND_POSTGRES_TRANSACTIONS"&&x.requested_by==="ENGINEERING_RECHECK"&&
  x.identity_source==="SYNTHETIC_ADMISSION_CONTEXT"&&x.full_service_dispatched===false&&x.final_eligible===false&&
  x.release_authorized===false&&Array.isArray(x.current_candidate_coverage)&&!x.current_candidate_coverage.length;

/** 独立对照原 Job、保存的 key 和实际方法返回；异常路径同样保留观察，不自动变成根因或修复授权。 */
function readSide(row:Json,version:Json,side:string){
  check(obj(row)&&row.side===side&&row.commit===version.commit&&row.admissions===7&&row.lookup_count===3&&Number.isInteger(row.postgres_version)&&
    Array.isArray(row.witnesses)&&row.witnesses.length===2&&Array.isArray(row.transactions)&&row.transactions.length===7&&
    obj(row.initial)&&row.initial.reused===false&&obj(row.role_by_job)&&Object.keys(row.role_by_job).length===3);
  const roles=row.role_by_job,original=row.initial.job_id;
  check(typeof original==="string"&&roles[original]==="J1"&&Object.keys(roles).every(id=>jid.test(id))&&
    same(Object.values(roles).sort(),["J1","OTHER_J1","OTHER_J2"])&&
    same(row.retry,{job_id:original,reused:true})&&same(row.alias,row.retry));
  const transactions=row.transactions.map((x,n)=>{
    check(obj(x)&&x.state===(n<2?"aborted":"committed")&&typeof x.xid==="string"&&/^[0-9]{1,20}$/.test(x.xid)&&typeof x.input_sha256==="string"&&h.test(x.input_sha256));
    return {state:x.state,xid:x.xid,input_sha256:x.input_sha256};
  });
  check(transactions[2]!.input_sha256===transactions[3]!.input_sha256);
  for(const [n,w] of row.witnesses.entries())check(obj(w)&&w.point===["AFTER_JOB_INSERT","AFTER_OUTBOX_INSERT"][n]&&
    same(w.inside,counts(1,1,n,0,0,0,1))&&same(w.after_rollback,counts(0,0,0,0,0,0,0)));
  check(same(row.initial_counts,counts(1,1,1,1,2,1,1))&&same(row.final_counts,counts(2,3,3,3,4,3,3))&&
    Array.isArray(row.rows)&&row.rows.length===3&&Array.isArray(row.key_bindings)&&row.key_bindings.length===4&&
    Array.isArray(row.arms)&&row.arms.length===3&&Array.isArray(version.query_sha256)&&version.query_sha256.length===2&&
    version.query_sha256.every(q=>typeof q==="string"&&h.test(q))&&version.query_sha256[0]!==version.query_sha256[1]);
  for(const [i,x] of row.rows.entries())check(obj(x)&&typeof x.job_id==="string"&&roles[x.job_id]===["J1","OTHER_J1","OTHER_J2"][i]&&
    x.ticket_id===(i===0?"cw:10:20":"cw:10:21")&&x.ticket_revision===(i===2?2:1)&&x.status==="QUEUED"&&x.accepted===1&&x.pending===1);
  for(const [i,x] of row.key_bindings.entries())check(obj(x)&&x.operation_key===["alias","original","other","other-reevaluate"][i]&&
    typeof x.job_id==="string"&&roles[x.job_id]===["J1","J1","OTHER_J1","OTHER_J2"][i]);
  const arms=row.arms.map((arm,i)=>{
    check(obj(arm)&&arm.stage===stages[i]&&arm.key===keys[i]&&(arm.job_id===null||typeof arm.job_id==="string"&&jid.test(arm.job_id))&&
      arm.observed===(roles[String(arm.job_id)]??"UNKNOWN_JOB")&&typeof arm.observed==="string"&&Array.isArray(arm.query_receipts)&&
      arm.query_receipts.length>=1&&arm.query_receipts.length<=2);
    const queries=version.query_sha256 as unknown[];
    const trace=arm.query_receipts.map((q,n)=>{
      check(obj(q)&&q.query_sha256===queries[n]&&(q.row_count===0||q.row_count===1));
      return {query_sha256:String(q.query_sha256),rows:q.row_count as 0|1};
    });
    // 两个已审核方法都先取原键；匹配的原键才触发第二次查询。后一次查空也可能返回原键中的 Job。
    // 保留“未执行”和“执行后零行”的差别，供 QA 核对主键和备用键在同一候选上的不同路径。
    const [key,related]=trace;check(key);
    check(key.rows===0?related===undefined&&arm.job_id===null:related!==undefined);
    return {observed:arm.observed,trace:{saved_key:key,related_job:related??null},arm_sha256:byteHash(JSON.stringify(arm))};
  });
  return {arms,transactions,postgres_version:row.postgres_version,side_sha256:byteHash(JSON.stringify(row))};
}

/** QA 入口和机器读取入口共用这次核验。只读已封存文件，不依赖原数据库、当前 Python 代码或模型服务在线。 */
export async function readAdmissionEvidence(http:HttpView,httpPin:string,methodPin:string,planPin:string,resultPin:string,
  base=join(PHASE_WORKER_ROOT,"artifacts/r6-admission-transactions")){
  check([httpPin,methodPin,planPin,resultPin].every(x=>h.test(x)));
  const dir=join(base,planPin),readJson=async(name:string,limit:number)=>JSON.parse((await readPhasePrivateFile(join(dir,name),limit)).toString("utf8"));
  // Python 原件按码点排序。带数字和标点的迁移路径在 JS 区域排序下次序不同，签收必须使用原字节。
  const [pb,rb]=await Promise.all([readPhasePrivateFile(join(dir,"plan.private.json"),16_384),readPhasePrivateFile(join(dir,"result.private.json"),65_536)]);
  const plan=JSON.parse(pb.toString("utf8")),envelope=JSON.parse(rb.toString("utf8"));
  check(byteHash(pb)===planPin&&rb.equals(Buffer.from(JSON.stringify(envelope))));
  const result=envelope?.result,source=plan?.parent;
  check(obj(plan)&&obj(envelope)&&obj(result)&&obj(source)&&obj(plan.versions)&&obj(plan.versions.baseline)&&obj(plan.versions.candidate)&&
    scoped(plan)&&scoped(result)&&plan.protocol==="R6_NATIVE_ADMISSION_TX_V1"&&plan.expected_job==="J1"&&
    plan.max_admissions_per_version===7&&plan.max_lookups_per_version===3&&
    result.plan_sha256===planPin&&byteHash(JSON.stringify(result))===resultPin&&envelope.result_sha256===resultPin&&same(source,result.parent)&&
    Array.isArray(result.receipts)&&result.receipts.length===2);
  check(source.kind==="R6_ADMISSION_TRANSACTION_INPUT"&&source.http_packet_sha256===httpPin&&source.method_packet_sha256===methodPin&&
    source.http_plan_sha256===http.plan_sha256&&source.http_result_sha256===http.result_sha256&&source.http_intake_run===http.intake_run_id&&
    source.http_read_ref===http.receipt_ref&&source.method_read_ref===http.method_read_ref&&source.decision_state===http.decision_state&&
    source.baseline_sha===http.baseline_sha&&source.candidate_sha===http.candidate_sha&&source.release_authorized===false);
  async function side(name:"baseline"|"candidate",index:number){
    const version=plan.versions[name],raw=result.receipts[index];
    check(obj(version)&&version.commit===(name==="baseline"?http.baseline_sha:http.candidate_sha));
    const ident={stage:stages[1],plan_sha256:digest({plan_sha256:planPin,side:name,commit:version.commit})};
    const [started,done]=await Promise.all([readJson(name+"/"+stages[1]+".started.private.json",2048),readJson(name+"/"+stages[1]+".complete.private.json",32_768)]);
    check(obj(done)&&same(started,ident)&&same(done.identity,ident)&&same(done.receipt,raw)&&done.receipt_sha256===byteHash(JSON.stringify([done.identity,done.receipt])));
    return readSide(raw,version,name);
  }
  const [b,c]=await Promise.all([side("baseline",0),side("candidate",1)]);
  check(b.postgres_version===c.postgres_version&&new Set([...b.transactions,...c.transactions].map(x=>x.xid)).size===14&&
    same(b.transactions.map(x=>x.input_sha256),c.transactions.map(x=>x.input_sha256)));
  const rows=httpRows.map((ref,i)=>{
    const ingress=http.pairs.find(p=>p.row_ref===ref);check(ingress);
    return {row_ref:ref,stored_job:"J1",baseline:b.arms[i]!.observed,candidate:c.arms[i]!.observed,
      lookup_trace:{baseline:b.arms[i]!.trace,candidate:c.arms[i]!.trace},
      baseline_arm_sha256:b.arms[i]!.arm_sha256,candidate_arm_sha256:c.arms[i]!.arm_sha256,
      agrees_with_http:ingress.baseline.http_status===202&&ingress.candidate.http_status===202&&ingress.baseline.observed===b.arms[i]!.observed&&ingress.candidate.observed===c.arms[i]!.observed};
  });
  const observed={postgres_version:b.postgres_version,rollback_checks:4,committed_transactions:10,replayed_committed_admissions:2,jobs_with_single_pending_outbox:6,
    expected:["J1","J1","J1"],baseline_observed:rows.map(r=>r.baseline),candidate_observed:rows.map(r=>r.candidate),admissions:14,lookups:6};
  check(same(result.observed,observed));
  const candidateDiverges=rows.every(r=>r.agrees_with_http&&r.baseline==="J1")&&rows[0]!.candidate==="J1"&&rows[2]!.candidate==="J1"&&
    rows[1]!.candidate==="OTHER_J2"&&http.pairs.filter(r=>r.control).every(r=>r.baseline.matched&&r.candidate.matched);
  return {scope:plan.scope,requested_by:"ENGINEERING_RECHECK",plan_sha256:planPin,result_sha256:resultPin,http_receipt_ref:http.receipt_ref,
    baseline_sha:http.baseline_sha,candidate_sha:http.candidate_sha,rows,observed,side_receipts:{baseline:b.side_sha256,candidate:c.side_sha256},
    investigation:candidateDiverges?{symbol:"IntegrationStore.operation",row_ref:rows[1]!.row_ref,
      observation:"RETURN_DIFFERS_FROM_COMMITTED_ORIGINAL_KEY",authority:"SCOPED_INVESTIGATION_ONLY"}:null,
    source_context:"SYNTHETIC_ADMISSION_CONTEXT",gateway_or_queue_dispatched:false,current_candidate_coverage:[],final_eligible:false,repair_authorized:false,release_authorized:false};
}
