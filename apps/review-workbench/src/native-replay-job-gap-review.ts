import {isAbsolute} from "node:path";
import {evidenceReviewDigest, type ReplayJobGapAssessment} from "@egap/contracts";
import {jobGapAssessment, projectReplayJobGap, type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {checkedNativeResponse, exactNativeReads, readGraphSnapshot, type GraphSnapshot} from "./native-replay-graph-reader.js";
import {buildJobGapTask, loadNativeJobGapSource, type GapSelector} from "./native-replay-job-gap-source.js";
import {jobGapRunId} from "./native-replay-run-id.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

const values = {
  reply_bytes:["RECORDED","UNOBSERVED"], after_identity:["MATCHED","DIFFERENT","UNOBSERVED"],
  model_result:["UNCONFIRMED","CONFIRMED","REJECTED","UNOBSERVED"], next_read:["ORIGINAL_JOB_AND_GATEWAY","REGISTERED_MODEL_OUTLET"],
} satisfies Record<keyof ReplayJobGapAssessment,string[]>;
const record=(v:unknown):v is Json=>!!v && typeof v==="object" && !Array.isArray(v);
function check(ok:unknown):asserts ok {if (!ok) throw new Error("NATIVE_REVIEW_GAP_BINDING_CHANGED");}

interface GapReviewParent { tenant_id:string; reviewer_actor_id:string; comparison_config_file:string; readback_sha256:string }

/** 展示原件支持的状态、模型的已接收响应或最后分歧。每个字段只允许登记枚举，客服正文和模型原话不进入浏览器。 */
export function projectJobGapReview(original:Json,graph:GraphSnapshot,runId:string) {
  const bundle=buildJobGapTask(original), state=graph.run.state;
  const expectedId=jobGapRunId(bundle.historical_run_id,bundle.source_bundle_sha256,String(original.side),String(original.case));
  check(runId === expectedId && state.run_id === runId && evidenceReviewDigest(bundle) === graph.run.bundle_digest &&
    evidenceReviewDigest(graph.run.bundle) === graph.run.bundle_digest);
  const facts=projectReplayJobGap(original,bundle);
  check(facts);
  const assessment=jobGapAssessment(facts);
  const reads=exactNativeReads(graph,bundle,"MCP_NATIVE_JOB_GAP");
  check(Array.isArray(state.read_receipts) && state.read_receipts.filter(row=>record(row)&&row.status==="COMPLETED").length===reads.length &&
    Number.isInteger(state.reads_used) && reads.length<=Number(state.reads_used) && Number(state.reads_used)<=1 &&
    Number.isInteger(state.model_calls_used) && Number(state.model_calls_used)>=0 && Number(state.model_calls_used)<=3);
  const confirmed=checkedNativeResponse(graph,bundle,runId,"MCP_NATIVE_JOB_GAP");
  if (confirmed) check(reads.length===1 && confirmed.row.validated_disposition==="PROVIDED" &&
    confirmed.row.remaining_gaps.length===0 && record(confirmed.assessment) &&
    evidenceReviewDigest(confirmed.assessment)===evidenceReviewDigest(assessment));
  const feedback=state.latest_feedback;
  const differences:{field:keyof ReplayJobGapAssessment;observed:string;proposed:string}[]=[];
  if (state.status==="STOPPED" && reads.length===1 && record(feedback) && feedback.error_code==="NATIVE_REPLAY_ASSESSMENT_MISMATCH" &&
      Array.isArray(feedback.issues)) {
    // 对照保存的原提案；单独的诊断字段不足以把一种判断归给模型。
    const rejected=feedback.rejected_action;
    const proposed=record(rejected) && rejected.action_kind==="PROPOSE_EVIDENCE_RESPONSE" && record(rejected.payload) ?
      rejected.payload.replay_job_gap_assessment : undefined;
    for (const field of Object.keys(values) as (keyof ReplayJobGapAssessment)[]) {
      const issue=feedback.issues.find(row=>record(row) && row.path==="/payload/replay_job_gap_assessment/"+field);
      if (record(issue) && issue.observed===assessment[field] && typeof issue.proposed==="string" && issue.proposed!==issue.observed &&
          record(proposed) && proposed[field]===issue.proposed && values[field].includes(issue.proposed))
        differences.push({field,observed:assessment[field],proposed:issue.proposed});
    }
  }
  return {run_id:runId,witness_sha256:original.witness_sha256,parent_readback_sha256:bundle.source_bundle_sha256,
    plan_run_id:bundle.historical_run_id,permit_id:original.permit_id,
    side:original.side,case:original.case,candidate_sha:bundle.candidate_sha,version_sha:original.version_sha,
    observed_at:facts.observed_at,job_state:facts.job_state,original_outlet:facts.original_outlet,paired_verdict:facts.original_pair_verdict,
    graph:{status:confirmed ? "PROPOSED" : state.status==="STOPPED" ? "STOPPED" : "PENDING",
      mcp_read_ref:reads[0]?.receipt_ref??null,model_calls:state.model_calls_used,response_sha256:confirmed?.response_sha256??null,
      disagreements:differences,assessment:confirmed ? assessment : null},
    qa_acceptance:"NOT_EVALUATED",final_eligible:false,release_authorized:false};
}

export interface JobGapReviewSource { run_id:string;side:GapSelector["side"];case_label:GapSelector["case_label"];
  readCurrent():Promise<ReturnType<typeof projectJobGapReview>> }

/** 父工作台的安装索引 → 同人、同租户、同对照的单 Run 读者 → 重建原件和数据库快照。 */
export async function loadJobGapReviewSource(path:string,parent:GapReviewParent):Promise<JobGapReviewSource> {
  const installation=await readPhasePrivateFile(path,16_384);
  const entry:unknown=JSON.parse(installation.toString("utf8"));
  check(record(entry) && Object.keys(entry).length===11 && entry.schema_version===2 && entry.kind==="WAITING_JOB_QA" &&
    entry.tenant_id===parent.tenant_id && entry.reviewer_actor_id===parent.reviewer_actor_id && entry.readback_sha256===parent.readback_sha256 &&
    entry.comparison_config_file===parent.comparison_config_file && (entry.side==="baseline" || entry.side==="candidate") &&
    (entry.case_label==="late_usage" || entry.case_label==="post_claim_usage") && typeof entry.expected_witness_sha256==="string" &&
    typeof entry.run_id==="string" && /^[a-f0-9-]{36}$/.test(entry.run_id) && typeof entry.review_reader_dsn_file==="string" && isAbsolute(entry.review_reader_dsn_file));
  const {run_id,side,case_label,expected_witness_sha256,review_reader_dsn_file}=entry;
  const source=await loadNativeJobGapSource(parent.comparison_config_file,parent.readback_sha256,{side,case_label,expected_witness_sha256});
  const credential=await readPhasePrivateFile(review_reader_dsn_file,16_384), dsn=credential.toString("utf8").trim();
  assertLocalDatabase(dsn);
  const assertInstalled=async()=>{
    check(installation.equals(await readPhasePrivateFile(path,16_384)) && credential.equals(await readPhasePrivateFile(review_reader_dsn_file,16_384)));
    await source.assertInstalled();
  };
  return {run_id,side,case_label,async readCurrent() {
    await assertInstalled();
    const original=await source.read(), graph=await readGraphSnapshot(dsn,run_id,true,true);
    const view=projectJobGapReview(original,graph,run_id);
    await assertInstalled();
    return view;
  }};
}
