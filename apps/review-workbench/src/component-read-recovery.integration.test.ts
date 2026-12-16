import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {mkdtemp,realpath,rm} from "node:fs/promises";
import {createServer,type Server} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {evidenceReviewDigest as digest} from "@egap/contracts";
import {Runtime} from "@egap/verify-runtime";
import {assessLookup,buildForecastTask,buildHttpReplayTask,buildLookupTask,forecastProfile,httpReplayProfile,lookupProfile,projectLookup,type Json} from "@egap/verify-runtime/review-inputs";
import {McpArchiveReader,RegisteredArchive,createBoundedReadMcpServer} from "./evidence-mcp.js";
import {McpReadJournal} from "./mcp-read-journal.js";
import {lookupReceiptFixture} from "./lookup-component-test-fixture.js";
import {compareR6Forecast} from "./r6-forecast-review.js";
import {forecastFixture} from "./r6-forecast-test-fixture.js";
import {httpReviewFixture,rowId} from "./r6-http-review-test-fixture.js";

const db=process.env.EGAP_VERIFY_TEST_DATABASE_URL;
const pgTest=(name:string,fn:(t:TestContext)=>Promise<void>)=>test(name,{skip:!db,timeout:30_000},fn);
function deferred() {
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}
async function listen(server:Server) {
  await new Promise<void>((done,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",done);});
  const address=server.address();assert(address&&typeof address==="object");
  return "http://127.0.0.1:"+address.port;
}
async function close(server:Server) {
  server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));
}

/** 真实 TCP 代理在读回执返回时断线。来源、SQLite、Runtime 和 PG 均用生产实现；模型是固定协议替身。 */
async function setup(t:TestContext,loss:"BEFORE_READ"|"AFTER_READ"|"AFTER_CLAIM",profile:"component"|"forecast"|"http"="component") {
  const original=lookupReceiptFixture(),componentTask=buildLookupTask(original);
  const {review,source:historical,installation}=forecastFixture(true);
  const sources={
    component:()=>({task:componentTask,tool:"component.results.read",mode:"component_result",prompt:lookupProfile} as const),
    forecast:()=>({task:buildForecastTask(compareR6Forecast(review,historical,installation)),tool:"forecast.read_comparison",mode:"forecast",prompt:forecastProfile} as const),
    http:()=>({task:buildHttpReplayTask(httpReviewFixture()),tool:"component.read_http_replay",mode:"http_replay",prompt:httpReplayProfile} as const),
  };
  const {task,tool,mode,prompt}=sources[profile](),id=randomUUID(),material=task.materials[0]!;
  const dir=await realpath(await mkdtemp(join(tmpdir(),"egap-component-recovery-"))),binding=digest(task),token=randomBytes(32).toString("hex");
  const control={allow:true,reads:0,queries:0,modelCalls:0,seenRef:"",pauseQuery:false,wrongHash:false};
  const queryStarted=deferred(),releaseQuery=deferred(),holdRead=deferred();
  const authorize=async()=>{if(!control.allow)throw new Error("READ_WITHDRAWN");};
  const archive=new RegisteredArchive();archive.register(id,task.materials);
  let journal:McpReadJournal|undefined,source:ReturnType<typeof createBoundedReadMcpServer>|undefined,target="";
  async function startSource(){
    journal=new McpReadJournal(dir,id,binding,task.materials,1,authorize);
    source=createBoundedReadMcpServer(journal.wrap({list:run=>archive.list(run),async read(request){
      control.reads++;
      if(loss==="AFTER_CLAIM")throw new Error("SOURCE_INTERRUPTED");
      return archive.read(request);
    }}),token,mode);
    target=await source.listen({host:"127.0.0.1",port:0})+"/mcp";
  }
  await startSource();
  const proxy=createServer(async(req,res)=>{
    try {
      const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const raw=Buffer.concat(chunks),rpc=JSON.parse(raw.toString("utf8"));
      const reading=rpc.params?.name===tool,looking=rpc.params?.name===tool+".receipt";
      if(reading&&loss==="BEFORE_READ"){res.destroy();return;}
      if (looking){control.queries++;queryStarted.resolve();if(control.pauseQuery)await releaseQuery.promise;}
      const result=await fetch(target,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json",
        accept:"application/json, text/event-stream","mcp-protocol-version":"2025-06-18"},body:raw});
      const body=await result.text();
      if(reading){holdRead.resolve();res.destroy();return;}
      res.setHeader("content-type","application/json");res.statusCode=result.status;
      if(looking&&control.wrongHash){
        const changed=JSON.parse(body);changed.result.structuredContent.binding_sha256="0".repeat(64);res.end(JSON.stringify(changed));
      } else res.end(body);
    } catch {res.destroy();}
  });
  const origin=await listen(proxy);
  const modelServer=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"component-test",digest:"a".repeat(64)}]}));return;}
    let body="";for await(const chunk of req)body+=chunk.toString();
    const call=JSON.parse(body),prompt=JSON.parse(call.messages[1].content).context_view;
    control.modelCalls++;
    const notes={unresolved_questions:["核对原键"],expected_information:"原操作回执",rationale:"核对同一业务原件"};
    const ref=JSON.stringify(prompt).match(/read:[0-9a-f-]{36}/)?.[0];
    if(ref)control.seenRef=ref;
    let decision:Json={...notes,action_kind:"READ",payload:{material_ref:material.material_ref,start_line:1,end_line:1}};
    if(ref){
      if(profile==="http"){
        decision={...notes,action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{receipt_ref:ref,http_replay_choice:{
          row_ref:rowId(2,0),baseline_status:202,candidate_status:202,baseline_result:"J1",candidate_result:"OTHER_J2",next_step:"REQUEST_SERVICE_RECHECK"}}};
      }else if(profile==="forecast"){
        decision={...notes,action_kind:"PROPOSE_FOLLOWUP",payload:{receipt_ref:ref,row_ref:"late_usage.baseline",
          observed_after:"VERSION_NOT_TESTED",next_step:"OBTAIN_MATCHING_BASELINE"}};
      }else{
        decision={...notes,action_kind:"PROPOSE_EVIDENCE_RESPONSE",payload:{receipt_ref:ref,lookup_assessment:assessLookup(projectLookup(original,componentTask))}};
      }
    }
    res.end(JSON.stringify({model:"component-test",done:true,message:{content:JSON.stringify(decision)},prompt_eval_count:40,eval_count:20}));
  });
  const endpoint=await listen(modelServer);
  const makeRuntime=()=>new Runtime({databaseUrl:db!,model:{endpoint,name:"component-test",digest:"a".repeat(64),timeoutMs:3000,maxOutputTokens:1600},
    plannerPrompt:prompt,...(profile==="forecast"?{forecastEvidenceReview:{runId:id,inputSha256:binding}}:
      {componentReadReceiptRecovery:"MCP_READ_RECEIPT_V1" as const,componentEvidenceReview:{runId:id,inputSha256:binding}}),
    assertEvidenceDispatchAllowed:authorize,evidenceReadPort:new McpArchiveReader(origin+"/mcp",token,3000,tool)});
  let runtime=makeRuntime();
  t.after(async()=>{
    releaseQuery.resolve();
    try {
      for(const table of ["events","outbox","operations","calls","runs"])await runtime.store.pool.query(
        "DELETE FROM verify_runtime."+table+" WHERE "+(table==="runs"?"id":"run_id")+"=$1",[id]);
    } finally {
      await runtime.close();await close(modelServer);await close(proxy);await source?.close();journal?.close();await rm(dir,{recursive:true,force:true});
    }
  });
  const budget={model_calls:profile==="http"?2:3,reads:1,no_progress:2};
  await runtime.store.migrate();await runtime.acceptRun(task,token,budget,id);
  async function next(){
    const s=await runtime.reconcileProjection(id);
    const call=await runtime.decide(id,{command_id:String(s.next_command_id),based_on_decision_revision:Number(s.decision_basis_revision)});
    // HTTP 原件在调用模型前由 Runtime 登记。断线时必须沿用该操作 ID 对账，避免重派 READ。
    if(profile==="http"&&call.status==="MATCHED_HTTP_ORIGINAL_READ")return runtime.operation(id,String(call.operation_id));
    assert.equal(call.status,"COMPLETED");return runtime.submit(id,call.proposal);
  }
  const originalOp=await next();
  assert.equal(originalOp.status,"UNKNOWN");
  if(loss!=="BEFORE_READ")await holdRead.promise;
  assert.equal((await runtime.reconcileProjection(id)).status,"BLOCKED");
  assert.equal(control.queries,0);
  return {id,control,queryStarted,releaseQuery,originalOp,next,get runtime(){return runtime;},async restart(){
    await runtime.close();await source!.close();journal!.close();await startSource();runtime=makeRuntime();
    await runtime.acceptRun(task,token,budget,id);
  }};
}

pgTest("真实源已封存、两端重启：只附回原操作一次；下一轮模型引用恢复的证据",async t=>{
  const h=await setup(t,"AFTER_READ");await h.restart();h.control.pauseQuery=true;
  const first=h.runtime.recoverUnknownComponentRead(h.id);await h.queryStarted.promise;
  assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"NO_ELIGIBLE_ATTEMPT");
  h.releaseQuery.resolve();assert.equal(await first,"CONFIRMED");
  assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"NO_ELIGIBLE_ATTEMPT");
  const p=await h.runtime.reconcileProjection(h.id),reads=p.read_receipts as Json[];
  const expected="read:"+h.originalOp.operation_id;
  assert.equal(p.status,"ACTIVE");assert.equal(p.reads_used,1);assert.equal(reads.length,1);assert.equal(reads[0]!.receipt_ref,expected);
  assert.deepEqual((p.budgets as {pools:Json}).pools.RECONCILIATION,{protocol:"MCP_READ_RECEIPT_V1",limit:2,used:1});
  assert.equal((reads[0]!.reconciliation as Json).prior_error_code,"MCP_READ_UNCERTAIN");assert.deepEqual(p.current_candidate_coverage,[]);
  const saved=await h.runtime.store.pool.query("SELECT o.status original,b.status outbox FROM verify_runtime.operations o JOIN verify_runtime.outbox b USING(id) WHERE id=$1",[h.originalOp.operation_id]);
  assert.deepEqual(saved.rows,[{original:"COMPLETED",outbox:"DONE"}]);
  assert.equal((await h.next()).status,"COMPLETED");assert.equal(h.control.seenRef,expected);
  const final=await h.runtime.reconcileProjection(h.id);assert.equal(final.stop_reason,"EVIDENCE_RESPONSE_PROPOSED");
  assert.equal(final.model_calls_used,2);assert.equal(h.control.queries,1);assert.equal(h.control.reads,1);assert.deepEqual(final.current_candidate_coverage,[]);
});

for(const [loss,expected] of [["BEFORE_READ","NOT_OBSERVED"],["AFTER_CLAIM","UNCONFIRMED"]] as const)
  pgTest("未知读取保留原额度和阻塞状态："+expected,async t=>{
    const h=await setup(t,loss);await h.restart();
    assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),expected);
    const p=await h.runtime.reconcileProjection(h.id);assert.deepEqual(p.read_receipts,[]);assert.equal(p.status,"BLOCKED");assert.equal(p.reads_used,1);
    assert.equal(h.control.queries,1);assert.equal(h.control.reads,loss==="BEFORE_READ"?0:1);assert.equal(h.control.modelCalls,1);
  });

pgTest("历史预测回读断线并重启，原回执仍只能用于提出下一项调查",async t=>{
  const h=await setup(t,"AFTER_READ","forecast");await h.restart();
  assert.equal(await h.runtime.recoverUnknownEvidenceRead(h.id),"CONFIRMED");
  const state=await h.runtime.reconcileProjection(h.id),[receipt]=state.read_receipts as Json[];
  assert.equal(receipt?.transport,"MCP_PLAN_FORECAST");assert.equal(receipt.proves_scoped_execution_observations,false);
  assert.equal(receipt.proves_current_business_behavior,false);assert.equal(receipt.receipt_ref,"read:"+h.originalOp.operation_id);
  assert.equal((await h.next()).status,"COMPLETED");assert.equal(h.control.seenRef,receipt.receipt_ref);
  const after=await h.runtime.reconcileProjection(h.id);
  assert.equal(after.stop_reason,"INVESTIGATION_FOLLOWUP_PROPOSED");assert.equal(after.model_calls_used,2);
  assert.deepEqual(after.current_candidate_coverage,[]);assert.equal(h.control.reads,1);assert.equal(h.control.queries,1);
});

pgTest("HTTP 原件回执丢失：重启后凭原身份恢复，一次模型提案引用同一指纹",async t=>{
  const h=await setup(t,"AFTER_READ","http"),ref="read:"+h.originalOp.operation_id;
  assert.equal(h.control.modelCalls,0);await h.restart();
  assert.equal(await h.runtime.recoverUnknownEvidenceRead(h.id),"CONFIRMED");
  assert.equal(await h.runtime.recoverUnknownEvidenceRead(h.id),"NO_ELIGIBLE_ATTEMPT");
  const recovered=await h.runtime.reconcileProjection(h.id),reads=recovered.read_receipts as Json[];
  assert.equal(recovered.status,"ACTIVE");assert.equal(recovered.model_calls_used,0);assert.equal(recovered.reads_used,1);
  assert.equal(reads.length,1);const receipt=reads[0]!;
  assert.equal(receipt.receipt_ref,ref);assert.equal(receipt.transport,"MCP_HTTP_REPLAY");
  assert.equal(receipt.read_origin,"MATCHED_HTTP_ORIGINAL");assert.equal((receipt.reconciliation as Json).operation_id,h.originalOp.operation_id);
  assert.equal(receipt.proves_scoped_execution_observations,true);assert.equal(receipt.proves_current_business_behavior,false);
  const decision=await h.next();assert.equal(decision.status,"COMPLETED");
  const followup=(decision.result as Json).http_followup as Json;
  assert.equal(followup.receipt_ref,ref);assert.equal(followup.next_step,"REQUEST_SERVICE_RECHECK");
  assert.equal(followup.release_authorized,false);assert.equal(followup.final_eligible,false);
  const final=await h.runtime.reconcileProjection(h.id);
  assert.equal((final.read_receipts as Json[])[0]!.fragment_sha256,receipt.fragment_sha256);
  assert.deepEqual(final.current_candidate_coverage,[]);assert.equal(final.model_calls_used,1);
  assert.equal(h.control.modelCalls,1);assert.equal(h.control.reads,1);assert.equal(h.control.queries,1);
});

pgTest("HTTP 原件到达来源之前断线：查无回执，保持阻塞并保留模型额度",async t=>{
  const h=await setup(t,"BEFORE_READ","http");await h.restart();
  assert.equal(await h.runtime.recoverUnknownEvidenceRead(h.id),"NOT_OBSERVED");
  const p=await h.runtime.reconcileProjection(h.id);
  assert.equal(p.status,"BLOCKED");assert.deepEqual(p.read_receipts,[]);assert.deepEqual(p.current_candidate_coverage,[]);
  assert.equal(p.reads_used,1);assert.equal(p.model_calls_used,0);
  assert.equal(h.control.reads,0);assert.equal(h.control.modelCalls,0);assert.equal(h.control.queries,1);
});

pgTest("回执在途时撤销：已封存原件不能重新激活任务",async t=>{
  const h=await setup(t,"AFTER_READ");h.control.pauseQuery=true;
  const pending=h.runtime.recoverUnknownComponentRead(h.id);await h.queryStarted.promise;
  assert.equal((await h.runtime.cancel(h.id)).status,"CANCELLED");h.releaseQuery.resolve();
  assert.equal(await pending,"SUPERSEDED");assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"NO_ELIGIBLE_ATTEMPT");
  assert.deepEqual((await h.runtime.reconcileProjection(h.id)).read_receipts,[]);
});

pgTest("来源绑定错误、授权撤回、进程重启都不能重领两次查询额度",async t=>{
  const h=await setup(t,"AFTER_READ");h.control.allow=false;
  assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"SOURCE_UNAVAILABLE");assert.equal(h.control.queries,0);
  h.control.allow=true;h.control.wrongHash=true;
  assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"UNVERIFIED");
  // 仅推进测试操作的重试时钟，模拟第一次结算后的退避。第二次预算在重启后仍有上限。
  await h.runtime.store.pool.query("UPDATE verify_runtime.operations SET result=jsonb_set(result,'{receipt_reconciliation,expires_ms}','0') WHERE run_id=$1 AND id=$2",[h.id,h.originalOp.operation_id]);
  await h.restart();assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"UNVERIFIED");
  await h.restart();assert.equal(await h.runtime.recoverUnknownComponentRead(h.id),"NO_ELIGIBLE_ATTEMPT");
  const stopped=await h.runtime.reconcileProjection(h.id);
  assert.deepEqual((stopped.budgets as {pools:Json}).pools.RECONCILIATION,{protocol:"MCP_READ_RECEIPT_V1",limit:2,used:2});
  assert.equal(h.control.queries,2);assert.equal(h.control.reads,1);assert.deepEqual(stopped.read_receipts,[]);
});
