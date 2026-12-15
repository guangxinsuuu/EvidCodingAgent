import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {evidenceReviewDigest as digest,type EvidenceResponse} from "@egap/contracts";
import {assessLookup,buildLookupTask,lookupProfile,projectLookup,type Json} from "@egap/verify-runtime/review-inputs";
import {projectLookupReview} from "./lookup-component-review.js";
import {reviewRunId} from "./native-replay-run-id.js";
import type {GraphSnapshot} from "./native-replay-graph-reader.js";

function fixture(){
  const parent=randomUUID(),c="a".repeat(40),obligation="R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION",cell=(job:string)=>({returned_job:job,new_key_has_no_result:true,changed_fingerprint_conflicts:true});
  const side=(name:string,after:string)=>({side:name,process_status:"OBSERVED",receipt_sha256:digest(name),stages:{original_only:cell("J1"),new_revision_present:cell(after)}});
  const table=(present_jobs:string[])=>({saved_key_job:"J1",saved_operation_job:"J1",outbox_rows:0,present_jobs,row_set_sha256:digest(present_jobs)});
  const body={status:"LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED",scope:"ISOLATED_SYNTHETIC_POSTGRES_COMPONENT",parent_run_id:parent,trial_id:digest("trial"),
    parent_readback_sha256:digest("parent"),repair_subject_sha256:digest("subject"),plan_sha256:digest("plan"),original_result_sha256:digest("result"),baseline_sha:"b".repeat(40),
    candidate_sha:c,requirement_ref:"R6",expected_job:"J1",assertion:{id:obligation,obligation_ref:obligation,operator:"EQUALS",expected_value:"true",observation_field:"original_job_reused",
      authority_scope:"LOCAL_CALIBRATION",coverage_claim:"SCOPED_OBSERVATION_ONLY",policy_digest:digest("p"),source_fragment_sha256:digest("s")},
    full_product_reexecuted:false,business_dispatched:false,release_authorized:false,sides:{baseline:side("baseline","J1"),candidate:side("candidate","J2")},
    storage:{original_only:table(["J1"]),new_revision_present:table(["J1","J2"])}};
  const original={...body,readback_sha256:digest(body)},task=buildLookupTask(original),id=reviewRunId(lookupProfile,parent,body.trial_id),m=task.materials[0]!,
    assessment=assessLookup(projectLookup(original,task)),ref="read:"+randomUUID(),operation=randomUUID();
  const receipt={material_ref:m.material_ref,receipt_ref:ref,start_line:1,end_line:1,status:"COMPLETED",transport:"MCP_COMPONENT_RESULT",candidate_epoch:1,
    content:m.content,fragment_sha256:m.sha256,source_sha256:m.sha256};
  const item={item_id:task.request_items[0]!.item_id,proposed_disposition:"PROVIDED",validated_disposition:"PROVIDED",evidence_refs:[m.material_ref],
    read_receipt_refs:[ref],supporting_locations:[{material_ref:m.material_ref,receipt_ref:ref,start_line:1,end_line:1}],association_status:"BOUND",
    semantic_acceptance:"NOT_EVALUATED",explanation:"private model annotation",remaining_gaps:[],unavailable_reason:null} as const;
  const answer={schema_version:2,response_id:randomUUID(),run_id:id,operation_id:operation,historical_run_id:parent,candidate_sha:c,tenant_id:task.tenant_id,
    request_id:task.request_id,request_spec_revision:1,request_spec_sha256:task.request_spec_sha256,task_id:task.task_id,obligation_id:obligation,case_id:task.case_id,
    case_scope_revision:1,source_bundle_id:parent,source_bundle_sha256:task.source_bundle_sha256,status:"PROPOSED",qa_acceptance:"NOT_EVALUATED",
    items:[item],summary:"private model annotation"};
  const graph:GraphSnapshot={run:{bundle:task,bundle_digest:digest(task),state:{run_id:id,status:"PLANNED",stop_reason:"EVIDENCE_RESPONSE_PROPOSED",
    reads_used:1,model_calls_used:2,read_receipts:[receipt]}},responses:[{operation_id:operation,response:{...answer,response_sha256:digest(answer)} as unknown as EvidenceResponse,assessment}]};
  return {original,graph,id,ref,assessment};
}
test("QA 四格比较只显示已核对的结构化判断；成功操作须同时绑定候选、回执和语义",()=>{
  const {original,graph,id,assessment}=fixture(),v=projectLookupReview(original,graph,id,lookupProfile);
  assert.equal(v.cells.length,4);assert.deepEqual(v.graph.verified_assessment,assessment);assert.equal(v.final_eligible,false);
  assert.doesNotMatch(JSON.stringify(v),/private model annotation|process_stdout|stage-table/);
  graph.responses[0]!.assessment={...assessment,controls:"FAILED"};assert.throws(()=>projectLookupReview(original,graph,id,lookupProfile));
  graph.responses[0]!.assessment=assessment;(graph.run.state.read_receipts as Json[])[0]!.transport="MCP_NATIVE_REPLAY_RESULT";
  assert.throws(()=>projectLookupReview(original,graph,id,lookupProfile));
});
test("被拒提案只显示引用同一真实读取的白名单分歧；源独立结论与 QA 权限保留",()=>{
  const {original,graph,id,ref,assessment}=fixture();graph.responses=[];
  graph.run.state.status="STOPPED";graph.run.state.stop_reason="NO_PROGRESS_LIMIT";
  const item={read_receipt_refs:[ref]},proposed={...assessment,controls:"FAILED",conclusion:"unregistered free text"};
  graph.run.state.latest_feedback={error_code:"LOOKUP_ASSESSMENT_MISMATCH",rejected_action:{action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{lookup_assessment:proposed,items:[item]}},
    issues:Object.entries(proposed).map(([field,value])=>({path:"/payload/lookup_assessment/"+field,proposed:value}))};
  const v=projectLookupReview(original,graph,id,lookupProfile);assert.equal(v.graph.verified_assessment,null);
  assert.deepEqual(v.graph.disagreements,[{field:"controls",proposed:"FAILED",supported:"HELD"}]);assert.equal(v.release_authorized,false);
  item.read_receipt_refs=["read:"+randomUUID()];assert.deepEqual(projectLookupReview(original,graph,id,lookupProfile).graph.disagreements,[]);
});
