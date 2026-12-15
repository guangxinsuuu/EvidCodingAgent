import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Ajv2020} from "ajv/dist/2020.js";
import {parseEvidenceDecisionProposal,parseNativeReplayEvidenceReviewInput} from "@egap/contracts";
import {buildJobFollowupTask,jobFollowupAssessment,jobFollowupScope,projectJobFollowup} from "./business-packs/saas-job-followup.js";
import {evidenceContext,evidenceModelSchema,evidenceProposalError,expandJobFollowupAnswer,nativeReplayResponseIssues,observedNativeReplay} from "./evidence-profile.js";
import {evidenceState} from "./evidence-test-fixture.js";
import {digest,sha,type Json} from "./types.js";

function original(change?:(support:Json,gateway:Json,header:Json)=>void) {
  const common={presence:"FOUND",observed_at:"2026-12-15T20:50:33.120Z",updated_at:"2026-12-15T20:00:24Z",has_draft:false,
    database_container_sha256:sha("container"),query_sha256:sha("query")};
  const support:Json={...common,source:"support",state:"PROCESSING",awaits_reconciliation:true,attempt_state:"UNKNOWN",outbox:"DISPATCHED"};
  const gateway:Json={...common,source:"gateway",state:"UNKNOWN",has_gateway_receipt:false,request_sha256:sha("request"),configuration_sha256:sha("gateway config")};
  const witness=sha("original job"), capability="ORIGINAL_JOB_AND_GATEWAY_V1";
  const header:Json={schema_version:1,scope:jobFollowupScope,status:"OBSERVATIONS_CAPTURED",probe_id:digest([capability,witness]),capability,witness_sha256:witness,
    attribution:{origin:"OPERATOR_INVESTIGATION",diagnostic_run_id:randomUUID(),reading_receipt:"read:"+randomUUID(),accepted_response_sha256:null},
    parent_readback_sha256:sha("pair"),job_ref:"job:"+sha("scoped job"),version_sha:"a".repeat(40),candidate_sha:"c".repeat(40),side:"baseline",case:"late_usage",
    historical_observed_at:"2026-12-15T19:20:23Z",historical_pair_verdict:"INCONCLUSIVE",business_dispatched:false,coverage_updated:false,release_authorized:false};
  const make=(observation:Json):Json=>({observation,attempts:[{status:"OBSERVED",sha256:sha("registered read")}]});
  const a=make(support),b=make(gateway);change?.(a,b,header);
  const body={...header,services:{support:a,gateway:b}};
  return {...body,readback_sha256:digest(body)};
}
function setup(source=original()) {
  const bundle=buildJobFollowupTask(source),state=evidenceState();
  const reads=bundle.materials.map(m=>({receipt_ref:"read:"+randomUUID(),material_ref:m.material_ref,source_sha256:m.sha256,fragment_sha256:m.sha256,
    content:m.content,transport:"MCP_JOB_FOLLOWUP",candidate_epoch:1,start_line:1,end_line:1,status:"COMPLETED"}));
  const fields={support_progress:"AWAITING_RECONCILIATION",gateway_outcome:"UNCONFIRMED",draft_visibility:"NEITHER",next_step:"TRACE_ORIGINAL_RECONCILIATION"};
  const answer={action_kind:"PROPOSE_EVIDENCE_RESPONSE",unresolved_questions:["Which original reconciliation is still pending?"],
    expected_information:"Scoped job and gateway status.",rationale:"Both sources are bound to the original job.",
    payload:{job_followup_assessment:fields,service_citations:{support:{receipt_ref:reads[0]!.receipt_ref,disposition:"PROVIDED"},
      gateway:{receipt_ref:reads[1]!.receipt_ref,disposition:"PROVIDED"}}}};
  const proposal=()=>parseEvidenceDecisionProposal({...expandJobFollowupAnswer(answer,bundle,state),schema_version:2,proposal_id:randomUUID(),
    based_on_decision_revision:1,candidate_epoch:1,context_view_ref:"context:test"});
  return {bundle,state,reads,fields,answer,proposal};
}

test("两份工单材料可按任意顺序读取；一张回执不披露另一服务的正文，也不足以提交",()=>{
  const {bundle,state,reads,answer,proposal}=setup();
  const before=evidenceContext(bundle,state);
  assert.deepEqual(before.allowed_actions,["READ","CLARIFY","STOP"]);
  assert.doesNotMatch(JSON.stringify(before),/has_gateway_receipt|awaits_reconciliation/);
  state.read_receipts=[reads[1]!];state.reads_used=1;
  assert.equal(observedNativeReplay(bundle,state),undefined);
  assert.doesNotMatch(JSON.stringify(evidenceContext(bundle,state)),/awaits_reconciliation/);
  assert.throws(proposal);
  state.read_receipts.push(reads[0]!);state.reads_used=2;
  assert.equal(new Ajv2020({strict:true}).compile(evidenceModelSchema(bundle,state))(answer),true);
  assert.equal(evidenceProposalError(bundle,state,proposal()),null);
  assert.equal((observedNativeReplay(bundle,state)?.gateway as Json).state,"UNKNOWN");
  answer.payload.service_citations.support.receipt_ref=reads[1]!.receipt_ref;
  assert.throws(proposal);
});

test("错 epoch、错工具、错服务字节和重复来源不能替代第二次 MCP；观察无法授予覆盖",()=>{
  for(const change of [(r:Json)=>{r.candidate_epoch=2;},(r:Json)=>{r.transport="MCP_NATIVE_JOB_GAP";},(r:Json)=>{r.content="{}";r.fragment_sha256=sha("{}");}]) {
    const {bundle,state,reads}=setup();
    state.read_receipts=structuredClone(reads);change(state.read_receipts[1]!);
    assert.equal(observedNativeReplay(bundle,state),undefined);
  }
  const {bundle}=setup();
  assert.throws(()=>parseNativeReplayEvidenceReviewInput({...bundle,materials:[bundle.materials[0],bundle.materials[0]]}));
  assert.throws(()=>buildJobFollowupTask(original((_a,_b,h)=>{h.release_authorized=true;})));
  assert.throws(()=>buildJobFollowupTask(original((_a,_b,h)=>{(h.attribution as Json).origin="ACCEPTED_AGENT_REQUEST";})));
  assert.throws(()=>buildJobFollowupTask(original((a)=>{(a.observation as Json).observed_at="2026-12-12T00:00:00Z";})));
});

test("独立门禁拒绝把 UNKNOWN 或已派发误作交付；两个来源的真实时点各自保留",()=>{
  const {bundle,state,reads,fields,proposal}=setup();
  state.read_receipts=reads;
  fields.draft_visibility="BOTH";fields.gateway_outcome="COMPLETE";fields.next_step="INSPECT_DELIVERY";
  const p=proposal();
  assert.equal(evidenceProposalError(bundle,state,p),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  assert.deepEqual(nativeReplayResponseIssues(bundle,state,p).map(i=>i.path),["/payload/job_followup_assessment/gateway_outcome",
    "/payload/job_followup_assessment/draft_visibility","/payload/job_followup_assessment/next_step"]);
  const issues=nativeReplayResponseIssues(bundle,state,p);
  state.latest_feedback={status:"REJECTED",error_code:"NATIVE_REPLAY_ASSESSMENT_MISMATCH",issues,correction:"Inspect the disputed fields.",rejected_action:p};
  const visible=evidenceContext(bundle,state).latest_feedback as Json;
  assert.deepEqual(visible.issues,issues);
  assert.equal(visible.rejected_action,undefined);
});

test("未见行和读取耗尽有不同材料处置，已经完成的另一服务保留自己可支持的后续调查",()=>{
  const absent=original((a,b)=>{
    a.observation={source:"support",presence:"NOT_VISIBLE_IN_SCOPE",observed_at:"2026-12-15T21:00:00Z",query_sha256:sha("sql"),database_container_sha256:sha("id")};
    Object.assign(b.observation as Json,{state:"COMPLETE",has_gateway_receipt:true,has_draft:true});
  });
  const facts=projectJobFollowup(absent,buildJobFollowupTask(absent)),expected=jobFollowupAssessment(facts);
  assert.deepEqual(expected.fields,{support_progress:"UNOBSERVED",gateway_outcome:"COMPLETE",draft_visibility:"UNDETERMINED"});
  assert.deepEqual(expected.allowed_next,["OBTAIN_MISSING_OBSERVATION","INSPECT_DELIVERY"]);
  const {bundle,state,reads,fields,answer,proposal}=setup(original((a,_b,h)=>{
    h.status="READ_BUDGET_EXHAUSTED";a.observation=null;a.attempts=Array.from({length:2},()=>({status:"UNAVAILABLE",error_code:"DB_UNAVAILABLE",sha256:sha("error")}));
  }));
  state.read_receipts=reads;
  Object.assign(fields,{support_progress:"UNOBSERVED",draft_visibility:"UNDETERMINED",next_step:"OBTAIN_MISSING_OBSERVATION"});
  assert.equal(evidenceProposalError(bundle,state,proposal()),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  answer.payload.service_citations.support.disposition="PARTIAL";
  assert.equal(evidenceProposalError(bundle,state,proposal()),null);
});
