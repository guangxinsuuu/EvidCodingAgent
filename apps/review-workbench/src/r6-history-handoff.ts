import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {baselineHistoryFacts,baselineHistoryProfile,digest,forecastProfile,type Json} from "@egap/verify-runtime/review-inputs";
import {reviewRunId} from "./native-replay-run-id.js";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {readR6BaselineHistory} from "./r6-baseline-history.js";
import {runForecastFollowup} from "./r6-forecast-worker.js";

const receipt=/^read:[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
function check(ok:unknown):asserts ok{if(!ok)throw new Error("FROZEN_BASELINE_HISTORY_HANDOFF_INVALID");}

/** 把原件与已结算的读回执再相互校验。工作台安装时还会检查这份补件属于哪次原调查。 */
export function projectHistoryHandoff(packet:unknown) {
  check(record(packet)&&packet.schema_version===1&&packet.kind==="FROZEN_R6_BASELINE_SUPPLEMENT"&&record(packet.history)&&record(packet.intake));
  const facts=baselineHistoryFacts(packet.history),s=packet.intake;
  const run=reviewRunId(baselineHistoryProfile,facts.plan_run_id,facts.history_sha256);
  const original=reviewRunId(forecastProfile,facts.plan_run_id,facts.repair_readback_sha256);
  check(s.run_id===run&&original!==run&&s.plan_run_id===facts.plan_run_id&&s.review_sha256===facts.forecast_review_sha256&&
    s.source_readback_sha256===facts.history_sha256&&s.source_mode==="SEPARATE_NATIVE_RUNS"&&s.candidate_sha===facts.candidate_sha&&
    s.run_status==="STOPPED"&&s.stop_reason==="HISTORICAL_BASELINE_OBSERVED"&&s.reads_used===1&&s.model_calls===0&&
    s.known_prompt_tokens===0&&s.known_output_tokens===0&&Number.isSafeInteger(s.event_seq)&&Number(s.event_seq)>0&&
    s.business_dispatched===false&&s.release_authorized===false&&s.final_eligible===false&&Array.isArray(s.current_candidate_coverage)&&
    s.current_candidate_coverage.length===0&&s.model_origin===null&&s.followup===null&&Array.isArray(s.exact_read_refs)&&s.exact_read_refs.length===1);
  const ref=s.exact_read_refs[0];
  check(typeof ref==="string"&&receipt.test(ref)&&record(s.baseline_history)&&digest(s.baseline_history)===digest({receipt_ref:ref,...facts}));
  return {original_investigation_run_id:original,intake_run_id:run,event_seq:Number(s.event_seq),receipt_ref:ref,...facts};
}

type Parent={run_id:string;review_sha256:string;plan_run_id:string;candidate_sha:string;requested_baseline_sha:string;
  source_readback_sha256:string;comparison_scope:string;plan_binding_sha256:string;source_run_id:string};

/** 同一 C1 可以属于发布和修复两条调查。只有原调查、请求基线、候选及原件全匹配者可取得补件。 */
export function attachHistoryHandoff(parent:Parent,packet:unknown) {
  const v=projectHistoryHandoff(packet);
  check(parent.comparison_scope==="SAME_CANDIDATE_ONLY"&&v.original_investigation_run_id===parent.run_id&&
    v.forecast_review_sha256===parent.review_sha256&&v.plan_run_id===parent.plan_run_id&&v.plan_binding_sha256===parent.plan_binding_sha256&&
    v.candidate_sha===parent.candidate_sha&&v.requested_baseline_sha===parent.requested_baseline_sha&&
    v.repair_readback_sha256===parent.source_readback_sha256&&v.repair_run_id===parent.source_run_id);
  return v;
}

/** 向限定的组件探针交接 Git 提交与树。调用方提供操作员安装的原件摘要，不接受模型给出的版本。 */
export async function readHistoryPair(packetFile:string,pin:string){
  const packet=JSON.parse((await readPhasePrivateFile(packetFile,65_536)).toString("utf8"));
  check(digest(packet)===pin);
  const v=projectHistoryHandoff(packet),b=packet.history.requested_baseline,c=packet.history.repair_candidate;
  return {kind:"R6_HISTORY_QUERY_PROBE_INPUT",packet_sha256:pin,history_sha256:v.history_sha256,receipt_ref:v.receipt_ref,
    intake_run_id:v.intake_run_id,plan_run_id:v.plan_run_id,plan_binding_sha256:v.plan_binding_sha256,
    baseline:{commit:b.commit,tree:b.tree},candidate:{commit:c.commit,tree:c.tree},requires_paired_service_recheck:true};
}

/** 操作员用同一 schema 3 安装复读数据库和归档，将终态快照发布成单独、只写一次的补件。 */
export async function sealHistoryHandoff(configFile:string,outFile:string) {
  const cfg=await readPhasePrivateFile(configFile,16384),v=JSON.parse(cfg.toString("utf8"));
  check(v?.schema_version===3&&typeof v.baseline_history_config_file==="string"&&isAbsolute(v.baseline_history_config_file));
  const history=await readR6BaselineHistory(v.baseline_history_config_file);
  const snapshot=await runForecastFollowup(configFile,"status",new AbortController().signal);
  const {model_decisions:_decisions,graph_started:_started,graph_interrupted:_interrupted,...intake}=snapshot;
  const packet={schema_version:1,kind:"FROZEN_R6_BASELINE_SUPPLEMENT",history,intake},view=projectHistoryHandoff(packet);
  const bytes=Buffer.from(JSON.stringify(packet));
  check(cfg.equals(await readPhasePrivateFile(configFile,16384)));
  await publishPrivateOnce(outFile,bytes);check(bytes.equals(await readPhasePrivateFile(outFile,65_536)));
  return {original_run_id:view.original_investigation_run_id,intake_run_id:view.intake_run_id,packet_sha256:digest(packet),receipt_ref:view.receipt_ref};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void (async()=>{
    const [cfg,out,pin]=process.argv.slice(2);
    if(cfg==="inspect-pair"){
      check(process.argv.length===5&&out&&isAbsolute(out)&&pin&&/^[a-f0-9]{64}$/.test(pin));
      process.stdout.write(JSON.stringify(await readHistoryPair(out,pin))+"\n");return;
    }
    check(process.argv.length===4&&cfg&&out&&isAbsolute(cfg)&&isAbsolute(out));
    process.stdout.write(JSON.stringify(await sealHistoryHandoff(cfg,out))+"\n");
  })().catch(()=>{process.stderr.write("HISTORY_HANDOFF_UNAVAILABLE\n");process.exitCode=2;});
}
