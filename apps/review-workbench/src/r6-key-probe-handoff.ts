import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {digest,keyInputs,keyProbeFacts,keyProbeProfile,keyStages,type Json} from "@egap/verify-runtime/review-inputs";
import {reviewRunId} from "./native-replay-run-id.js";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {runForecastFollowup} from "./r6-forecast-worker.js";
import {attachHistoryHandoff} from "./r6-history-handoff.js";
import {readKeyProbeSource} from "./r6-key-probe-source.js";

const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const receipt=/^read:[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function check(v:unknown):asserts v{if(!v)throw new Error("FROZEN_KEY_PROBE_HANDOFF_INVALID");}

/** 同一阶段比较两版各自的实测值。两边都偏离时保留观测值，QA 可继续区分偏离方式。 */
export function projectKeyProbeHandoff(packet:unknown){
  check(record(packet)&&packet.kind==="FROZEN_R6_MATCHED_METHOD_SUPPLEMENT"&&packet.schema_version===1&&
    record(packet.material)&&record(packet.intake)&&typeof packet.history_packet_sha256==="string"&&/^[a-f0-9]{64}$/.test(packet.history_packet_sha256));
  const facts=keyProbeFacts(packet.material),s=packet.intake,run=reviewRunId(keyProbeProfile,facts.prior_plan_run,facts.result_sha256);
  check(s.status==="PLAN_FORECAST_FOLLOWUP_SNAPSHOT"&&s.run_id===run&&s.plan_run_id===facts.prior_plan_run&&s.candidate_sha===facts.candidate_sha&&
    s.source_mode==="MATCHED_PRODUCT_METHOD_EXPERIMENT"&&s.source_readback_sha256===facts.result_sha256&&
    typeof s.review_sha256==="string"&&/^[a-f0-9]{64}$/.test(s.review_sha256)&&s.run_status==="STOPPED"&&s.stop_reason==="MATCHED_KEY_PROBE_OBSERVED"&&
    Number.isSafeInteger(s.event_seq)&&Number(s.event_seq)>0&&s.reads_used===1&&s.model_calls===0&&s.known_prompt_tokens===0&&s.known_output_tokens===0&&
    s.model_origin===null&&s.followup===null&&s.business_dispatched===false&&s.final_eligible===false&&s.release_authorized===false&&
    Array.isArray(s.current_candidate_coverage)&&s.current_candidate_coverage.length===0&&Array.isArray(s.exact_read_refs)&&s.exact_read_refs.length===1);
  const ref=s.exact_read_refs[0];check(typeof ref==="string"&&receipt.test(ref)&&ref!==facts.prior_read_ref&&
    record(s.key_probe_observation)&&digest(s.key_probe_observation)===digest({receipt_ref:ref,...facts}));
  const pairs=keyStages.flatMap((stage,i)=>keyInputs.map((input,j)=>{
    const b=facts.rows[8*i+j]!,c=facts.rows[8*i+4+j]!;
    const relation=b.matched?(c.matched?"BOTH_MATCH":"CANDIDATE_REGRESSION"):(c.matched?"CANDIDATE_RECOVERY":"BOTH_DIVERGE");
    return {stage,input,expected:b.expected,baseline:b.observed,candidate:c.observed,relation,
      baseline_query_rows:b.lookup_rows,candidate_query_rows:c.lookup_rows,baseline_row_sha256:b.row_sha256,candidate_row_sha256:c.row_sha256};
  }));
  return {intake_run_id:run,receipt_ref:ref,prior_intake_run:facts.prior_intake_run,prior_read_ref:facts.prior_read_ref,
    history_sha256:facts.history_sha256,history_packet_sha256:packet.history_packet_sha256,plan_run_id:facts.prior_plan_run,
    plan_binding_sha256:facts.accepted_binding_sha256,review_sha256:s.review_sha256,plan_sha256:facts.plan_sha256,result_sha256:facts.result_sha256,
    baseline_sha:facts.baseline_sha,candidate_sha:facts.candidate_sha,pairs,method_calls:facts.method_calls,product_selects:facts.product_selects,
    matched_controls:facts.matched_controls,scoped_counterexamples:facts.scoped_counterexamples.length,full_service_dispatched:false,
    current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}

/** 只有同一修复调查及其历史补件可以接收这次方法对照。相同候选另一次发布计划有不同的来源和决定。 */
export function attachKeyProbeHandoff(parent:Parameters<typeof attachHistoryHandoff>[0],historyPacket:unknown,packet:unknown){
  const history=attachHistoryHandoff(parent,historyPacket),v=projectKeyProbeHandoff(packet);
  check(v.plan_run_id===parent.plan_run_id&&v.plan_binding_sha256===parent.plan_binding_sha256&&v.review_sha256===parent.review_sha256&&
    v.baseline_sha===parent.requested_baseline_sha&&v.candidate_sha===parent.candidate_sha&&v.history_packet_sha256===digest(historyPacket)&&
    v.history_sha256===history.history_sha256&&v.prior_intake_run===history.intake_run_id&&v.prior_read_ref===history.receipt_ref);
  check(record(historyPacket)&&record(historyPacket.history)&&record(historyPacket.history.requested_baseline)&&record(historyPacket.history.repair_candidate)&&
    record(packet)&&record(packet.material)&&record(packet.material.baseline)&&record(packet.material.candidate)&&
    historyPacket.history.requested_baseline.tree===packet.material.baseline.tree&&historyPacket.history.repair_candidate.tree===packet.material.candidate.tree);
  return v;
}

/** 从终态账本恢复原回执，复核私有来源，再只写一次地交给指定 QA。重复封存须得到相同字节。 */
export async function sealKeyProbeHandoff(configFile:string,outFile:string){
  const cfg=await readPhasePrivateFile(configFile,16_384),v=JSON.parse(cfg.toString("utf8"));
  check(v?.schema_version===4&&typeof v.probe_source_file==="string"&&isAbsolute(v.probe_source_file));
  const installed=await readPhasePrivateFile(v.probe_source_file,16_384),source=JSON.parse(installed.toString("utf8"));
  const material=await readKeyProbeSource(v.probe_source_file);
  const snapshot=await runForecastFollowup(configFile,"status",new AbortController().signal);
  const {model_decisions:_decisions,graph_started:_started,graph_interrupted:_interrupted,...intake}=snapshot;
  const packet={schema_version:1,kind:"FROZEN_R6_MATCHED_METHOD_SUPPLEMENT",history_packet_sha256:source.history_sha256,material,intake};
  const view=projectKeyProbeHandoff(packet),bytes=Buffer.from(JSON.stringify(packet));
  check(cfg.equals(await readPhasePrivateFile(configFile,16_384))&&installed.equals(await readPhasePrivateFile(v.probe_source_file,16_384)));
  await publishPrivateOnce(outFile,bytes);check(bytes.equals(await readPhasePrivateFile(outFile,65_536)));
  return {packet_sha256:digest(packet),intake_run_id:view.intake_run_id,receipt_ref:view.receipt_ref};
}

/** HTTP 实验仅领取已核验的上一步身份和代码版本。业务期望仍由预登记的接口约定独立提供。 */
export async function readKeyProbeExperimentInput(file:string,pin:string){
  const packet=JSON.parse((await readPhasePrivateFile(file,65_536)).toString("utf8"));check(digest(packet)===pin);
  const v=projectKeyProbeHandoff(packet);
  return {kind:"R6_HTTP_REPLAY_EXPERIMENT_INPUT",packet_sha256:pin,plan_run_id:v.plan_run_id,plan_binding_sha256:v.plan_binding_sha256,
    intake_run_id:v.intake_run_id,receipt_ref:v.receipt_ref,method_plan_sha256:v.plan_sha256,method_result_sha256:v.result_sha256,
    history_packet_sha256:v.history_packet_sha256,baseline:packet.material.baseline,candidate:packet.material.candidate};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void (async()=>{const [file,out,pin]=process.argv.slice(2);
    if(file==="inspect-http"){check(process.argv.length===5&&out&&isAbsolute(out)&&pin&&/^[a-f0-9]{64}$/.test(pin));
      process.stdout.write(JSON.stringify(await readKeyProbeExperimentInput(out,pin))+"\n");return;}
    check(process.argv.length===4&&file&&out&&isAbsolute(file)&&isAbsolute(out));
    process.stdout.write(JSON.stringify(await sealKeyProbeHandoff(file,out))+"\n");
  })().catch(()=>{process.stderr.write("KEY_PROBE_HANDOFF_UNAVAILABLE\n");process.exitCode=2;});
}
