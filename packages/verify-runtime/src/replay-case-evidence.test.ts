import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import { nativeReplayObservationKind, parseNativeReplayEvidenceReviewInput, type ReplayCaseAssessment } from "@egap/contracts";
import { buildEvidenceResponse, evidenceModelSchema, evidenceProposalError, nativeReplayResponseIssues, observedNativeReplay } from "./evidence-profile.js";
import { evidenceFixture, evidenceProposal, evidenceState } from "./evidence-test-fixture.js";
import { nativeReplayPairIdentity } from "./business-packs/saas-native-replay-evidence.js";
import { replayCaseFollowup, replayCaseScope } from "./business-packs/saas-replay-case-evidence.js";
import { contextView } from "./context.js";
import { digest, sha, type Json } from "./types.js";

const correct: ReplayCaseAssessment = {
  late_usage:{baseline_before:"UNOBSERVED",baseline_after:"UNOBSERVED",candidate_before:"J1",candidate_after:"J2",comparison:"INCONCLUSIVE"},
  post_claim_usage:{baseline_before:"J1",baseline_after:"J1",candidate_before:"OTHER_CASE_J2",candidate_after:"OTHER_CASE_J2",comparison:"COUNTEREXAMPLE"},
};

/** 故意在两组工况放入不同义务，以检出“缺一个观察就抹掉整轮反例”或“把未知转成失败”。 */
function scenario(change?: (source: Json, missing: Json) => void) {
  const bundle = evidenceFixture(), state = evidenceState(), parent = randomUUID(), cases = ["late_usage","post_claim_usage"];
  const row = (name:string, fields:Json = {}):Json => ({case:name,early_job_role:"J1",observed_job_role:"J1",before_reevaluation:true,
    after_reevaluation:true,status:"SCOPED_PRESERVED",gaps:[],failed_checks:[],receipt_set_sha256:sha(name),...fields});
  const missing = row(cases[0]!,{status:"INCOMPLETE",gaps:["observe.j1"],before_reevaluation:null,after_reevaluation:null,
    early_job_role:null,observed_job_role:null});
  const side = (commit: string, marker:string, rows:Json[]) => ({commit,tree:marker.repeat(40),observations:rows,originals_sha256:digest(rows),
    recorded_executor_sha256:sha("executor"),scenario_specs_sha256:sha("fixtures"),trial_id:"r6-replay-"+marker.repeat(24)});
  const b = side("b".repeat(40),"d",[missing,row(cases[1]!)]);
  const c = side(bundle.candidate_sha,"e",[row(cases[0]!,{status:"SCOPED_COUNTEREXAMPLE",observed_job_role:"J2",after_reevaluation:false,
    failed_checks:["ordinary_retries_reuse_original_job"]}),row(cases[1]!,{status:"SCOPED_COUNTEREXAMPLE",early_job_role:"OTHER_CASE_J2",
    observed_job_role:"OTHER_CASE_J2",before_reevaluation:false,after_reevaluation:false,
    failed_checks:["early_retry_reuses_original_job","ordinary_retries_reuse_original_job"]})]);
  const source:Json = {schema_version:1,scope:replayCaseScope,status:"SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS",run_id:parent,
    baseline_sha:b.commit,candidate_sha:c.commit,sides:{baseline:b,candidate:c},case_verdicts:{late_usage:"INCONCLUSIVE",post_claim_usage:"COUNTEREXAMPLE"},
    accepted_plan_binding_sha256:sha("plan"),repair_subject_sha256:bundle.source_bundle_sha256,repair_input:{commit:"c".repeat(40),tree:"f".repeat(40)},
    source_finding:"replay-finding:"+sha("source"),source_approval_sha256:sha("owner"),original_comparison_sha256:sha("original"),
    execution_permission_now:"REVOKED",execution_permit_id:randomUUID(),execution_permit_binding_sha256:sha("new permit"),
    current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  change?.(source,missing);
  b.originals_sha256 = digest(b.observations);
  const readback = digest(source), content = JSON.stringify({...source,readback_sha256:readback}), hash = sha(content);
  const target = {tenant_id:bundle.tenant_id,historical_run_id:parent,...nativeReplayPairIdentity(b,c,bundle.source_bundle_sha256),
    evidence_sha256:readback,accepted_binding_sha256:source.accepted_plan_binding_sha256};
  const material = {material_ref:"native:source",kind:nativeReplayObservationKind,title:"测试原件",content,sha256:hash,
    provenance:{...target,candidate_sha:bundle.candidate_sha,source_ref:"native:source",source_sha256:hash}};
  const input = parseNativeReplayEvidenceReviewInput({...bundle,scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",historical_run_id:parent,
    source_bundle_id:parent,authorized_manifest:{...bundle.authorized_manifest,sha256:readback},materials:[material],
    request_items:[{...bundle.request_items[0]!,target,kind:nativeReplayObservationKind}]});
  state.read_receipts = [{material_ref:material.material_ref,receipt_ref:"read:case",transport:"MCP_NATIVE_REPLAY_RESULT",status:"COMPLETED",
    candidate_epoch:1,start_line:1,end_line:1,fragment_sha256:hash,source_sha256:hash,content}];
  return {input,state};
}

test("同一 MCP 原件允许局部反例与未定共存，修订必须保留归属、缺项及引用",()=>{
  const {input,state} = scenario();
  const proposal = evidenceProposal(input,state), item=proposal.payload.items[0]!;
  proposal.payload.replay_case_assessment = structuredClone(correct);
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  assert.equal(nativeReplayResponseIssues(input,state,proposal).length,2);
  item.proposed_disposition="PARTIAL"; item.remaining_gaps=["late_usage.baseline"];
  assert.equal(evidenceProposalError(input,state,proposal),null);
  const validate = new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...body} = proposal;
  assert.equal(validate(body),true);
  proposal.payload.replay_case_assessment.post_claim_usage.candidate_before="J2";
  assert.deepEqual(nativeReplayResponseIssues(input,state,proposal),[{path:"/payload/replay_case_assessment/post_claim_usage/candidate_before",
    observed:"OTHER_CASE_J2",proposed:"J2"}]);
  proposal.payload.replay_case_assessment.post_claim_usage.candidate_before="OTHER_CASE_J2";
  const response=buildEvidenceResponse(input,state,proposal,"case-operation");
  assert.equal(response.items[0]?.validated_disposition,"PARTIAL");
  assert.match(response.summary,/未取得观察/); assert.match(response.summary,/另一测试工单的 J2/);
  state.read_receipts[0]!.transport="MCP_COMPONENT_RESULT";
  assert.equal(observedNativeReplay(input,state),undefined);
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_COMPARISON_NOT_READ");
});

test("即使重新计算所有外层摘要，错报工况、未知伪作观察、扩大权限仍拒绝",()=>{
  for (const change of [(s:Json)=>{(s.case_verdicts as Json).late_usage="COUNTEREXAMPLE";},
    (_:Json,row:Json)=>{row.early_job_role="J1";}, (_:Json,row:Json)=>{row.gaps=[];},
    (s:Json)=>{s.github_approval={};},(s:Json)=>{s.repair_input={commit:s.candidate_sha,tree:"a".repeat(40)};},
    (s:Json)=>{s.execution_permission_now="ACTIVE";},(s:Json)=>{s.current_candidate_coverage=["R6"];}]) {
    const {input,state}=scenario(change);
    assert.equal(observedNativeReplay(input,state),undefined);
  }
});

test("每项都已取得时，反例仍属于完整材料；请求外缺项不能通过生成协议或 Runtime",()=>{
  const {input,state}=scenario((source,missing)=>{
    Object.assign(missing,{status:"SCOPED_PRESERVED",gaps:[],before_reevaluation:true,after_reevaluation:true,early_job_role:"J1",observed_job_role:"J1"});
    (source.case_verdicts as Json).late_usage="COUNTEREXAMPLE";
  });
  const proposal=evidenceProposal(input,state), item=proposal.payload.items[0]!;
  proposal.payload.replay_case_assessment={...correct,late_usage:{...correct.late_usage,baseline_before:"J1",baseline_after:"J1",comparison:"COUNTEREXAMPLE"}};
  const check=new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...wire}=proposal;
  assert.equal(evidenceProposalError(input,state,proposal),null);
  assert.equal(check(wire),true);
  item.proposed_disposition="PARTIAL"; item.remaining_gaps=["additional analysis requested"];
  assert.equal(check(wire),false);
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  assert.deepEqual(nativeReplayResponseIssues(input,state,proposal).map(row=>row.path),["/payload/items/0/proposed_disposition","/payload/items/0/remaining_gaps"]);
});

test("复核按工况并排给出原件；修订枚举只剔除已反驳值，仍由门禁判定其他答案",()=>{
  const original=scenario(), state=original.state;
  const input=parseNativeReplayEvidenceReviewInput({...original.input,reviewed_policy:{...original.input.reviewed_policy,policy_id:replayCaseFollowup}});
  const proposal=evidenceProposal(input,state), item=proposal.payload.items[0]!;
  item.proposed_disposition="PARTIAL"; item.remaining_gaps=["late_usage.baseline"];
  proposal.payload.replay_case_assessment=structuredClone(correct);
  proposal.payload.replay_case_assessment.post_claim_usage.candidate_before="UNOBSERVED";
  state.latest_feedback={error_code:"NATIVE_REPLAY_ASSESSMENT_MISMATCH",status:"REJECTED",
    issues:nativeReplayResponseIssues(input,state,proposal),rejected_action:{action_kind:"PROPOSE_EVIDENCE_RESPONSE",
      payload:{replay_case_assessment:structuredClone(proposal.payload.replay_case_assessment),summary:"old-whole-proposal"}}};
  const context=contextView(input,state);
  assert.doesNotMatch(JSON.stringify(context),/old-whole-proposal/);
  assert.match(JSON.stringify(context.observed_native_replay),/"case_rows"/);
  const schema=new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...body}=proposal;
  assert.equal(schema(body),false);
  proposal.payload.replay_case_assessment.post_claim_usage.candidate_before="OTHER_CASE_J1";
  assert.equal(schema(body),true);
  assert.equal(evidenceProposalError(input,state,proposal),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  proposal.payload.replay_case_assessment.post_claim_usage.candidate_before="OTHER_CASE_J2";
  assert.equal(schema(body),true);
  assert.equal(evidenceProposalError(input,state,proposal),null);
  proposal.payload.replay_case_assessment.late_usage.comparison="COUNTEREXAMPLE";
  assert.equal(schema(body),false,"修订不能把原来正确的另一工况改坏");
});
