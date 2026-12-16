import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import type {HttpReplayChoice} from "@egap/contracts";
import {assessHttpChoice,digest,httpReplayFacts,httpReplayProfile,type Json} from "@egap/verify-runtime/review-inputs";
import {reviewRunId} from "./native-replay-run-id.js";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {runForecastFollowup} from "./r6-forecast-worker.js";
import {readHttpReplaySource} from "./r6-http-replay-source.js";
import {projectKeyProbeHandoff} from "./r6-key-probe-handoff.js";

const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const hash=/^[0-9a-f]{64}$/,read=/^read:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const count=(v:unknown,max:number)=>Number.isSafeInteger(v)&&Number(v)>=0&&Number(v)<=max;
function check(ok:unknown):asserts ok{if(!ok)throw new Error("FROZEN_HTTP_REVIEW_INVALID");}

/** 工作台先验证原方法补件属于当前调查，再沿源包、方法和 HTTP 读回执关联这份新观察。 */
export function projectHttpReviewHandoff(method:ReturnType<typeof projectKeyProbeHandoff>,methodPacketSha:string,packet:unknown){
  check(record(packet)&&packet.kind==="FROZEN_R6_HTTP_REVIEW"&&packet.schema_version===1&&hash.test(methodPacketSha)&&
    packet.method_packet_sha256===methodPacketSha&&record(packet.material)&&record(packet.snapshot));
  const f=httpReplayFacts(packet.material),s=packet.snapshot,id=reviewRunId(httpReplayProfile,f.plan_run_id,f.result_sha256);
  check(f.method_intake_run===method.intake_run_id&&f.method_read_ref===method.receipt_ref&&f.method_result_sha256===method.result_sha256&&
    f.plan_run_id===method.plan_run_id&&f.plan_binding_sha256===method.plan_binding_sha256&&f.baseline_sha===method.baseline_sha&&f.candidate_sha===method.candidate_sha);
  check(s.status==="PLAN_FORECAST_FOLLOWUP_SNAPSHOT"&&s.run_id===id&&s.plan_run_id===f.plan_run_id&&s.candidate_sha===f.candidate_sha&&
    s.source_mode==="MATCHED_HTTP_REPLAY"&&s.review_sha256===method.review_sha256&&s.source_readback_sha256===f.result_sha256&&
    count(s.event_seq,Number.MAX_SAFE_INTEGER)&&Number(s.event_seq)>0&&s.reads_used===1&&count(s.model_calls,2)&&
    count(s.known_prompt_tokens,Number.MAX_SAFE_INTEGER)&&count(s.known_output_tokens,Number.MAX_SAFE_INTEGER)&&
    s.model_origin===null&&s.followup===null&&s.business_dispatched===false&&s.final_eligible===false&&s.release_authorized===false&&
    Array.isArray(s.current_candidate_coverage)&&!s.current_candidate_coverage.length&&Array.isArray(s.exact_read_refs)&&s.exact_read_refs.length===1);
  const ref=s.exact_read_refs[0],material_ref="http-replay:"+f.result_sha256;
  check(typeof ref==="string"&&read.test(ref)&&ref!==method.receipt_ref&&s.model_decisions instanceof Array&&s.model_decisions.length===s.model_calls);
  const facts={...f,read_receipt_ref:ref,material_ref};
  check(record(s.http_observation)&&digest(facts)===digest(s.http_observation));
  const turns=s.model_decisions.map((turn:unknown)=>{
    check(record(turn)&&typeof turn.call_status==="string"&&/^[A-Z_]{2,40}$/.test(turn.call_status)&&typeof turn.applied==="boolean"&&
      [turn.action_kind,turn.operation_status,turn.error_code].every(code=>code===null||typeof code==="string"&&/^[A-Z0-9_]{2,100}$/.test(code)));
    return {call_status:turn.call_status,action:turn.action_kind,status:turn.operation_status,error_code:turn.error_code,applied:turn.applied};
  });
  const accepted=turns.filter(t=>t.call_status==="COMPLETED"&&t.applied&&t.action==="PROPOSE_EVIDENCE_RESPONSE"&&t.status==="COMPLETED");
  let selection:ReturnType<typeof assessHttpChoice>["proposal"];
  if(s.run_status==="PLANNED"){
    check(accepted.length===1&&s.stop_reason==="EVIDENCE_RESPONSE_PROPOSED"&&record(s.http_followup));
    const {row_ref,baseline_status,candidate_status,baseline_result,candidate_result,next_step}=s.http_followup;
    selection=assessHttpChoice(facts,{row_ref,baseline_status,candidate_status,baseline_result,candidate_result,next_step} as HttpReplayChoice).proposal;
    check(selection&&digest(selection)===digest(s.http_followup));
  }else{
    // 中途有派发的调用只能等待它结算，不能截出一份“还没有提案”的正式交接。
    check(!accepted.length&&s.http_followup===null&&(s.run_status==="ACTIVE"&&s.model_calls===0&&
      s.known_prompt_tokens===0&&s.known_output_tokens===0&&s.stop_reason===null||
      s.run_status==="STOPPED"&&typeof s.stop_reason==="string"&&/^[A-Z_]{1,100}$/.test(s.stop_reason)&&
      turns.every(t=>!["RESERVED","DISPATCHED"].includes(t.call_status))));
  }
  return {intake_run_id:id,receipt_ref:ref,method_read_ref:f.method_read_ref,result_sha256:f.result_sha256,plan_sha256:f.plan_sha256,
    candidate_sha:f.candidate_sha,baseline_sha:f.baseline_sha,scope:f.scope,identity_source:"INJECTED_TEST_IDENTITY",event_seq:Number(s.event_seq),
    decision_state:selection?"FOLLOWUP_PROPOSED":s.run_status==="ACTIVE"?"ORIGINAL_RECEIVED":"CLOSED_WITHOUT_PROPOSAL",
    model_calls:Number(s.model_calls),turns,followup:selection??null,pairs:f.rows,
    full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}

/** 只调用 status。已封存序号只写一次，后续决定写到另一份文件并用新摘要登记。 */
export async function sealHttpReviewHandoff(configFile:string,outFile:string){
  const cfg=await readPhasePrivateFile(configFile,16_384),v=JSON.parse(cfg.toString("utf8"));
  check(v?.schema_version===5&&typeof v.http_source_file==="string"&&isAbsolute(v.http_source_file));
  const installed=await readPhasePrivateFile(v.http_source_file,8192),source=JSON.parse(installed.toString("utf8"));
  const material=await readHttpReplaySource(v.http_source_file),methodBytes=await readPhasePrivateFile(source.method_file,65_536);
  const method=JSON.parse(methodBytes.toString("utf8"));check(digest(method)===source.method_sha256);
  const {graph_started:_started,graph_interrupted:_interrupted,...snapshot}=await runForecastFollowup(configFile,"status",new AbortController().signal);
  const packet={schema_version:1,kind:"FROZEN_R6_HTTP_REVIEW",material,method_packet_sha256:source.method_sha256,snapshot};
  const view=projectHttpReviewHandoff(projectKeyProbeHandoff(method),source.method_sha256,packet),bytes=Buffer.from(JSON.stringify(packet));
  check(cfg.equals(await readPhasePrivateFile(configFile,16_384))&&installed.equals(await readPhasePrivateFile(v.http_source_file,8192))&&
    methodBytes.equals(await readPhasePrivateFile(source.method_file,65_536)));
  await publishPrivateOnce(outFile,bytes);check(bytes.equals(await readPhasePrivateFile(outFile,65_536)));
  return {packet_sha256:digest(packet),intake_run_id:view.intake_run_id,receipt_ref:view.receipt_ref,decision_state:view.decision_state,event_seq:view.event_seq};
}

/** 工程师发起的下一项事务实验只能拿到封存版本和原调查的证据身份。 */
export async function readHttpAdmissionInput(httpFile:string,httpPin:string,methodFile:string,methodPin:string){
  const packet=JSON.parse((await readPhasePrivateFile(httpFile,65_536)).toString("utf8"));
  const method=JSON.parse((await readPhasePrivateFile(methodFile,65_536)).toString("utf8"));
  check(digest(packet)===httpPin&&digest(method)===methodPin);
  const h=projectHttpReviewHandoff(projectKeyProbeHandoff(method),methodPin,packet);
  return {kind:"R6_ADMISSION_TRANSACTION_INPUT",http_packet_sha256:httpPin,method_packet_sha256:methodPin,http_plan_sha256:h.plan_sha256,
    http_result_sha256:h.result_sha256,http_intake_run:h.intake_run_id,http_read_ref:h.receipt_ref,method_read_ref:h.method_read_ref,
    baseline_sha:h.baseline_sha,candidate_sha:h.candidate_sha,decision_state:h.decision_state,release_authorized:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void(async()=>{const [cfg,out,pin,method,methodPin]=process.argv.slice(2);
    if(cfg==="inspect-admission"){
      check(process.argv.length===7&&out&&isAbsolute(out)&&method&&isAbsolute(method)&&pin&&hash.test(pin)&&methodPin&&hash.test(methodPin));
      process.stdout.write(JSON.stringify(await readHttpAdmissionInput(out,pin,method,methodPin))+"\n");return;
    }
    check(process.argv.length===4&&cfg&&out&&isAbsolute(cfg)&&isAbsolute(out));
    process.stdout.write(JSON.stringify(await sealHttpReviewHandoff(cfg,out))+"\n");
  })().catch(()=>{process.stderr.write("HTTP_REVIEW_HANDOFF_UNAVAILABLE\n");process.exitCode=2;});
}
