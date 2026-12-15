import {execFile} from "node:child_process";
import {isAbsolute,join} from "node:path";
import {promisify} from "node:util";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import {loadNativeReplayComparison} from "./native-replay-comparison-source.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT as root} from "./phase-result-worker.js";

const execute=promisify(execFile);
export interface JobFollowupSelector {
  job_review_source_file:string; expected_probe_sha256:string; probe_origin:"OPERATOR_INVESTIGATION"|"ACCEPTED_AGENT_REQUEST";
}
/** Worker 和 MCP 只读冻结回执。新 Run 无 SQL 探针或业务派发能力，Agent 无法通过重复 READ 推进原 Job。 */
export async function loadJobFollowupSource(filename:string,parentDigest:string,selector:JobFollowupSelector) {
  if (typeof selector.job_review_source_file!=="string" || !isAbsolute(selector.job_review_source_file) ||
      !/^[a-f0-9]{64}$/.test(selector.expected_probe_sha256) || !["OPERATOR_INVESTIGATION","ACCEPTED_AGENT_REQUEST"].includes(selector.probe_origin))
    throw new Error("JOB_FOLLOWUP_CONFIG_INVALID");
  const original=await loadNativeReplayComparison(filename,parentDigest);
  const bytes=await readPhasePrivateFile(selector.job_review_source_file,16_384), entry=JSON.parse(bytes.toString("utf8")) as Json;
  if (!original.recheck || original.settings.schema_version!==3 || entry.kind!=="WAITING_JOB_QA" ||
      entry.comparison_config_file!==filename || entry.readback_sha256!==parentDigest) throw new Error("JOB_FOLLOWUP_PARENT_CHANGED");
  const script=join(root,"tools/platform-boundary/github_r6_waiting_job_followup.py");
  const assertInstalled=async()=>{
    await original.assertInstalled();
    if (!(await readPhasePrivateFile(selector.job_review_source_file,16_384)).equals(bytes)) throw new Error("JOB_FOLLOWUP_PARENT_CHANGED");
  };
  return {...original,assertInstalled,dependencies:[...original.dependencies,script,join(root,"tools/platform-boundary/github_r6_replay_job_gap.py"),
    join(root,"tools/platform-boundary/job_gateway_observer.py")],async read(signal?:AbortSignal):Promise<Json> {
      await assertInstalled();
      const {stdout}=await execute(join(root,"tools/product-boundary/.venv/bin/python"),[script,"status","--review-source",selector.job_review_source_file,
        "--origin",selector.probe_origin],{cwd:root,encoding:"utf8",env:{PATH:process.env.PATH,LANG:"en_US.UTF-8"},timeout:original.timeoutMs,maxBuffer:16384,signal});
      await assertInstalled();
      const result=JSON.parse(stdout) as Json,{readback_sha256,...body}=result,attribution=body.attribution as Json|undefined;
      if (readback_sha256!==selector.expected_probe_sha256 || digest(body)!==readback_sha256 || body.parent_readback_sha256!==parentDigest ||
          body.witness_sha256!==entry.expected_witness_sha256 || attribution?.diagnostic_run_id!==entry.run_id || attribution?.origin!==selector.probe_origin ||
          body.side!==entry.side || body.case!==entry.case_label || body.status==="OBSERVATIONS_PENDING") throw new Error("JOB_FOLLOWUP_SCOPE_CHANGED");
      return result;
    }};
}
