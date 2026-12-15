import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {test} from "node:test";
import {evidenceReviewDigest as digest,type EvidenceResponse} from "@egap/contracts";
import {type Json} from "@egap/verify-runtime/review-inputs";
import {buildJobGapTask} from "./native-replay-job-gap-source.js";
import {projectJobGapReview} from "./native-replay-job-gap-review.js";
import {jobGapRunId} from "./native-replay-run-id.js";
import type {GraphSnapshot} from "./native-replay-graph-reader.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";

function fixture() {
  const parent=randomUUID(), basis=digest(["qa-fixture"]);
  const data={schema_version:1,scope:"SEALED_JOB_GAP_AT_ORIGINAL_OBSERVATION",run_id:parent,permit_id:randomUUID(),
    parent_readback_sha256:basis,repair_subject_sha256:digest(["repair"]),baseline_sha:"b".repeat(40),candidate_sha:"c".repeat(40),
    side:"baseline",case:"late_usage",stage:"observe.j1",gap_ref:"late_usage.baseline",version_sha:"b".repeat(40),
    experiment_id:"owned-job-investigation",accepted_plan_binding_sha256:digest(["plan"]),attempts:2,
    admission_receipt_sha256:digest(["admission"]),observation_receipt_sha256:digest(["observation"]),job_ref:"job:"+digest(["job"]),
    observed_at:"2026-01-02T03:04:05Z",case_scope_sha256:digest(["case"]),job_state:"PROCESSING",wait_status:"WAITING",
    model_outlet:{state:"UNKNOWN",upstream_http_status:200,request_sha256:digest(["request"]),response_sha256:digest(["reply"]),
      before_identity:"MATCHED",after_identity:"UNOBSERVED",recorded_transport_error:"NAME_RESOLUTION"},model_record_http_status:200,
    paired_verdict:"INCONCLUSIVE",coverage_updated:false,release_authorized:false};
  const original={...data,witness_sha256:digest(data)}, task=buildJobGapTask(original);
  const id=jobGapRunId(parent,basis,data.side,data.case), material=task.materials[0]!, receipt_ref="read:"+randomUUID();
  const location={material_ref:material.material_ref,receipt_ref,start_line:1,end_line:1};
  const receipt={...location,status:"COMPLETED",candidate_epoch:1,transport:"MCP_NATIVE_JOB_GAP",source_sha256:material.sha256,
    fragment_sha256:material.sha256,content:material.content};
  const graph:GraphSnapshot={run:{bundle:task,bundle_digest:digest(task),state:{run_id:id,model_calls_used:3,reads_used:1,
    read_receipts:[receipt],status:"STOPPED",stop_reason:"NO_PROGRESS_LIMIT",latest_feedback:{error_code:"NATIVE_REPLAY_ASSESSMENT_MISMATCH",
      rejected_action:{action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{replay_job_gap_assessment:{reply_bytes:"UNOBSERVED",after_identity:"UNOBSERVED"}}},
      issues:[{path:"/payload/replay_job_gap_assessment/reply_bytes",observed:"RECORDED",proposed:"UNOBSERVED"},
        {path:"/payload/replay_job_gap_assessment/after_identity",observed:"UNOBSERVED",proposed:"private message"}]}}},responses:[]};
  return {id,original,task,location,receipt,graph};
}

test("QA 能核对停止调查的原件与分歧，拒绝错 Run、错工具和未经验证的文本",()=>{
  const {id,original,receipt,graph}=fixture(), view=projectJobGapReview(original,graph,id);
  assert.equal(view.graph.status,"STOPPED");
  assert.equal(view.graph.mcp_read_ref,receipt.receipt_ref);
  assert.deepEqual(view.graph.disagreements,[{field:"reply_bytes",observed:"RECORDED",proposed:"UNOBSERVED"}]);
  assert.doesNotMatch(JSON.stringify(view),/private message|request_sha256|original-waiting-job/);
  delete (graph.run.state.latest_feedback as Json).rejected_action;
  assert.deepEqual(projectJobGapReview(original,graph,id).graph.disagreements,[]);
  assert.throws(()=>projectJobGapReview(original,graph,randomUUID()),/GAP_BINDING_CHANGED/);
  receipt.transport="MCP_ARCHIVE";
  assert.throws(()=>projectJobGapReview(original,graph,id),/GAP_BINDING_CHANGED/);
});

test("QA 只显示同一已结算操作、同一回执和原件支持的四项判断",()=>{
  const {id,original,task,location,graph}=fixture(), operation_id=randomUUID();
  graph.run.state.status="PLANNED";graph.run.state.stop_reason="EVIDENCE_RESPONSE_PROPOSED";
  const row={item_id:task.request_items[0]!.item_id,proposed_disposition:"PROVIDED" as const,validated_disposition:"PROVIDED" as const,
    association_status:"BOUND" as const,semantic_acceptance:"NOT_EVALUATED" as const,explanation:"private model narrative",remaining_gaps:[],unavailable_reason:null,
    evidence_refs:[location.material_ref],read_receipt_refs:[location.receipt_ref],supporting_locations:[location]};
  const body:Omit<EvidenceResponse,"response_sha256">={schema_version:2,response_id:randomUUID(),run_id:id,operation_id,
    historical_run_id:task.historical_run_id,tenant_id:task.tenant_id,candidate_sha:task.candidate_sha,case_id:task.case_id,
    case_scope_revision:task.case_scope_revision,task_id:task.task_id,request_id:task.request_id,request_spec_revision:task.request_spec_revision,
    request_spec_sha256:task.request_spec_sha256,source_bundle_id:task.source_bundle_id,source_bundle_sha256:task.source_bundle_sha256,
    obligation_id:task.obligation_id,status:"PROPOSED",qa_acceptance:"NOT_EVALUATED",items:[row],summary:"private model narrative"};
  const assessment:Json={reply_bytes:"RECORDED",after_identity:"UNOBSERVED",model_result:"UNCONFIRMED",next_read:"ORIGINAL_JOB_AND_GATEWAY"};
  graph.responses.push({operation_id,response:{...body,response_sha256:digest(body)},assessment});
  const view=projectJobGapReview(original,graph,id);
  assert.deepEqual(view.graph.assessment,assessment); assert.equal(view.qa_acceptance,"NOT_EVALUATED");
  assert.doesNotMatch(JSON.stringify(view),/private model narrative/);
  assessment.model_result="CONFIRMED";
  assert.throws(()=>projectJobGapReview(original,graph,id),/GAP_BINDING_CHANGED/);
});

test("调查深链接先核对父审查负责人和租户，拒绝未分配的子 Run、查询参数及失效原件",async t=>{
  const {id,original,graph}=fixture(), parent=randomUUID(), origin="http://127.0.0.1:4178";
  const source={run_id:parent,readback_sha256:original.parent_readback_sha256,tenant_id:"lab",reviewer_actor_id:"qa:one",
    jobGaps:new Map([[id,{run_id:id,side:"baseline" as const,case_label:"late_usage" as const,
      async readCurrent(){return projectJobGapReview(original,graph,id);}}]]),async readCurrent(){throw Error("unrequested parent");}};
  const identities=[["lab","qa:one"],["lab","qa:two"],["other","qa:one"]].map(([tenant_id,actor])=>({code:randomUUID(),
    actor:{tenant_id:tenant_id!,id:actor!,display_name:"QA",role:"QA" as const}}));
  const store=new ReviewStore("postgresql://unused@127.0.0.1/unused");
  const app=createReviewServer(store,{origin,identities:identities.map(({code,actor})=>({actor,code_hash:createHash("sha256").update(code).digest("hex")})),
    nativeReplayReviews:new Map([[parent,source]])});
  t.after(async()=>{await app.close();await store.close();});
  const url="/api/v1/native-replay-reviews/"+parent+"/investigations/"+id, host=new URL(origin).host;
  assert.equal((await app.inject({url,headers:{host}})).statusCode,401);
  for (const {code,actor} of identities) {
    const login=await app.inject({method:"POST",url:"/api/v1/session",payload:{code},headers:{host,origin}});
    const headers={host,cookie:String(login.headers["set-cookie"]).split(";")[0]!};
    const authorized=actor.tenant_id==="lab" && actor.id==="qa:one";
    const r=await app.inject({url,headers});
    assert.equal(r.statusCode,authorized ? 200 : 404);
    if (authorized) {
      assert.equal(r.json().graph.status,"STOPPED"); assert.equal(r.headers["cache-control"],"no-store");
      assert.equal((await app.inject({url:url+"?case=other",headers})).statusCode,400);
      assert.equal((await app.inject({url:url.replace(id,randomUUID()),headers})).statusCode,404);
      graph.run.bundle_digest=digest("changed");
      assert.equal((await app.inject({url,headers})).statusCode,503);
    }
  }
});
