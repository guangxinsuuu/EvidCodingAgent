import {jobFollowupKinds,parseNativeReplayEvidenceReviewInput, type JobFollowupAssessment, type NativeReplayEvidenceReviewInput} from "@egap/contracts";
import {digest,sha,type Json} from "../types.js";

export const jobFollowupProfile="ORIGINAL_JOB_RECONCILIATION_REVIEW_V1";
export const jobFollowupScope="LATER_READ_OF_ORIGINAL_JOB";
export const followupServices=["support","gateway"] as const;
type Service=typeof followupServices[number];
export const jobFollowupPrompt=`Investigate the original job as of two later database snapshots. Choose which service to READ first, then read the other registered service. Only a current MCP receipt is a source. A recorded UNKNOWN gateway call is visible but unconfirmed. The support outbox describes dispatch, independently of draft creation or delivery. Classify support progress, gateway outcome and draft visibility at their respective times. If either row was not visible, a joint draft claim is undetermined. Select a read-only next step that resolves an open question. Cite each item's own receipt, once. Keep original attribution and historical verdict. Do not retry the original request.`;
const hash=/^[0-9a-f]{64}$/, git=/^[0-9a-f]{40}$/, uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const isRecord=(v:unknown):v is Json=>v!==null && typeof v==="object" && !Array.isArray(v);
function keys(v:Json,names:readonly string[]) {return Object.keys(v).length===names.length && names.every(k=>Object.hasOwn(v,k));}
function is(v:unknown,re:RegExp) {return typeof v==="string" && re.test(v);}
function time(v:unknown) {return typeof v==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));}
function check(ok:unknown):asserts ok {if (!ok) throw new Error("JOB_FOLLOWUP_ORIGINAL_INVALID");}

function serviceFacts(service:Service,record:unknown,historicalAt:string):Json {
  check(isRecord(record) && keys(record,["observation","attempts"]) && Array.isArray(record.attempts) &&
    record.attempts.length>=1 && record.attempts.length<=2);
  const attempts=record.attempts;
  for (const [i,a] of attempts.entries()) {
    check(isRecord(a) && is(a.sha256,hash) && (a.status==="UNAVAILABLE" ? keys(a,["status","error_code","sha256"]) &&
      is(a.error_code,/^[A-Z][A-Z0-9_]{2,79}$/) : keys(a,["status","sha256"]) && (a.status==="INTERRUPTED_NO_RECEIPT" ||
      a.status==="OBSERVED" && i===attempts.length-1)));
  }
  const row=record.observation;
  if (row===null) {
    check(attempts.every(a=>a.status!=="OBSERVED"));
    return {source:service,presence:"NO_OBSERVATION",attempts:attempts.length};
  }
  check(isRecord(row) && attempts.at(-1).status==="OBSERVED" && row.source===service && is(row.database_container_sha256,hash) &&
    is(row.query_sha256,hash) && time(row.observed_at) && Date.parse(String(row.observed_at))>=Date.parse(historicalAt));
  const common=["source","database_container_sha256","query_sha256","observed_at","presence"];
  const view={source:service,presence:row.presence,observed_at:row.observed_at};
  if (row.presence==="NOT_VISIBLE_IN_SCOPE") {check(keys(row,common));return view;}
  check(row.presence==="FOUND" && time(row.updated_at) && Date.parse(String(row.updated_at))<=Date.parse(String(row.observed_at)) && typeof row.has_draft==="boolean");
  const found={...view,state:row.state,has_draft:row.has_draft};
  if (service==="support") {
    check(keys(row,[...common,"updated_at","state","has_draft","outbox","attempt_state","awaits_reconciliation"]) &&
      ["QUEUED","PROCESSING","DONE","FAILED"].includes(String(row.state)) && ["DISPATCHED","PENDING","NOT_VISIBLE_IN_SCOPE"].includes(String(row.outbox)) &&
      typeof row.awaits_reconciliation==="boolean" && [null,"RUNNING","SUCCEEDED","FAILED","UNKNOWN","STALE"].includes(row.attempt_state as string|null));
    return {...found,outbox:row.outbox,attempt_state:row.attempt_state,awaits_reconciliation:row.awaits_reconciliation};
  }
  check(keys(row,[...common,"updated_at","state","has_draft","has_gateway_receipt","request_sha256","configuration_sha256"]) &&
    ["STARTED","COMPLETE","FAILED","UNKNOWN"].includes(String(row.state)) && typeof row.has_gateway_receipt==="boolean" &&
    is(row.request_sha256,hash) && is(row.configuration_sha256,hash));
  return {...found,has_gateway_receipt:row.has_gateway_receipt};
}

/** 从两份分别读取的记录重建捕获摘要。共同身份、两库观察时间及操作起因均随摘要校验。 */
export function projectJobFollowup(source:Json,task:NativeReplayEvidenceReviewInput):Json {
  const {readback_sha256,...body}=source, attribution=body.attribution, services=body.services;
  check(keys(body,["schema_version","scope","status","probe_id","capability","witness_sha256","attribution","parent_readback_sha256",
    "job_ref","version_sha","candidate_sha","case","side","historical_observed_at","services","historical_pair_verdict","business_dispatched","coverage_updated","release_authorized"]) &&
    body.schema_version===1 && body.scope===jobFollowupScope && is(readback_sha256,hash) && digest(body)===readback_sha256 &&
    body.capability==="ORIGINAL_JOB_AND_GATEWAY_V1" && is(body.witness_sha256,hash) && body.probe_id===digest([body.capability,body.witness_sha256]) &&
    is(body.parent_readback_sha256,hash) && is(body.job_ref,/^job:[0-9a-f]{64}$/) && time(body.historical_observed_at) &&
    is(body.candidate_sha,git) && is(body.version_sha,git) && (body.side==="baseline" ? body.version_sha!==body.candidate_sha : body.side==="candidate" && body.version_sha===body.candidate_sha) &&
    ["late_usage","post_claim_usage"].includes(String(body.case)) && ["INCONCLUSIVE","COUNTEREXAMPLE"].includes(String(body.historical_pair_verdict)) &&
    [body.business_dispatched,body.coverage_updated,body.release_authorized].every(v=>v===false) &&
    isRecord(attribution) && keys(attribution,["origin","diagnostic_run_id","reading_receipt","accepted_response_sha256"]) && is(attribution.diagnostic_run_id,uuid) &&
    is(attribution.reading_receipt,/^read:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/) &&
    (attribution.origin==="ACCEPTED_AGENT_REQUEST" ? is(attribution.accepted_response_sha256,hash) :
      attribution.origin==="OPERATOR_INVESTIGATION" && (attribution.accepted_response_sha256===null || is(attribution.accepted_response_sha256,hash))) &&
    isRecord(services) && keys(services,followupServices));
  check(task.reviewed_policy.policy_id===jobFollowupProfile && task.obligation_id==="R6:ORIGINAL_JOB_RECONCILIATION" &&
    task.authorized_manifest.sha256===readback_sha256 && task.source_bundle_sha256===body.witness_sha256 &&
    task.historical_run_id===attribution.diagnostic_run_id && task.candidate_sha===body.candidate_sha &&
    followupServices.every(service=>task.materials.some(m=>m.kind===jobFollowupKinds[service] &&
      m.provenance.accepted_binding_sha256===body.witness_sha256 && m.provenance.subject_sha256===body.probe_id && m.provenance.evidence_sha256===readback_sha256)));
  const support=serviceFacts("support",services.support,String(body.historical_observed_at));
  const gateway=serviceFacts("gateway",services.gateway,String(body.historical_observed_at));
  const missing=[support,gateway].filter(s=>s.presence==="NO_OBSERVATION");
  check(body.status===(missing.length?"READ_BUDGET_EXHAUSTED":"OBSERVATIONS_CAPTURED") &&
    (!missing.length || missing.some(s=>s.attempts===2)));
  return {scope:jobFollowupScope,support,gateway,side:body.side,case:body.case,origin:attribution.origin,historical_observed_at:body.historical_observed_at,
    historical_pair_verdict:body.historical_pair_verdict};
}

/** 独立判读只约束已选材料能够支持的分类。不同可调查方向可以同时成立。 */
export function jobFollowupAssessment(facts:Json) {
  const support=facts.support as Json,gateway=facts.gateway as Json;
  const support_progress:JobFollowupAssessment["support_progress"]=support.presence!=="FOUND"?"UNOBSERVED":
    support.state==="DONE"?"DONE":support.state==="FAILED"?"FAILED":support.awaits_reconciliation?"AWAITING_RECONCILIATION":"IN_PROGRESS";
  const gateway_outcome:JobFollowupAssessment["gateway_outcome"]=gateway.presence!=="FOUND"?"UNOBSERVED":
    gateway.state==="COMPLETE"?"COMPLETE":gateway.state==="FAILED"?"FAILED":"UNCONFIRMED";
  const draft_visibility:JobFollowupAssessment["draft_visibility"]=support.presence!=="FOUND" || gateway.presence!=="FOUND"?"UNDETERMINED":
    support.has_draft?(gateway.has_draft?"BOTH":"SUPPORT_ONLY"):(gateway.has_draft?"GATEWAY_ONLY":"NEITHER");
  const next:JobFollowupAssessment["next_step"][]=[];
  if (support_progress==="UNOBSERVED" || gateway_outcome==="UNOBSERVED") next.push("OBTAIN_MISSING_OBSERVATION");
  if (support_progress==="FAILED" || gateway_outcome==="FAILED") next.push("INSPECT_RECORDED_FAILURE");
  if (support_progress==="AWAITING_RECONCILIATION" || gateway_outcome==="UNCONFIRMED" || support_progress==="IN_PROGRESS") next.push("TRACE_ORIGINAL_RECONCILIATION");
  if (support_progress==="DONE" || gateway_outcome==="COMPLETE" || support.has_draft===true || gateway.has_draft===true) next.push("INSPECT_DELIVERY");
  return {fields:{support_progress,gateway_outcome,draft_visibility},allowed_next:next};
}
export function jobFollowupSummary(facts:Json):string {
  const row=(service:Service)=>{const s=facts[service] as Json;return s.presence==="FOUND"?
    String(s.observed_at)+" 为 "+s.state+"，草稿"+(s.has_draft?"可见":"未见"):
    s.presence==="NOT_VISIBLE_IN_SCOPE"?String(s.observed_at)+" 的限定查询未见原记录":"缺少数据库观察回执";};
  return "客服库在 "+row("support")+"。Gateway 库在 "+row("gateway")+"。两项观察分别取时，原对照结论为 "+facts.historical_pair_verdict+"。";
}

/** 每个库有单独的 MCP 材料、问题及引用。共同的 probe 固定两个历史截面，先读客服时不会带出 Gateway 的正文。 */
export function buildJobFollowupTask(source:Json) {
  const {services,...header}=source, tenant="egap-local-native-replay", parent=String((source.attribution as Json).diagnostic_run_id);
  const candidate=String(source.candidate_sha), readback=String(source.readback_sha256), probe=String(source.probe_id);
  const target={tenant_id:tenant,historical_run_id:parent,experiment_id:"job-"+probe.slice(0,52),accepted_binding_sha256:String(source.witness_sha256),
    subject_sha256:probe,evidence_sha256:readback};
  const items=followupServices.map(service=>({item_id:service,kind:jobFollowupKinds[service],target,required:true,
    acceptance_criteria:[service==="support"?"用客服库原件核对原 Job、派发与草稿的可见状态。":"用 Gateway 原件核对同一次调用的状态、回执与草稿可见性。"]}));
  const materials=followupServices.map(service=>{
    const content=JSON.stringify({header,source:service,record:(services as Json)[service]}), hash=sha(content), ref="job-followup:"+service+":"+probe;
    return {kind:jobFollowupKinds[service],material_ref:ref,title:service==="support"?"客服库对原工单的后续读取":"Gateway 对原调用的后续读取",
      content,sha256:hash,provenance:{...target,candidate_sha:candidate,source_ref:ref,source_sha256:hash}};
  });
  const spec=digest({target,candidate,items});
  const task=parseNativeReplayEvidenceReviewInput({schema_version:2,task_mode:"EVIDENCE_REVIEW",scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",tenant_id:tenant,
    candidate_sha:candidate,historical_run_id:parent,request_id:"job-followup:"+spec,request_spec_revision:1,request_spec_sha256:spec,case_id:target.experiment_id,
    case_scope_revision:1,task_id:"interpret:"+probe,obligation_id:"R6:ORIGINAL_JOB_RECONCILIATION",source_bundle_id:parent,source_bundle_sha256:source.witness_sha256,
    goal:"原工单在两个服务各自观察时点处于什么状态？分别引用两份记录，选择仍有价值的只读调查。",
    reviewed_policy:{policy_id:jobFollowupProfile,policy_version:"1",sha256:sha(jobFollowupProfile)},
    authorized_manifest:{manifest_id:"original-job:"+probe,manifest_version:"1",sha256:readback},request_items:items,materials});
  projectJobFollowup(source,task);
  return task;
}
