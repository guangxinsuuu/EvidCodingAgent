import {isAbsolute} from "node:path";
import {evidenceDecisionProposalSchema,evidenceReviewDigest as digest,type LookupComponentAssessment} from "@egap/contracts";
import {assessLookup,buildLookupTask,lookupProfile,projectLookup,type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {checkedNativeResponse,exactNativeReads,readGraphSnapshot,type GraphSnapshot} from "./native-replay-graph-reader.js";
import {loadLookupComponentSource,type LookupSelector} from "./lookup-component-source.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

const record=(v:unknown):v is Json=>v!==null && typeof v==="object" && !Array.isArray(v);
function check(v:unknown):asserts v {if(!v)throw new Error("LOOKUP_COMPONENT_QA_BINDING_CHANGED");}
type Field=keyof LookupComponentAssessment;
type Issue={field:Field;proposed:string;supported:string};
const defs=(evidenceDecisionProposalSchema as unknown as {$defs:{lookupJob:{enum:string[]};lookupAssessment:{properties:Record<Field,{enum?:string[]}>}}}).$defs;
function differences(state:Json,expected:LookupComponentAssessment,receipt:string):Issue[] {
  const f=state.latest_feedback;
  if(state.status!=="STOPPED" || !record(f) || f.error_code!=="LOOKUP_ASSESSMENT_MISMATCH" || !Array.isArray(f.issues) ||
    !record(f.rejected_action) || f.rejected_action.action_kind!=="PROPOSE_EVIDENCE_RESPONSE" || !record(f.rejected_action.payload))return [];
  const payload=f.rejected_action.payload,prior=payload.lookup_assessment,items=payload.items;
  if(!record(prior) || !Array.isArray(items) || items.length!==1 || !record(items[0]) ||
    !Array.isArray(items[0].read_receipt_refs) || items[0].read_receipt_refs.length!==1 || items[0].read_receipt_refs[0]!==receipt)return [];
  const out:Issue[]=[];
  for(const field of Object.keys(expected) as Field[]) {
    const proposed=prior[field],enumValues=defs.lookupAssessment.properties[field].enum??defs.lookupJob.enum;
    if(typeof proposed==="string" && enumValues.includes(proposed) && proposed!==expected[field] &&
      f.issues.some(i=>record(i) && i.path==="/payload/lookup_assessment/"+field && i.proposed===proposed))
      out.push({field,proposed,supported:expected[field]});
  }
  return out;
}

/** 三方核对原 SQL/进程回执、当前 MCP 读取和模型提交。人员可看到有效局部结论以及最后未解决的具体分歧。 */
export function projectLookupReview(raw:Json,graph:GraphSnapshot,id:string,profile:string) {
  check(profile===lookupProfile);
  const task=buildLookupTask(raw,profile),state=graph.run.state,facts=projectLookup(raw,task),expected=assessLookup(facts);
  check(id===reviewRunId(profile,task.historical_run_id,String(raw.trial_id)) && state.run_id===id && digest(task)===graph.run.bundle_digest &&
    digest(graph.run.bundle)===graph.run.bundle_digest && Number.isInteger(state.model_calls_used) && Number(state.model_calls_used)>=0 &&
    Number(state.model_calls_used)<=3 && (state.reads_used===0 || state.reads_used===1) && Array.isArray(state.read_receipts));
  const reads=exactNativeReads(graph,task,"MCP_COMPONENT_RESULT"),receipt=reads[0]?.receipt_ref;
  check(reads.length===state.read_receipts.filter(r=>record(r)&&r.status==="COMPLETED").length && reads.length<=Number(state.reads_used));
  const proposal=checkedNativeResponse(graph,task,id,"MCP_COMPONENT_RESULT");
  const processes=facts.returns as Record<string,{process_status:string;stages:Record<string,Json>}>;
  const gaps=["baseline","candidate"].filter(side=>processes[side]!.process_status==="UNCONFIRMED").map(side=>side+".process_observation");
  if(proposal)check(typeof receipt==="string" && record(proposal.assessment) && digest(proposal.assessment)===digest(expected) &&
    proposal.items.length===1 && proposal.row.validated_disposition===(gaps.length?"PARTIAL":"PROVIDED") && digest(proposal.row.remaining_gaps)===digest(gaps));
  const database=facts.storage as Record<string,Json>;
  const cells=["original_only","new_revision_present"].flatMap(stage=>["baseline","candidate"].map(side=>{
    const row=processes[side]!.stages[stage];
    return {side,stage,returned_job:row?.returned_job??"UNOBSERVED",saved_key_job:database[stage]!.saved_key_job,
      missing_key_as_expected:row?.new_key_has_no_result??null,changed_request_as_expected:row?.changed_fingerprint_conflicts??null};
  }));
  return {run_id:id,plan_run_id:task.historical_run_id,parent_readback_sha256:raw.parent_readback_sha256,repair_subject_sha256:raw.repair_subject_sha256,
    baseline_sha:raw.baseline_sha,candidate_sha:task.candidate_sha,trial_id:raw.trial_id,plan_sha256:raw.plan_sha256,result_sha256:raw.original_result_sha256,
    readback_sha256:raw.readback_sha256,obligation:task.obligation_id,cells,independent_assessment:expected,
    graph:{status:proposal?"PROPOSED":state.status==="STOPPED"?"STOPPED":"PENDING",model_calls:state.model_calls_used,mcp_read_ref:receipt??null,
      verified_assessment:proposal?expected:null,disagreements:typeof receipt==="string"?differences(state,expected,receipt):[],response_sha256:proposal?.response_sha256??null},
    business_dispatched:false,qa_acceptance:"NOT_EVALUATED",current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}

interface Parent {tenant_id:string;reviewer_actor_id:string;comparison_config_file:string;readback_sha256:string}
export interface LookupReviewSource {run_id:string;readCurrent():Promise<ReturnType<typeof projectLookupReview>>}
/** 由父审查分配同一 QA。每次读取重验安装文件、原实验和只读角色，浏览器只能请求固定的子实验。 */
export async function loadLookupReviewSource(path:string,parent:Parent):Promise<LookupReviewSource>{
  const bytes=await readPhasePrivateFile(path,16384),v=JSON.parse(bytes.toString("utf8")) as Json;
  check(record(v) && Object.keys(v).length===12 && v.schema_version===2 && v.kind==="ORIGINAL_KEY_COMPONENT_QA" &&
    v.lookup_profile===lookupProfile && typeof v.review_reader_dsn_file==="string" && isAbsolute(v.review_reader_dsn_file) &&
    typeof v.run_id==="string" && /^[a-f0-9-]{36}$/.test(v.run_id) && Object.keys(parent).every(k=>v[k]===parent[k as keyof Parent]));
  const id=v.run_id,profile=v.lookup_profile,reader=v.review_reader_dsn_file,credential=await readPhasePrivateFile(reader,16384),dsn=credential.toString("utf8").trim();
  assertLocalDatabase(dsn);
  const source=await loadLookupComponentSource(parent.comparison_config_file,parent.readback_sha256,v as unknown as LookupSelector);
  const assertInstalled=async()=>{
    for(const [file,b] of [[path,bytes],[reader,credential]] as const)check((await readPhasePrivateFile(file,16384)).equals(b));
    await source.assertInstalled();
  };
  return {run_id:id,async readCurrent(){
    await assertInstalled();
    const original=await source.read(), graph=await readGraphSnapshot(dsn,id,true,true);
    const view=projectLookupReview(original,graph,id,profile);
    await assertInstalled();return view;
  }};
}
