import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { nativeJobGapKind,nativeReplayObservationKind,parseNativeReplayEvidenceReviewInput, type ReplayJobGapAssessment } from "@egap/contracts";
import { jobGapProfile,jobGapScope,projectReplayJobGap,replayJobGapSubject } from "./business-packs/saas-replay-job-gap.js";
import { evidenceModelSchema,evidenceProposalError,nativeReplayResponseIssues,observedNativeReplay } from "./evidence-profile.js";
import { evidenceFixture,evidenceProposal,evidenceState } from "./evidence-test-fixture.js";
import { digest,sha,type Json } from "./types.js";

function original(change?:(source:Json)=>void) {
  const base=evidenceFixture(), parent=randomUUID(), b="b".repeat(40);
  const body:Json={schema_version:1,scope:jobGapScope,run_id:parent,permit_id:randomUUID(),parent_readback_sha256:base.source_bundle_sha256,
    repair_subject_sha256:sha("subject"),side:"baseline",case:"late_usage",baseline_sha:b,candidate_sha:base.candidate_sha,
    accepted_plan_binding_sha256:sha("plan"),experiment_id:"gap-original-b",version_sha:b,gap_ref:"late_usage.baseline",stage:"observe.j1",attempts:2,
    admission_receipt_sha256:sha("http"),observation_receipt_sha256:sha("observation"),job_ref:"job:"+sha("job"),observed_at:"2026-01-11T15:21:40Z",
    case_scope_sha256:sha("tenant and ticket"),job_state:"PROCESSING",wait_status:"WAITING",model_record_http_status:200,
    model_outlet:{state:"UNKNOWN",upstream_http_status:200,request_sha256:sha("request"),response_sha256:sha("reply"),before_identity:"MATCHED",
      after_identity:"UNOBSERVED",recorded_transport_error:"NAME_RESOLUTION"},paired_verdict:"INCONCLUSIVE",coverage_updated:false,release_authorized:false};
  change?.(body);
  const witness=digest(body), source={...body,witness_sha256:witness},content=JSON.stringify(source),hash=sha(content),ref="native:job-gap";
  const target={tenant_id:base.tenant_id,historical_run_id:parent,experiment_id:body.experiment_id,
    accepted_binding_sha256:body.accepted_plan_binding_sha256,subject_sha256:replayJobGapSubject(source),evidence_sha256:witness};
  const material={material_ref:ref,kind:nativeJobGapKind,content,title:"Recorded job gap",sha256:hash,
    provenance:{...target,candidate_sha:base.candidate_sha,source_ref:ref,source_sha256:hash}};
  const input=parseNativeReplayEvidenceReviewInput({...base,scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",historical_run_id:parent,source_bundle_id:parent,
    obligation_id:"R6:WAITING_FIRST_JOB",reviewed_policy:{policy_id:jobGapProfile,policy_version:"1",sha256:sha(jobGapProfile)},
    authorized_manifest:{manifest_id:ref,manifest_version:"1",sha256:witness},materials:[material],request_items:[{...base.request_items[0],kind:nativeJobGapKind,target}]});
  const state=evidenceState();
  state.read_receipts=[{receipt_ref:"read:"+randomUUID(),material_ref:ref,transport:"MCP_NATIVE_JOB_GAP",status:"COMPLETED",start_line:1,end_line:1,
    fragment_sha256:hash,source_sha256:hash,content,candidate_epoch:1}];
  return {input,state,source};
}

test("等待调查只接受本 Run 专用读回执；200 有正文且身份未核验时仍为未确认",()=>{
  const {input,state}=original();
  const proposal=evidenceProposal(input,state);
  const correct:ReplayJobGapAssessment={reply_bytes:"RECORDED",after_identity:"UNOBSERVED",model_result:"UNCONFIRMED",next_read:"ORIGINAL_JOB_AND_GATEWAY"};
  proposal.payload.replay_job_gap_assessment=correct;
  assert.ok(observedNativeReplay(input,state));
  assert.equal(evidenceProposalError(input,state,proposal),null);
  const schema=new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...wire}=proposal;
  assert.equal(schema(wire),true);
  proposal.payload.replay_job_gap_assessment={...correct,model_result:"CONFIRMED"};
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  assert.deepEqual(nativeReplayResponseIssues(input,state,proposal),[{path:"/payload/replay_job_gap_assessment/model_result",observed:"UNCONFIRMED",proposed:"CONFIRMED"}]);
  state.read_receipts[0]!.transport="MCP_NATIVE_REPLAY_RESULT";
  assert.equal(observedNativeReplay(input,state),undefined);
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_COMPARISON_NOT_READ");
});

test("等待调查拒绝替换版本、扩充原件字段、空身份伪作成功与将调查材料混入成对比较",()=>{
  for(const change of [(s:Json)=>{s.version_sha=s.candidate_sha;},(s:Json)=>{s.release_authorized=true;},(s:Json)=>{s.raw_model_text="unexpected";},
    (s:Json)=>{(s.model_outlet as Json).state="COMPLETE";},(s:Json)=>{s.paired_verdict="PRESERVED";}]) {
    const {source,input}=original(change);
    assert.equal(projectReplayJobGap(source,input),undefined);
  }
  const {input}=original();
  assert.throws(()=>parseNativeReplayEvidenceReviewInput({...input,request_items:[{...input.request_items[0],kind:nativeReplayObservationKind}]}));
});

test("出口没有登记回执时仍能陈述缺口，下一探针保留原操作身份",()=>{
  const {input,state}=original(s=>{s.model_record_http_status=404;s.model_outlet=null;});
  const p=evidenceProposal(input,state);
  p.payload.replay_job_gap_assessment={reply_bytes:"UNOBSERVED",after_identity:"UNOBSERVED",model_result:"UNOBSERVED",next_read:"REGISTERED_MODEL_OUTLET"};
  assert.equal(evidenceProposalError(input,state,p),null);
});
