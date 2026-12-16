import {mkdir,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import type {projectHttpReviewHandoff} from "./r6-http-review-handoff.js";

type Http=ReturnType<typeof projectHttpReviewHandoff>;
/** 仅协议测试使用。两个版本与真实副本有相同的数据形状，收件端仍须自行核对每个关联。 */
export async function installAdmissionFixture(base:string,http:Http,httpPin:string,methodPin:string,damage?:"OUTBOX"|"XID"|"PARENT"|"BODY"|"MISSING_QUERY"|"UNREAD_KEY"|"MISSING_KEY"){
  const flags={scope:"NATIVE_ADMISSION_AND_POSTGRES_TRANSACTIONS",requested_by:"ENGINEERING_RECHECK",identity_source:"SYNTHETIC_ADMISSION_CONTEXT",
    current_candidate_coverage:[],final_eligible:false,full_service_dispatched:false,release_authorized:false};
  const parent={kind:"R6_ADMISSION_TRANSACTION_INPUT",http_packet_sha256:httpPin,method_packet_sha256:methodPin,http_plan_sha256:http.plan_sha256,
    http_result_sha256:http.result_sha256,http_intake_run:http.intake_run_id,http_read_ref:damage==="PARENT"?http.method_read_ref:http.receipt_ref,
    method_read_ref:http.method_read_ref,baseline_sha:http.baseline_sha,candidate_sha:http.candidate_sha,decision_state:http.decision_state,release_authorized:false};
  const versions={baseline:{commit:http.baseline_sha,query_sha256:[digest("key"),digest("prior-job")]},candidate:{commit:http.candidate_sha,query_sha256:[digest("key"),digest("candidate-job")]}};
  // 合成生产者使用 Python sort_keys 的 ASCII 键排序，包括会与 localeCompare 产生不同结果的迁移文件名。
  function wire(value:unknown):string{
    if(Array.isArray(value))return "["+value.map(wire).join(",")+"]";
    if(value&&typeof value==="object")return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+wire((value as Json)[k])).join(",")+"}";
    return JSON.stringify(value);
  }
  const nativeHash=(value:unknown)=>createHash("sha256").update(wire(value)).digest("hex");
  const plan={...flags,parent,versions,migrations:{"migrations/002.sql":"2","migrations/002_integrations.sql":"1"},
    protocol:"R6_NATIVE_ADMISSION_TX_V1",expected_job:"J1",max_admissions_per_version:7,max_lookups_per_version:3};
  const pin=nativeHash(plan),stage="OTHER_TICKET_REEVALUATED",dir=join(base,pin);
  const counts=(tickets:number,jobs:number,outbox:number,events:number,keys:number,operations:number,inputs:number)=>({tickets,jobs,outbox,events,keys,operations,inputs});
  const put=(path:string,value:unknown)=>writeFile(path,wire(value),{mode:0o600});
  await mkdir(dir,{recursive:true,mode:0o700});await put(join(dir,"plan.private.json"),plan);
  const observations:string[][]=[],receipts:Json[]=[];
  for(const [i,side] of (["baseline","candidate"] as const).entries()){
    const commit=versions[side].commit,jobs=["J1","OTHER_J1","OTHER_J2"],ids=jobs.map(j=>digest(side+j).slice(0,32));
    const tx=Array.from({length:7},(_,n)=>({xid:String((damage==="XID"?0:i)*10+n+1),state:n<2?"aborted":"committed",input_sha256:digest(n===3?2:n)}));
    const seen=["J1",i&&damage!=="BODY"?"OTHER_J2":"J1",i&&damage==="MISSING_KEY"?"UNKNOWN_JOB":"J1"];observations.push(seen);
    const data={side,commit,postgres_version:160016,witnesses:[0,1].map(n=>({point:n?"AFTER_OUTBOX_INSERT":"AFTER_JOB_INSERT",
      inside:counts(1,1,n,0,0,0,1),after_rollback:counts(0,0,0,0,0,0,0)})),transactions:tx,
      admissions:7,lookup_count:3,initial:{job_id:ids[0],reused:false},retry:{job_id:ids[0],reused:true},alias:{job_id:ids[0],reused:true},
      role_by_job:Object.fromEntries(ids.map((id,n)=>[id,jobs[n]])),initial_counts:counts(1,1,1,1,2,1,1),final_counts:counts(2,3,3,3,4,3,3),
      rows:ids.map((id,n)=>({job_id:id,ticket_id:n?"cw:10:21":"cw:10:20",ticket_revision:n===2?2:1,status:"QUEUED",accepted:1,pending:i&&n===0&&damage==="OUTBOX"?0:1})),
      key_bindings:["alias","original","other","other-reevaluate"].map((k,n)=>({operation_key:k,job_id:ids[Math.max(n-1,0)]})),
      arms:seen.map((v,n)=>{
        const keyIsMissing=i&&n===2&&damage==="MISSING_KEY",hashes=versions[side].query_sha256;
        const query_receipts=[{query_sha256:hashes[0],row_count:keyIsMissing||i&&n===1&&damage==="UNREAD_KEY"?0:1}];
        if(!keyIsMissing&&!(i&&n===1&&damage==="MISSING_QUERY"))query_receipts.push({query_sha256:hashes[1],row_count:i&&n===2?0:1});
        return {stage:n?stage:"BEFORE_OTHER_REEVALUATION",key:n===2?"alias":"original",observed:v,job_id:ids[jobs.indexOf(v)]??null,query_receipts};
      })};
    const identity={stage,plan_sha256:digest({plan_sha256:pin,side,commit})};
    await mkdir(join(dir,side),{recursive:true,mode:0o700});await put(join(dir,side,stage+".started.private.json"),identity);
    await put(join(dir,side,stage+".complete.private.json"),{identity,receipt:data,receipt_sha256:nativeHash([identity,data])});receipts.push(data);
  }
  const observed={postgres_version:160016,rollback_checks:4,committed_transactions:10,replayed_committed_admissions:2,jobs_with_single_pending_outbox:6,
    expected:["J1","J1","J1"],baseline_observed:observations[0],candidate_observed:observations[1],admissions:14,lookups:6};
  const result={...flags,plan_sha256:pin,parent,receipts,observed},resultPin=nativeHash(result);
  await put(join(dir,"result.private.json"),{result,result_sha256:resultPin});return {pin,resultPin};
}
