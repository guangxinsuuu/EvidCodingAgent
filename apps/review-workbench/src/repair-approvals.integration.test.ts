import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {digest,installedBusinessPack} from "@egap/verify-runtime/review-inputs";
import {bindRepairReservation,RepairApprovalStore,type LocalRepairPolicy} from "./repair-approvals.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";
import {ReviewError,type Actor} from "./types.js";
import type {PhaseRepairBrief} from "./repair-brief.js";

const databaseUrl=process.env["EGAP_REVIEW_TEST_DATABASE_URL"];
const pgTest=(name:string,fn:(t:TestContext)=>Promise<void>)=>test(name,{skip:!databaseUrl,timeout:20_000},fn);
const code=(expected:string)=>(error:unknown)=>error instanceof ReviewError&&error.code===expected;
const sourcePath="src/inference_service/worker/queue.py";

/** 协议测试的不可变材料，先验证授权工作流。实际 ML Finding 通过独立安装验收。 */
function briefFor(tenant:string):PhaseRepairBrief {
  const materials=[{material_ref:"test:qa",sha256:"a".repeat(64)}];
  const body={
    schema_version:1,kind:"PROPOSED_REPAIR_BRIEF",authority:"LOCAL_SCOPED_VERIFICATION",
    review_run_id:randomUUID(),original_plan_run_id:randomUUID(),review_bundle_digest:"1".repeat(64),
    project:{tenant_id:tenant,project_id:"review-test",profile_digest:"2".repeat(64),business_pack:installedBusinessPack("ml-inference")},
    source:{product_id:"ml-inference",repository:"registered-test-fixture",
      baseline:{commit:"a".repeat(40),tree:"3".repeat(40)},candidate:{commit:"b".repeat(40),tree:"4".repeat(40)}},
    finding:{ref:"finding:"+randomUUID(),basis_ref:"finding-basis:"+"5".repeat(64),basis_digest:"5".repeat(64),
      requirement_ref:"ML.JOB_RECOVERY",obligation_ref:"test:deadline",observed:{baseline:true,candidate:false},root_cause:"NOT_ESTABLISHED"},
    proposed_source_paths:[{path:sourcePath,candidate_sha256:"6".repeat(64),diff_material_ref:"diff:queue.py",diff_sha256:"7".repeat(64)}],
    recheck:{original_plan_binding_digest:"8".repeat(64),observation_field:"recovered",expected_value:"true",main_case:"lease",
      control_case:"healthy",acceptance_assertion:{expected:"true"},evidence_digest:"9".repeat(64),
      materials,requires_new_candidate_and_independent_run:true},
    authorization_status:"PENDING_REVIEW",repair_authorized:false,release_authorized:false,
  } as const;
  const fingerprint=digest(body);
  return {...body,brief_ref:"repair-brief:"+fingerprint,brief_digest:fingerprint};
}

async function setup(t:TestContext,ttl=3600) {
  const webStore=new ReviewStore(databaseUrl!),store=new RepairApprovalStore(webStore.pool);
  const owner:Actor={id:"repair-source:"+randomUUID(),display_name:"协议测试负责人",role:"SOURCE",tenant_id:"repair-test:"+randomUUID()};
  const policy:LocalRepairPolicy={approver_actor_id:owner.id,allowed_paths:[sourcePath],approval_ttl_seconds:ttl,max_run_seconds:90};
  const brief=briefFor(owner.tenant_id);
  let original=brief,available=true;
  const read=async()=>{if(!available)throw new Error("ORIGINAL_SOURCE_UNAVAILABLE");return original;};
  await store.migrate();
  const id=await store.install(read,policy);
  t.after(async()=>{
    for(const table of ["events","commands","attempts","approvals"])
      await webStore.pool.query(`DELETE FROM egap_repair_reviews.${table} WHERE ${table==="approvals"?"id":"approval_id"}=$1`,[id]);
    await webStore.close();
  });
  const approval=(decision:"APPROVED"|"REJECTED"="APPROVED")=>({command_id:randomUUID(),reviewed_object_digest:id,expected_version:1,
    decision,reason:"核对当前候选和准确修复范围。"});
  return {webStore,store,owner,policy,brief,id,read,approval,evidenceUnavailable:()=>{available=false;},
    replaceOrigin:()=>{original=briefFor(owner.tenant_id);}};
}

pgTest("HTTP 会话和 PostgreSQL 批准绑定当前 C0；拒绝跨租户、额外范围、错版本和改写已提交命令",async t=>{
  const f=await setup(t),base="/api/v1/repair-approvals/"+f.id,origin="http://127.0.0.1:4197";
  const outsider:Actor={...f.owner,id:"source-other-"+randomUUID(),tenant_id:"other-tenant"};
  const identities=[f.owner,outsider].map(actor=>({actor,secret:randomUUID()+randomUUID()}));
  const app=createReviewServer(f.webStore,{origin,repairs:f.store,identities:identities.map(({actor,secret})=>
    ({actor,code_hash:createHash("sha256").update(secret).digest("hex")}))});
  t.after(()=>app.close());
  const host=new URL(origin).host;
  const login=async(index:number)=>{
    const response=await app.inject({method:"POST",url:"/api/v1/session",headers:{host,origin,"content-type":"application/json"},
      payload:{code:identities[index]!.secret}});
    assert.equal(response.statusCode,200);
    return {headers:{host,cookie:String(response.headers["set-cookie"]).split(";")[0]!,origin,
      "x-csrf-token":String(response.json().csrf_token),"content-type":"application/json"},enabled:response.json().repair_reviews_enabled};
  };
  const owner=await login(0),other=await login(1);
  assert.equal(owner.enabled,true);
  assert.equal(other.enabled,undefined);
  assert.equal((await app.inject({method:"GET",url:base,headers:other.headers})).statusCode,404);
  const req=(body:object,auth=owner.headers)=>app.inject({method:"POST",url:base+"/decision",headers:auth,payload:body});
  const decision=f.approval();
  assert.equal((await req(decision,{...owner.headers,"x-csrf-token":"different"})).statusCode,403);
  assert.equal((await req({...decision,actor_id:f.owner.id})).statusCode,400);
  assert.equal((await req({...decision,allowed_paths:["another.py"]})).statusCode,400);
  assert.equal((await req({...decision,expected_version:2})).statusCode,409);
  assert.equal((await req({...decision,reviewed_object_digest:"e".repeat(64)})).statusCode,409);
  const saved=await req(decision);
  assert.equal(saved.statusCode,200);
  assert.equal(saved.json().decision.decision,"APPROVED");
  f.evidenceUnavailable();
  assert.deepEqual((await req(decision)).json(),saved.json(),"未知响应重放只返回原历史决定");
  assert.equal((await req({...decision,reason:"同 key 改内容"})).json().error_code,"REPAIR_COMMAND_ID_CONFLICT");
  const restored=new RepairApprovalStore(f.webStore.pool);
  assert.equal(await restored.install(async()=>f.brief,f.policy),f.id);
  const view=await restored.view(f.id,f.owner);
  assert.equal(view.reviewed_object.brief.source.candidate.commit,"b".repeat(40));
  assert.equal(view.attempt,null);
  assert.equal(view.release_authorized,false);
  await assert.rejects(restored.install(async()=>f.brief,{...f.policy,max_run_seconds:80}),code("REPAIR_REVIEW_ALREADY_BOUND"));
});

pgTest("已占用的修复额度仍可撤销。派发必须核对当前源，且不能更换路径和预算",async t=>{
  const f=await setup(t);
  const request=bindRepairReservation((await f.store.view(f.id,f.owner)).reviewed_object,randomUUID());
  await assert.rejects(f.store.reserve(request),code("REPAIR_APPROVAL_INACTIVE"));
  await f.store.decide(f.id,f.owner,f.approval());
  await assert.rejects(f.store.reserve({...request,payload_digest:"f".repeat(64)}),code("REPAIR_RESERVATION_INVALID"));
  const reserved=await Promise.all([f.store.reserve(request),f.store.reserve(request)]);
  assert.deepEqual(reserved[0],reserved[1]);
  assert.equal(reserved[0].state,"RESERVED");
  const alternate=bindRepairReservation((await f.store.view(f.id,f.owner)).reviewed_object,randomUUID());
  await assert.rejects(f.store.reserve(alternate),code("REPAIR_ATTEMPT_ALREADY_BOUND"));
  f.replaceOrigin();
  await assert.rejects(f.store.beginDispatch(request),code("REPAIR_SOURCE_CHANGED"));
  const revoked=await f.store.revoke(f.id,f.owner,{command_id:randomUUID(),reviewed_object_digest:f.id,reason:"停止代办修复。"});
  assert.equal(revoked.decision?.decision,"APPROVED");
  const restored=new RepairApprovalStore(f.webStore.pool);
  await restored.install(async()=>f.brief,f.policy);
  const view=await restored.view(f.id,f.owner);
  assert.equal(view.attempt?.state,"BLOCKED_BEFORE_DISPATCH");
  assert.equal(view.possibly_dispatched,false);
  await assert.rejects(restored.beginDispatch(request),code("REPAIR_APPROVAL_INACTIVE"));
});

pgTest("派发准入只有一次。准入后的撤销保留可能在途的原尝试和预算",async t=>{
  const f=await setup(t);
  await f.store.decide(f.id,f.owner,f.approval());
  const request=bindRepairReservation((await f.store.view(f.id,f.owner)).reviewed_object,randomUUID());
  await f.store.reserve(request);
  const results=await Promise.all([f.store.beginDispatch(request),f.store.beginDispatch(request)]);
  assert.equal(results.filter(x=>x.dispatch_authorized).length,1);
  assert.equal(results[0]!.dispatch_id,results[1]!.dispatch_id);
  const command={command_id:randomUUID(),reviewed_object_digest:f.id,reason:"收到准入后撤销。"};
  const revocation=await f.store.revoke(f.id,f.owner,command);
  assert.deepEqual(await f.store.revoke(f.id,f.owner,command),revocation);
  const view=await f.store.view(f.id,f.owner);
  assert.equal(view.eligible_for_fresh_dispatch_check,false);
  assert.equal(view.possibly_dispatched,true);
  assert.equal((await f.store.beginDispatch(request)).dispatch_authorized,false);
});

pgTest("拒绝和过期均阻断修复；来源失联时仍可记录拒绝",async t=>{
  const f=await setup(t,1);
  await f.store.decide(f.id,f.owner,f.approval());
  await f.webStore.pool.query("SELECT pg_sleep(1.05)");
  const view=await f.store.view(f.id,f.owner);
  assert.equal(view.eligible_for_fresh_dispatch_check,false);
  await assert.rejects(f.store.reserve(bindRepairReservation(view.reviewed_object,randomUUID())),code("REPAIR_APPROVAL_INACTIVE"));
  const rejected=await setup(t);
  rejected.evidenceUnavailable();
  const record=await rejected.store.decide(rejected.id,rejected.owner,rejected.approval("REJECTED"));
  assert.equal(record.decision?.decision,"REJECTED");
  const denied=await rejected.store.view(rejected.id,rejected.owner);
  await assert.rejects(rejected.store.reserve(bindRepairReservation(denied.reviewed_object,randomUUID())),code("REPAIR_APPROVAL_INACTIVE"));
});

pgTest("与执行器竞争的撤销按记录结果显示已阻止或可能在途",async t=>{
  const f=await setup(t);
  await f.store.decide(f.id,f.owner,f.approval());
  const request=bindRepairReservation((await f.store.view(f.id,f.owner)).reviewed_object,randomUUID());
  await f.store.reserve(request);
  const [dispatch,revocation]=await Promise.allSettled([f.store.beginDispatch(request),f.store.revoke(f.id,f.owner,
    {command_id:randomUUID(),reviewed_object_digest:f.id,reason:"同时撤销授权。"})]);
  assert.equal(revocation.status,"fulfilled");
  const view=await f.store.view(f.id,f.owner);
  assert.ok(view.revocation_record);
  if(dispatch.status==="fulfilled") {
    assert.equal(dispatch.value.dispatch_authorized,true);
    assert.equal(view.possibly_dispatched,true);
  } else {
    assert.ok(code("REPAIR_APPROVAL_INACTIVE")(dispatch.reason));
    assert.equal(view.attempt?.state,"BLOCKED_BEFORE_DISPATCH");
    assert.equal(view.possibly_dispatched,false);
  }
});
