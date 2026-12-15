import {isAbsolute} from "node:path";
import {evidenceDecisionProposalSchema,evidenceReviewDigest as digest,type JobFollowupAssessment} from "@egap/contracts";
import {buildJobFollowupTask,jobFollowupAssessment,jobFollowupProfile,projectJobFollowup,type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {loadJobFollowupSource,type JobFollowupSelector} from "./native-job-followup-source.js";
import {checkedNativeResponse,exactNativeReads,readGraphSnapshot,type GraphSnapshot} from "./native-replay-graph-reader.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

const record=(v:unknown):v is Json=>!!v && typeof v==="object" && !Array.isArray(v);
function check(ok:unknown):asserts ok {if (!ok) throw new Error("JOB_FOLLOWUP_QA_BINDING_CHANGED");}

/** 工作台独立对比数据库原件与模型确实提交的四项判断。终态和两张引用均在一个 MVCC 截面中核对。 */
export function projectJobFollowupReview(original:Json,graph:GraphSnapshot,id:string) {
  const task=buildJobFollowupTask(original),state=graph.run.state,facts=projectJobFollowup(original,task);
  check(id===reviewRunId(jobFollowupProfile,task.historical_run_id,String(original.probe_id)) && state.run_id===id &&
    graph.run.bundle_digest===digest(task) && graph.run.bundle_digest===digest(graph.run.bundle));
  const reads=exactNativeReads(graph,task,"MCP_JOB_FOLLOWUP");
  check(Array.isArray(state.read_receipts) && state.read_receipts.filter(r=>record(r)&&r.status==="COMPLETED").length===reads.length &&
    new Set(reads.map(r=>r.receipt_ref)).size===reads.length && new Set(reads.map(r=>r.material_ref)).size===reads.length &&
    Number.isInteger(state.reads_used) && reads.length<=Number(state.reads_used) && Number(state.reads_used)<=2 &&
    Number.isInteger(state.model_calls_used) && Number(state.model_calls_used)>=0 && Number(state.model_calls_used)<=4);
  const proposal=checkedNativeResponse(graph,task,id,"MCP_JOB_FOLLOWUP");
  let accepted:JobFollowupAssessment|null=null;
  if (proposal) {
    const asserted=proposal.assessment, contract=jobFollowupAssessment(facts);
    check(reads.length===2 && record(asserted) && Object.keys(asserted).length===4 && Object.entries(contract.fields).every(([k,v])=>asserted[k]===v));
    const next=contract.allowed_next.find(step=>step===asserted.next_step);
    check(next);
    for (const {row} of proposal.items) {
      const missing=(facts[row.item_id] as Json).presence==="NO_OBSERVATION";
      check(row.validated_disposition===(missing?"PARTIAL":"PROVIDED") && row.unavailable_reason===null &&
        digest(row.remaining_gaps)===digest(missing?[row.item_id+".observation"]:[]));
    }
    accepted={...contract.fields,next_step:next};
  }
  const citations=Object.fromEntries(task.request_items.map(item=>{
    const ref=task.materials.find(m=>m.kind===item.kind)!.material_ref;
    return [item.item_id,reads.find(r=>r.material_ref===ref)?.receipt_ref??null];
  }));
  const disagreements:{field:string;proposed:string;supported:string[]}[]=[];
  const feedback=state.latest_feedback;
  if (state.status==="STOPPED" && reads.length===2 && record(feedback) && feedback.error_code==="NATIVE_REPLAY_ASSESSMENT_MISMATCH" &&
      Array.isArray(feedback.issues) && record(feedback.rejected_action) && feedback.rejected_action.action_kind==="PROPOSE_EVIDENCE_RESPONSE" &&
      record(feedback.rejected_action.payload) && record(feedback.rejected_action.payload.job_followup_assessment)) {
    const prior=feedback.rejected_action.payload.job_followup_assessment,expected=jobFollowupAssessment(facts);
    const enums=((evidenceDecisionProposalSchema.$defs as Json).jobFollowupAssessment as {properties:Record<string,{enum:string[]}>}).properties;
    for (const field of Object.keys(enums)) {
      const valid=field==="next_step"?expected.allowed_next:[expected.fields[field as keyof typeof expected.fields]];
      const value=prior[field], issue=feedback.issues.find(i=>record(i) && i.path==="/payload/job_followup_assessment/"+field);
      if (typeof value==="string" && enums[field]!.enum.includes(value) && !valid.some(v=>v===value) && record(issue) && issue.proposed===value &&
          digest(field==="next_step"?issue.permitted??[]:[issue.observed??null])===digest(valid)) disagreements.push({field,proposed:value,supported:valid});
    }
  }
  return {run_id:id,diagnostic_run_id:task.historical_run_id,probe_id:original.probe_id,probe_readback_sha256:original.readback_sha256,
    witness_sha256:task.source_bundle_sha256,original_observed_at:facts.historical_observed_at,origin:facts.origin,side:facts.side,case:facts.case,
    version_sha:original.version_sha,candidate_sha:task.candidate_sha,support:facts.support,gateway:facts.gateway,historical_pair_verdict:facts.historical_pair_verdict,
    graph:{status:proposal?"PROPOSED":state.status==="STOPPED"?"STOPPED":"PENDING",model_calls:state.model_calls_used,
      mcp_read_refs:citations,assessment:accepted,disagreements,response_sha256:proposal?.response_sha256??null},qa_acceptance:"NOT_EVALUATED",final_eligible:false,release_authorized:false};
}

interface ParentAssignment {tenant_id:string;reviewer_actor_id:string;comparison_config_file:string;readback_sha256:string}
export interface ServiceReviewSource {diagnostic_run_id:string;parent_file:string;readCurrent():Promise<ReturnType<typeof projectJobFollowupReview>>}

/** 登记时核对工作台负责人与父调查。读取时使用此子 Run 自己的 SQL 身份，并重建同一份探针回执。 */
export async function loadJobFollowupReviewSource(path:string,parent:ParentAssignment):Promise<ServiceReviewSource> {
  const bytes=await readPhasePrivateFile(path,16384),v=JSON.parse(bytes.toString("utf8")) as Json;
  check(record(v) && Object.keys(v).length===11 && v.schema_version===2 && v.kind==="ORIGINAL_JOB_SERVICES_QA" &&
    ["tenant_id","reviewer_actor_id","comparison_config_file","readback_sha256"].every(k=>v[k]===parent[k as keyof ParentAssignment]) &&
    typeof v.job_review_source_file==="string" && isAbsolute(v.job_review_source_file) && typeof v.review_reader_dsn_file==="string" && isAbsolute(v.review_reader_dsn_file) &&
    typeof v.run_id==="string" && /^[a-f0-9-]{36}$/.test(v.run_id));
  const parentFile=v.job_review_source_file;
  const parentBytes=await readPhasePrivateFile(parentFile,16384),entry=JSON.parse(parentBytes.toString("utf8")) as Json;
  check(entry.kind==="WAITING_JOB_QA" && typeof entry.run_id==="string" && Object.entries(parent).every(([k,val])=>entry[k]===val));
  const readerPath=v.review_reader_dsn_file,cred=await readPhasePrivateFile(readerPath,16384),dsn=cred.toString("utf8").trim(),id=v.run_id;
  assertLocalDatabase(dsn);
  const source=await loadJobFollowupSource(parent.comparison_config_file,parent.readback_sha256,{
    job_review_source_file:parentFile,expected_probe_sha256:String(v.expected_probe_sha256),probe_origin:v.probe_origin as JobFollowupSelector["probe_origin"]});
  const assertInstalled=async()=>{
    for (const [file,original] of [[path,bytes],[parentFile,parentBytes],[readerPath,cred]] as const)
      check((await readPhasePrivateFile(file,16384)).equals(original));
    await source.assertInstalled();
  };
  return {diagnostic_run_id:entry.run_id,parent_file:parentFile,async readCurrent(){
    await assertInstalled();
    const original=await source.read(),graph=await readGraphSnapshot(dsn,id,true,true);
    const view=projectJobFollowupReview(original,graph,id);
    check(view.diagnostic_run_id===entry.run_id && view.witness_sha256===entry.expected_witness_sha256);
    await assertInstalled();return view;
  }};
}
