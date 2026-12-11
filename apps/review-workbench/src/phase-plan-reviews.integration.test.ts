import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {test} from "node:test";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import {PhasePlanReviewStore} from "./phase-plan-reviews.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";
import type {Actor} from "./types.js";

const databaseUrl=process.env["EGAP_REVIEW_TEST_DATABASE_URL"];
test("QA 只决定当前绑定的阶段草案，原提交幂等且来源中断仍可撤回",
  {skip:!databaseUrl,timeout:15_000},async t=>{
    const tenant="local-phase-qa:"+randomUUID();
    const qa:Actor={id:"qa:"+randomUUID(),tenant_id:tenant,role:"QA",display_name:"测试 QA"};
    const outsider:Actor={...qa,id:"qa:"+randomUUID(),tenant_id:"other:"+randomUUID()};
    const business:Actor={...qa,id:"business:"+randomUUID(),role:"BUSINESS"};
    const identities=[qa,outsider,business].map(actor=>{
      const code=randomUUID()+randomUUID();
      return {actor,code,code_hash:createHash("sha256").update(code).digest("hex")};
    });
    const ledger=new ReviewStore(databaseUrl!),plans=new PhasePlanReviewStore(ledger.pool);
    await plans.migrate();
    let available=true,runId=randomUUID();
    const makeDraft=()=>{
      const binding={run_id:runId,scope:{planned_observation:{requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT"}}};
      return {schema_version:1,status:"BOUND_PHASE_DRAFT_AWAITING_QA",binding,binding_digest:digest(binding),
        execution_authorized:false,release_authorized:false,final_eligible:false,current_candidate_coverage:[]} as Json;
    };
    const source={tenant_id:tenant,reviewer_actor_id:qa.id,installation_digest:digest(randomUUID()),
      async readCurrent(){if(!available)throw new Error("SOURCE_UNAVAILABLE");return makeDraft();}};
    const first=makeDraft(),id=await plans.install(source);
    const origin="http://127.0.0.1:4197",path="/api/v1/phase-plan-reviews/"+id;
    let resultReads=0;
    const scopedResult={review_run_id:runId,candidate:{qa_status:"FAIL",assertion_satisfied:false}};
    const app=createReviewServer(ledger,{origin,identities,phasePlans:plans,phaseResults:new Map([[id,async draft=>{
      resultReads++;
      assert.equal(draft.binding_digest,first.binding_digest);
      return scopedResult;
    }]])});
    t.after(async()=>{
      await app.close();
      await ledger.pool.query("DELETE FROM egap_phase_plan_review.commands WHERE review_id=$1",[id]);
      await ledger.pool.query("DELETE FROM egap_phase_plan_review.objects WHERE id=$1",[id]);
      await ledger.close();
    });
    async function login(index:number) {
      const response=await app.inject({method:"POST",url:"/api/v1/session",
        headers:{host:new URL(origin).host,origin,"content-type":"application/json"},payload:{code:identities[index]!.code}});
      assert.equal(response.statusCode,200);
      const result=response.json();
      assert.equal(Boolean(result.phase_plan_reviews_enabled),index===0);
      return {host:new URL(origin).host,origin,"content-type":"application/json","x-csrf-token":String(result.csrf_token),
        cookie:String(response.headers["set-cookie"]).split(";")[0]!};
    }
    const mine=await login(0),other=await login(1),wrongRole=await login(2);
    for(const headers of [other,wrongRole]) {
      assert.equal((await app.inject({url:path,headers})).statusCode,404);
      assert.equal((await app.inject({url:path+"/native-result",headers})).statusCode,404);
    }
    const view=await app.inject({url:path,headers:mine});
    assert.equal(view.json().draft.status,"BOUND_PHASE_DRAFT_AWAITING_QA");
    assert.equal(view.json().native_result_enabled,true);
    assert.equal(resultReads,0,"默认计划浏览和无权访问均不调用独立结果端口");
    assert.equal((await app.inject({url:path+"/native-result?permit=other",headers:mine})).statusCode,400);
    assert.deepEqual((await app.inject({url:path+"/native-result",headers:mine})).json(),{result:scopedResult});
    assert.equal(resultReads,1);
    const body={command_id:randomUUID(),binding_digest:first.binding_digest,decision:"APPROVE_FOR_ADMISSION",reason:"观察仅涉及新 Job 分配"};
    const submit=(payload:Json)=>app.inject({method:"POST",url:path+"/decision",headers:mine,payload});
    assert.equal((await submit({...body,binding_digest:"0".repeat(64)})).json().error_code,"PHASE_PLAN_REVIEW_BINDING_CONFLICT");
    const originalId=runId;runId=randomUUID();
    assert.equal((await submit(body)).json().error_code,"PHASE_PLAN_REVIEW_STALE");
    runId=originalId;
    const [accepted,retry]=await Promise.all([submit(body),submit(body)]);
    assert.equal(accepted.statusCode,200);assert.deepEqual(accepted.json(),retry.json());
    assert.equal(accepted.json().execution_authorized,false);assert.equal(accepted.json().release_authorized,false);
    const acceptedOrigin=await plans.verifyApprovalForAdmission(source,id,String(first.binding_digest));
    assert.equal(acceptedOrigin.status,"SCOPED_PHASE_APPROVAL_REVALIDATED");
    assert.equal(acceptedOrigin.binding.decision_command_id,body.command_id);
    assert.equal(acceptedOrigin.execution_authorized,false);
    assert.equal((await submit({...body,reason:"另一份内容"})).json().error_code,"PHASE_PLAN_REVIEW_COMMAND_CONFLICT");
    available=false;
    assert.equal((await app.inject({url:path+"/native-result",headers:mine})).statusCode,409);
    assert.equal(resultReads,1,"草案已过期时不能从当前计划入口回读历史结果");
    const restarted=new PhasePlanReviewStore(ledger.pool);
    assert.equal(await restarted.install(source),id);
    const stale=await restarted.view(id,qa);
    assert.equal(stale.draft,null);assert.equal(stale.source_status,"PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE");
    const revoke={command_id:randomUUID(),binding_digest:first.binding_digest,reason:"环境待重新登记"};
    await assert.rejects(restarted.verifyApprovalForAdmission({...source,async readCurrent(){
      // 模拟已开始重新核对原件时 QA 撤回。末尾准入回读不能沿用前一条批准。
      const reply=await app.inject({method:"POST",url:path+"/revoke",headers:mine,payload:revoke});
      assert.equal(reply.statusCode,200);assert.equal(reply.json().kind,"REVOCATION");
      return makeDraft();
    }},id,String(first.binding_digest)),/PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE/);
    const final=await restarted.view(id,qa);
    assert.equal(final.status,"REVOKED");assert.equal(final.execution_authorized,false);
    await assert.rejects(restarted.readApprovalHistory(source,id,String(first.binding_digest)),/PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE/);
    available=true;
    const archived=await restarted.readApprovalHistory(source,id,String(first.binding_digest));
    assert.equal(archived.handoff_scope,"HISTORICAL_OWNED_RESULTS_ONLY");
    assert.equal(archived.approval_current_status,"REVOKED");
    assert.equal(archived.binding_digest,acceptedOrigin.binding_digest,"撤回不改写已发生动作的原批准身份");
    assert.deepEqual((await submit(body)).json(),accepted.json());
  });
