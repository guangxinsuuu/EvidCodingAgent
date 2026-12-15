import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {evidenceReviewDigest as digest,type ForecastFollowup} from "@egap/contracts";
import {buildForecastTask,forecastProfile,recordedForecastChoiceIssue,type Json} from "@egap/verify-runtime/review-inputs";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {runForecastFollowup} from "./r6-forecast-worker.js";
import {reviewR6Forecast} from "./r6-forecast-review.js";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,hash=/^[a-f0-9]{64}$/;
const safeCode=/^[A-Z][A-Z0-9_]{0,79}$/,roles=["baseline","candidate"] as const;
const actions=["OBTAIN_MATCHING_BASELINE","COMPLETE_MISSING_OBSERVATION","TRACE_CANDIDATE_RETURN","REVIEW_PAIRED_CASE"];
const afterStates=["REUSED","DID_NOT_REUSE","UNOBSERVED","VERSION_NOT_TESTED"];
const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const valid=(v:unknown,pattern:RegExp):v is string=>typeof v==="string"&&pattern.test(v);
const count=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0;
function check(ok:unknown):asserts ok {if(!ok)throw new Error("FROZEN_FORECAST_HANDOFF_INVALID");}
function codeOrNull(v:unknown){check(v===null||valid(v,safeCode));return v as string|null;}

/**
 * 受信 Worker 从原模型字节和原件出具快照，QA 只接收安装者固定摘要中的字段。
 * 历史 B 缺对应 C0 时，本表的基线没有原件；工况、角色、阶段分别保留。
 */
export function projectForecastHandoff(packet:unknown) {
  check(record(packet)&&packet.schema_version===1&&packet.kind==="FROZEN_R6_INVESTIGATION"&&record(packet.comparison)&&record(packet.investigation));
  const r=packet.comparison,s=packet.investigation,task=buildForecastTask(r);
  check(s.run_id===reviewRunId(forecastProfile,task.historical_run_id,task.source_bundle_sha256)&&s.plan_run_id===task.historical_run_id&&
    s.review_sha256===r.review_sha256&&s.source_readback_sha256===task.source_bundle_sha256&&s.candidate_sha===task.candidate_sha&&
    s.source_mode===r.source_mode&&s.business_dispatched===false&&s.release_authorized===false&&s.final_eligible===false&&
    Array.isArray(s.current_candidate_coverage)&&s.current_candidate_coverage.length===0&&["PLANNED","STOPPED"].includes(String(s.run_status)));
  const a=s.model_origin;
  check(record(a)&&typeof a.recorded_at==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(a.recorded_at)&&
    count(a.event_seq)&&a.event_seq===s.event_seq&&count(s.model_calls)&&Number(s.model_calls)<=3&&Array.isArray(a.turns)&&
    a.turns.length===s.model_calls&&Array.isArray(s.exact_read_refs)&&s.exact_read_refs.length===s.reads_used&&Number(s.reads_used)<=1&&
    s.exact_read_refs.every(ref=>typeof ref==="string"&&ref.startsWith("read:")&&uuid.test(ref.slice(5)))&&
    count(s.known_prompt_tokens)&&count(s.known_output_tokens));
  const refs=s.exact_read_refs as string[];
  const table=(r.cases as Json[]).flatMap(c=>roles.map(side=>{
    const row=c[side] as Json,receipt=row.receipt as Json|null;
    check(typeof c.case==="string"&&Array.isArray(row.gaps)&&row.gaps.every(g=>typeof g==="string"&&/^[A-Za-z0-9_.:-]{1,120}$/.test(g)));
    return {row_ref:c.case+"."+side,case:c.case,side,expected_after:row.expected_after as boolean,before:row.observed_before as boolean|null,
      after:row.observed_after as boolean|null,after_forecast:String(row.after_forecast),paired:String(c.paired_business_observation),
      receipt_sha256:receipt?String(receipt.receipt_set_sha256):null,gaps:row.gaps as string[]};
  }));
  // 仅将可枚举的动作和工况送进浏览器，模型提案中的自由文本及工具返回的完整原件留在原账本。
  const turns=a.turns.map(t=>{
    check(record(t)&&valid(t.call_id,uuid)&&(t.operation_id===null||valid(t.operation_id,uuid))&&(t.raw_sha256===null||valid(t.raw_sha256,hash)));
    let selection:ForecastFollowup|null=null;
    if(t.selection!==null){
      const p=t.selection;check(record(p)&&t.action_kind==="PROPOSE_FOLLOWUP"&&table.some(row=>row.row_ref===p.row_ref)&&
        afterStates.includes(String(p.observed_after))&&actions.includes(String(p.next_step))&&typeof p.receipt_ref==="string"&&
        p.receipt_ref.startsWith("read:")&&uuid.test(p.receipt_ref.slice(5)));
      selection={row_ref:String(p.row_ref),observed_after:p.observed_after as ForecastFollowup["observed_after"],
        next_step:p.next_step as ForecastFollowup["next_step"],receipt_ref:p.receipt_ref};
    }
    return {call_id:t.call_id,raw_sha256:t.raw_sha256 as string|null,operation_id:t.operation_id as string|null,
      action:codeOrNull(t.action_kind),status:codeOrNull(t.operation_status),call_status:codeOrNull(t.call_status),error_code:codeOrNull(t.error_code),selection};
  });
  const reads=turns.filter(t=>t.action==="READ"&&t.status==="COMPLETED");
  check(reads.length===refs.length&&refs.every(ref=>reads.some(t=>ref==="read:"+t.operation_id))&&new Set(turns.map(t=>t.call_id)).size===turns.length);
  const accepted=turns.filter(t=>t.action==="PROPOSE_FOLLOWUP"&&t.status==="COMPLETED");
  let followup=null;
  if(s.run_status==="PLANNED"){
    const op=s.followup,step=accepted[0]?.selection,row=table.find(r=>r.row_ref===step?.row_ref);
    check(s.stop_reason==="INVESTIGATION_FOLLOWUP_PROPOSED"&&accepted.length===1&&step&&row&&record(op)&&refs.includes(step.receipt_ref)&&
      op.row_ref===step.row_ref&&op.observed_after===step.observed_after&&op.next_step===step.next_step&&op.read_ref===step.receipt_ref&&
      op.source_run_id===r.source_run_id&&op.source_readback_sha256===r.source_readback_sha256&&op.source_receipt_set_sha256===row.receipt_sha256&&
      op.application==="PROPOSAL_ONLY"&&op.dispatch_authorized===false&&op.release_authorized===false&&
      Array.isArray(op.current_candidate_coverage)&&!op.current_candidate_coverage.length&&recordedForecastChoiceIssue(r,step)===null);
    followup=step;
  }else check(accepted.length===0&&s.followup===null);
  const knownStop=["NO_PROGRESS_LIMIT","MODEL_CALL_LIMIT","MODEL_BUDGET_EXHAUSTED","INVESTIGATION_FOLLOWUP_PROPOSED"];
  return {kind:"FROZEN_R6_INVESTIGATION",run_id:String(s.run_id),plan_run_id:task.historical_run_id,source_run_id:String(r.source_run_id),
    candidate_sha:task.candidate_sha,requested_baseline_sha:String(r.plan_baseline_sha),observed_baseline_sha:String(r.source_baseline_sha),
    plan_binding_sha256:String(r.plan_binding_sha256),review_sha256:String(r.review_sha256),source_readback_sha256:task.source_bundle_sha256,
    source_mode:String(r.source_mode),comparison_scope:String(r.comparison_scope),as_of:a.recorded_at,event_seq:Number(a.event_seq),
    run_status:String(s.run_status),stop_reason:knownStop.includes(String(s.stop_reason))?String(s.stop_reason):"OTHER_STOPPED_REASON",
    model_calls:Number(s.model_calls),known_prompt_tokens:Number(s.known_prompt_tokens),known_output_tokens:Number(s.known_output_tokens),
    exact_read_refs:refs,rows:table,turns,followup,business_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}

/** freeze 先复核同一规划、原件与已结算子 Run。输出为只写一次的私有文件，重复执行校验原始字节。 */
export async function sealForecastHandoff(configFile:string,outFile:string) {
  const config=await readPhasePrivateFile(configFile,16_384),file=JSON.parse(config.toString("utf8")).forecast_config_file;
  const comparison=await reviewR6Forecast(file);
  const s=await runForecastFollowup(configFile,"status",new AbortController().signal);
  const {model_decisions:_decisions,graph_started:_started,graph_interrupted:_interrupted,...investigation}=s;
  const packet={schema_version:1,kind:"FROZEN_R6_INVESTIGATION",comparison,investigation};
  const v=projectForecastHandoff(packet),data=Buffer.from(JSON.stringify(packet));
  check(config.equals(await readPhasePrivateFile(configFile,16_384)));
  await publishPrivateOnce(outFile,data);check(data.equals(await readPhasePrivateFile(outFile,65_536)));
  return {run_id:v.run_id,packet_sha256:digest(packet),as_of:v.as_of,run_status:v.run_status,accepted_followups:v.followup?1:0};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void (async()=>{
    const [config,out]=process.argv.slice(2);check(process.argv.length===4&&config&&out&&isAbsolute(config)&&isAbsolute(out));
    process.stdout.write(JSON.stringify(await sealForecastHandoff(config,out))+"\n");
  })().catch(()=>{process.stderr.write("FORECAST_HANDOFF_UNAVAILABLE\n");process.exitCode=2;});
}
