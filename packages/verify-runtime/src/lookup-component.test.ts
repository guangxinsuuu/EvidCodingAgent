import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Ajv2020} from "ajv/dist/2020.js";
import {parseEvidenceDecisionProposal,type LookupComponentAssessment} from "@egap/contracts";
import {assessLookup,buildLookupTask,lookupControlProfile,lookupIssues,lookupRevisionSchema,lookupScope,projectLookup} from "./business-packs/saas-lookup-component.js";
import {buildEvidenceResponse,evidenceContext,evidenceModelSchema,evidenceProposalError,expandLookupAnswer,observedComponent} from "./evidence-profile.js";
import {evidenceFixture,evidenceProposal,evidenceState} from "./evidence-test-fixture.js";
import {digest,sha,type Json} from "./types.js";

function fixture(candidateAfter="J2",change?:(body:Json)=>void) {
  const row=(job:string)=>({returned_job:job,new_key_has_no_result:true,changed_fingerprint_conflicts:true});
  const process=(side:string,job:string)=>({side,process_status:"OBSERVED",receipt_sha256:sha(side),stages:{original_only:row("J1"),new_revision_present:row(job)}});
  const storage=(jobs:string[])=>({present_jobs:jobs,saved_key_job:"J1",saved_operation_job:"J1",outbox_rows:0,row_set_sha256:sha(jobs.join(","))});
  const obligation="R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION";
  const body:Json={status:"LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED",scope:lookupScope,trial_id:sha("trial"),parent_run_id:randomUUID(),
    parent_readback_sha256:sha("pair"),repair_subject_sha256:sha("repair"),baseline_sha:"b".repeat(40),candidate_sha:"a".repeat(40),
    plan_sha256:sha("plan"),original_result_sha256:sha("terminal"),requirement_ref:"R6",expected_job:"J1",full_product_reexecuted:false,
    business_dispatched:false,release_authorized:false,assertion:{id:obligation,obligation_ref:obligation,observation_field:"original_job_reused",operator:"EQUALS",
      expected_value:"true",authority_scope:"LOCAL_CALIBRATION",coverage_claim:"SCOPED_OBSERVATION_ONLY",policy_digest:sha("rule"),source_fragment_sha256:sha("fragment")},
    storage:{original_only:storage(["J1"]),new_revision_present:storage(["J1","J2"])},sides:{baseline:process("baseline","J1"),candidate:process("candidate",candidateAfter)}};
  change?.(body);
  const source={...body,readback_sha256:digest(body)},input=buildLookupTask(source),state=evidenceState(),material=input.materials[0]!;
  const receipt={receipt_ref:"read:"+randomUUID(),material_ref:material.material_ref,source_sha256:material.sha256,fragment_sha256:material.sha256,
    transport:"MCP_COMPONENT_RESULT",status:"COMPLETED",content:material.content,start_line:1,end_line:1,candidate_epoch:state.candidate_epoch};
  return {source,input,state,receipt};
}
const trueMismatch:LookupComponentAssessment={baseline_before:"J1",baseline_after:"J1",candidate_before:"J1",candidate_after:"J2",stored_after:"J1",controls:"HELD",conclusion:"LATER_REGRESSION"};

test("当前 epoch 的实际 MCP 回执解锁七个判断，门禁保留原提案并直接指出应回看的观察",()=>{
  const {input,state,receipt}=fixture();
  assert.equal(observedComponent(input,state),undefined);
  assert.ok(!(evidenceContext(input,state).allowed_actions as string[]).includes("PROPOSE_EVIDENCE_RESPONSE"));
  state.read_receipts=[receipt];
  const facts=observedComponent(input,state)!;
  assert.deepEqual(assessLookup(facts),trueMismatch);
  const context=evidenceContext(input,state);
  assert.equal(JSON.stringify(context).includes("LATER_REGRESSION"),false);
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...header}=evidenceProposal(input,state);
  const wire={...header,payload:{lookup_assessment:trueMismatch,receipt_ref:receipt.receipt_ref}};
  assert.equal(new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state))(wire),true);
  const expanded=expandLookupAnswer(wire,input,state);
  const p=parseEvidenceDecisionProposal({...expanded,schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref});
  assert.ok(p.action_kind==="PROPOSE_EVIDENCE_RESPONSE");
  assert.equal(evidenceProposalError(input,state,p),null);
  const res=buildEvidenceResponse(input,state,p,randomUUID());assert.equal(res.qa_acceptance,"NOT_EVALUATED");assert.match(res.summary,/LATER_REGRESSION/);
  const incorrect={...trueMismatch,candidate_after:"J1",conclusion:"PRESERVED_IN_COMPONENT"} as const;
  assert.equal(evidenceProposalError(input,state,{...p,payload:{...p.payload,lookup_assessment:incorrect}}),"LOOKUP_ASSESSMENT_MISMATCH");
  assert.deepEqual(lookupIssues(facts,incorrect).map(i=>i.path),["/payload/lookup_assessment/candidate_after","/payload/lookup_assessment/conclusion"]);
  assert.ok(lookupIssues(facts,incorrect).every(i=>i.consult && !("observed" in i)));
  assert.throws(()=>expandLookupAnswer({...wire,payload:{...wire.payload,receipt_ref:"read:foreign"}},input,state));
  assert.equal(evidenceProposalError(evidenceFixture(),state,p),"LOOKUP_ASSESSMENT_SCOPE_INVALID");
  state.read_receipts=[{...receipt,candidate_epoch:2}];assert.equal(observedComponent(input,state),undefined);
  state.read_receipts=[{...receipt,transport:"MCP_NATIVE_REPLAY_RESULT"}];assert.equal(observedComponent(input,state),undefined);
});

test("健康、缺失、负对照失败与基线异常各自保留，确实查无记录不会填成没有观察",()=>{
  for (const [role,wanted] of [["J1","PRESERVED_IN_COMPONENT"],["NO_ROW","LATER_REGRESSION"],["OTHER","LATER_REGRESSION"]]) {
    const {source,input}=fixture(role),assessment=assessLookup(projectLookup(source,input));assert.equal(assessment.conclusion,wanted);assert.equal(assessment.candidate_after,role);
  }
  const shape=(body:Json)=>body.sides as Record<"baseline"|"candidate",{process_status:string;stages:Record<string,Json>}>;
  const missing=fixture("J1",body=>{const c=shape(body).candidate;c.process_status="UNCONFIRMED";c.stages={};});
  const incomplete=assessLookup(projectLookup(missing.source,missing.input));assert.equal(incomplete.candidate_after,"UNOBSERVED");
  assert.equal(incomplete.controls,"UNOBSERVED");assert.equal(incomplete.conclusion,"INCONCLUSIVE");
  missing.state.read_receipts=[missing.receipt];
  const e=expandLookupAnswer({action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{lookup_assessment:incomplete,receipt_ref:missing.receipt.receipt_ref}},missing.input,missing.state);
  assert.deepEqual((e.payload as {items:{remaining_gaps:string[]}[]}).items[0]!.remaining_gaps,["candidate.process_observation"]);
  const failed=fixture("J1",body=>{shape(body).baseline.stages.original_only!.changed_fingerprint_conflicts=false;});
  assert.equal(assessLookup(projectLookup(failed.source,failed.input)).conclusion,"CONTROL_FAILED");
  const baseline=fixture("J2",body=>{shape(body).baseline.stages.new_revision_present!.returned_job="J2";});
  assert.equal(assessLookup(projectLookup(baseline.source,baseline.input)).conclusion,"BASELINE_UNSUITABLE");
});
test("登记拒绝候选替换、未知正文、判词注入及无效数据库基准",()=>{
  for (const mutate of [(v:Json)=>{v.release_authorized=true;},(v:Json)=>{v.component_verdict="PRESERVED";},(v:Json)=>{v.expected_job="J2";}])
    assert.throws(()=>fixture("J2",mutate));
  const {source,input}=fixture();assert.throws(()=>projectLookup({...source,candidate_sha:"c".repeat(40)},input));
});

test("新对照视图把探针布尔值还原为响应，修正只锁定同一回执下模型自己提交过的正确字段",()=>{
  const {source,state,receipt}=fixture();
  const input=buildLookupTask(source,lookupControlProfile),fresh=evidenceContext(input,state);
  assert.ok(!("observed_component" in fresh));assert.equal(JSON.stringify(fresh).includes("OPERATION_KEY_CONFLICT"),false);
  state.read_receipts=[receipt];
  const view=evidenceContext(input,state).observed_component as {observations:Json[];control_expectations:Json};
  assert.ok(view.observations.every(row=>row.changed_request_actual===view.control_expectations.changed_request_actual));
  assert.equal(JSON.stringify(view).includes("LATER_REGRESSION"),false);
  const prior={...trueMismatch,controls:"FAILED",conclusion:"BASELINE_UNSUITABLE"};
  const item={read_receipt_refs:[receipt.receipt_ref]};
  state.latest_feedback={error_code:"LOOKUP_ASSESSMENT_MISMATCH",rejected_action:{action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{lookup_assessment:prior,items:[item]}}};
  const schema=new Ajv2020({strict:true}).compile(evidenceModelSchema(input,state));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...header}=evidenceProposal(input,state);
  const wire=(assessment:Json)=>({...header,payload:{lookup_assessment:assessment,receipt_ref:receipt.receipt_ref}});
  assert.equal(schema(wire({...trueMismatch})),true);assert.equal(schema(wire({...trueMismatch,baseline_before:"OTHER"})),false);
  assert.equal(schema(wire({...trueMismatch,controls:"FAILED",conclusion:"CONTROL_FAILED"})),true);
  item.read_receipt_refs=["read:other"];
  const definition={type:"object",properties:{}};assert.equal(lookupRevisionSchema(definition,state.latest_feedback,observedComponent(input,state)!),definition);
});
