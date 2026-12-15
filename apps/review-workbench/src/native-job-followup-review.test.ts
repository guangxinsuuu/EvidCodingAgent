import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {evidenceReviewDigest as digest,type EvidenceResponse} from "@egap/contracts";
import {buildJobFollowupTask,jobFollowupProfile,type Json} from "@egap/verify-runtime/review-inputs";
import {projectJobFollowupReview} from "./native-job-followup-review.js";
import type {GraphSnapshot} from "./native-replay-graph-reader.js";
import {reviewRunId} from "./native-replay-run-id.js";

function fixture() {
  const parent=randomUUID(), hash=digest(["local fixture"]),clause="ORIGINAL_JOB_AND_GATEWAY_V1";
  const row={presence:"FOUND",observed_at:"2026-12-10T01:00:00Z",updated_at:"2026-12-10T00:30:00Z",database_container_sha256:hash,query_sha256:hash};
  const attempt=[{status:"OBSERVED",sha256:hash}];
  const body={schema_version:1,scope:"LATER_READ_OF_ORIGINAL_JOB",status:"OBSERVATIONS_CAPTURED",probe_id:digest([clause,hash]),capability:clause,
    witness_sha256:hash,attribution:{origin:"OPERATOR_INVESTIGATION",diagnostic_run_id:parent,reading_receipt:"read:"+randomUUID(),accepted_response_sha256:null},
    parent_readback_sha256:hash,job_ref:"job:"+hash,version_sha:"b".repeat(40),candidate_sha:"c".repeat(40),case:"late_usage",side:"baseline",
    historical_observed_at:"2026-12-09T12:00:00Z",historical_pair_verdict:"INCONCLUSIVE",business_dispatched:false,coverage_updated:false,release_authorized:false,
    services:{support:{attempts:attempt,observation:{...row,source:"support",state:"DONE",has_draft:true,outbox:"DISPATCHED",attempt_state:"SUCCEEDED",awaits_reconciliation:false}},
      gateway:{attempts:attempt,observation:{...row,source:"gateway",state:"COMPLETE",has_draft:true,has_gateway_receipt:true,request_sha256:hash,configuration_sha256:hash}}}};
  const original={...body,readback_sha256:digest(body)},task=buildJobFollowupTask(original),id=reviewRunId(jobFollowupProfile,parent,body.probe_id);
  const receipts=task.materials.map(m=>({receipt_ref:"read:"+randomUUID(),material_ref:m.material_ref,start_line:1,end_line:1,transport:"MCP_JOB_FOLLOWUP",
    candidate_epoch:1,status:"COMPLETED",fragment_sha256:m.sha256,source_sha256:m.sha256,content:m.content}));
  const operation_id=randomUUID();
  const items=receipts.map((r,i)=>({item_id:task.request_items[i]!.item_id,proposed_disposition:"PROVIDED" as const,validated_disposition:"PROVIDED" as const,
    association_status:"BOUND" as const,semantic_acceptance:"NOT_EVALUATED" as const,unavailable_reason:null,remaining_gaps:[],explanation:"private note",
    evidence_refs:[r.material_ref],read_receipt_refs:[r.receipt_ref],supporting_locations:[{receipt_ref:r.receipt_ref,material_ref:r.material_ref,start_line:1,end_line:1}]}));
  const answer:Omit<EvidenceResponse,"response_sha256">={schema_version:2,response_id:randomUUID(),run_id:id,operation_id,historical_run_id:parent,tenant_id:task.tenant_id,
    candidate_sha:task.candidate_sha,case_id:task.case_id,case_scope_revision:1,task_id:task.task_id,request_id:task.request_id,request_spec_revision:1,
    request_spec_sha256:task.request_spec_sha256,source_bundle_id:task.source_bundle_id,source_bundle_sha256:task.source_bundle_sha256,obligation_id:task.obligation_id,
    status:"PROPOSED",qa_acceptance:"NOT_EVALUATED",items,summary:"private note"};
  const assessment={support_progress:"DONE",gateway_outcome:"COMPLETE",draft_visibility:"BOTH",next_step:"INSPECT_DELIVERY"};
  const graph:GraphSnapshot={run:{bundle:task,bundle_digest:digest(task),state:{run_id:id,status:"PLANNED",stop_reason:"EVIDENCE_RESPONSE_PROPOSED",read_receipts:receipts,
    reads_used:2,model_calls_used:3}},responses:[{operation_id,response:{...answer,response_sha256:digest(answer)},assessment}]};
  return {original,graph,id,assessment,receipts};
}

test("QA 只接收真正结算且引用两个不同服务的响应，摘要正确但引用或事务归属错配也拒绝",()=>{
  const {original,graph,id,assessment,receipts}=fixture(),view=projectJobFollowupReview(original,graph,id);
  assert.deepEqual(view.graph.assessment,assessment);
  assert.deepEqual(Object.values(view.graph.mcp_read_refs),receipts.map(r=>r.receipt_ref));
  assert.equal(view.qa_acceptance,"NOT_EVALUATED");assert.equal(view.final_eligible,false);
  assert.doesNotMatch(JSON.stringify(view),/private note|query_sha256|configuration_sha256/);
  const {response}=graph.responses[0]!;
  response.items[1]!.supporting_locations[0]!.receipt_ref=receipts[0]!.receipt_ref;
  response.items[1]!.read_receipt_refs=[receipts[0]!.receipt_ref];
  const {response_sha256:_old,...updated}=response;
  response.response_sha256=digest(updated);
  assert.throws(()=>projectJobFollowupReview(original,graph,id));
});

test("模型字段没有对应的已接收操作时只有原件可见，最后被拒字段还要与真实提案再次核对",()=>{
  const {original,graph,id}=fixture();graph.run.state.status="STOPPED";graph.run.state.stop_reason="NO_PROGRESS_LIMIT";graph.responses=[];
  const issue={path:"/payload/job_followup_assessment/draft_visibility",observed:"BOTH",proposed:"NEITHER"};
  const prior:Json={draft_visibility:"SUPPORT_ONLY"};
  graph.run.state.latest_feedback={error_code:"NATIVE_REPLAY_ASSESSMENT_MISMATCH",issues:[issue],rejected_action:{
    action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{job_followup_assessment:prior}}};
  assert.deepEqual(projectJobFollowupReview(original,graph,id).graph.disagreements,[]);
  prior.draft_visibility=issue.proposed;
  const view=projectJobFollowupReview(original,graph,id);
  assert.equal(view.graph.assessment,null);assert.deepEqual(view.graph.disagreements,[{field:"draft_visibility",proposed:"NEITHER",supported:["BOTH"]}]);
});
