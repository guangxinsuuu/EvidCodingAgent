import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {mkdtemp,readFile,realpath,rm,writeFile} from "node:fs/promises";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:net";
import {setTimeout as delay} from "node:timers/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {evidenceReviewDigest as digest,type ForecastFollowup} from "@egap/contracts";
import {buildForecastTask,forecastProfile} from "@egap/verify-runtime/review-inputs";
import {loadFrozenForecastSource} from "./forecast-review-routes.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {projectForecastHandoff} from "./r6-forecast-handoff.js";
import {compareR6Forecast} from "./r6-forecast-review.js";
import {forecastFixture} from "./r6-forecast-test-fixture.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";
import type {Actor} from "./types.js";

function packetFixture(unmatched:boolean,accepted:boolean){
  const f=forecastFixture(unmatched),r=compareR6Forecast(f.review,f.source,f.installation);
  const task=buildForecastTask(r),read=randomUUID(),receipt="read:"+read;
  const row=unmatched?"late_usage.baseline":"post_claim_usage.candidate";
  const selection:ForecastFollowup={row_ref:row,observed_after:unmatched?"VERSION_NOT_TESTED":"DID_NOT_REUSE",receipt_ref:receipt,
    next_step:unmatched?"OBTAIN_MATCHING_BASELINE":"TRACE_CANDIDATE_RETURN"};
  const source=r.cases[1]!.candidate.receipt;
  const followup={row_ref:row,observed_after:selection.observed_after,next_step:selection.next_step,read_ref:receipt,
    source_run_id:r.source_run_id,source_readback_sha256:r.source_readback_sha256,source_receipt_set_sha256:unmatched?null:source?.receipt_set_sha256,
    application:"PROPOSAL_ONLY",dispatch_authorized:false,release_authorized:false,current_candidate_coverage:[]};
  const turn={call_id:randomUUID(),call_status:"COMPLETED",raw_sha256:digest("mock raw"),operation_id:read,operation_status:"COMPLETED",
    action_kind:"READ",selection:null,error_code:null};
  const second={...turn,call_id:randomUUID(),operation_id:randomUUID(),action_kind:"PROPOSE_FOLLOWUP",selection,
    operation_status:accepted?"COMPLETED":"REJECTED",error_code:accepted?null:"CHOOSE_A_STEP_SUPPORTED_BY_THIS_CASE_AND_SIDE"};
  const s={run_id:reviewRunId(forecastProfile,task.historical_run_id,task.source_bundle_sha256),plan_run_id:task.historical_run_id,
    review_sha256:r.review_sha256,source_readback_sha256:task.source_bundle_sha256,candidate_sha:task.candidate_sha,source_mode:r.source_mode,
    business_dispatched:false,release_authorized:false,final_eligible:false,current_candidate_coverage:[],run_status:accepted?"PLANNED":"STOPPED",
    stop_reason:accepted?"INVESTIGATION_FOLLOWUP_PROPOSED":"NO_PROGRESS_LIMIT",event_seq:6,model_calls:2,reads_used:1,exact_read_refs:[receipt],
    known_prompt_tokens:42,known_output_tokens:16,followup:accepted?followup:null,model_origin:{event_seq:6,recorded_at:"2026-12-15T22:00:00.000Z",
      turns:[turn,second]},unused_private_field:"private fixture note"};
  return {schema_version:1,kind:"FROZEN_R6_INVESTIGATION",comparison:r,investigation:s};
}

test("封存复盘逐格区分基线缺件与实际失败，复查获受理提案的业务前提",()=>{
  for(const unmatched of [false,true]){
    const packet=packetFixture(unmatched,true),view=projectForecastHandoff(packet);
    assert.equal(view.rows.length,4);assert.deepEqual(view.exact_read_refs,packet.investigation.exact_read_refs);
    assert.equal(view.rows[0]!.after,null);
    assert.equal(view.rows[0]!.after_forecast,unmatched?"VERSION_NOT_TESTED":"UNOBSERVED");
    assert.equal(view.followup?.next_step,unmatched?"OBTAIN_MATCHING_BASELINE":"TRACE_CANDIDATE_RETURN");
    assert.deepEqual(view.current_candidate_coverage,[]);assert.equal(view.final_eligible,false);
    assert.ok(!JSON.stringify(view).includes("private fixture note"));
    const select=packet.investigation.model_origin.turns[1]!.selection!,op=packet.investigation.followup!;
    // 攻破程度较轻的错误也必须报错，即使两处交接字段被一并改成同一答案。
    select.observed_after="REUSED";op.observed_after="REUSED";
    assert.throws(()=>projectForecastHandoff(packet),/FROZEN_FORECAST_HANDOFF_INVALID/);
  }
  const stopped=packetFixture(false,false);
  assert.equal(projectForecastHandoff(stopped).followup,null);
  stopped.investigation.exact_read_refs=["read:"+randomUUID()];
  assert.throws(()=>projectForecastHandoff(stopped),/FROZEN_FORECAST_HANDOFF_INVALID/);
});

test("只有分配的 QA 可以按登录会话读取原件，安装撤回或原件变更立即停止交付",async t=>{
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-frozen-review-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const data=packetFixture(true,true),run=data.investigation.run_id;
  const file=join(dir,"packet.private.json"),install=join(dir,"registration.private.json");
  const qa:Actor={role:"QA",tenant_id:"tenant-a",id:"qa-1",display_name:"QA 1"};
  const registration={schema_version:1,tenant_id:qa.tenant_id,reviewer_actor_id:qa.id,run_id:run,packet_file:file,packet_sha256:digest(data)};
  const save=(path:string,v:unknown)=>writeFile(path,JSON.stringify(v),{mode:0o600});
  await save(file,data);await save(install,registration);
  const source=await loadFrozenForecastSource(install);
  const origin="http://127.0.0.1:4178",host=new URL(origin).host;
  const people:Actor[]=[qa,{...qa,tenant_id:"tenant-b"},{...qa,id:"qa-2"},{...qa,role:"SOURCE"}];
  const identities=people.map(actor=>({actor,code:randomUUID()})),store=new ReviewStore("postgresql://unused@127.0.0.1/unused");
  const app=createReviewServer(store,{origin,identities:identities.map(({actor,code})=>({actor,code_hash:createHash("sha256").update(code).digest("hex")})),
    forecastReviews:new Map([[run,source]])});
  t.after(async()=>{await app.close();await store.close();});
  const list="/api/v1/forecast-reviews",url=list+"/"+run;
  assert.equal((await app.inject({url,headers:{host}})).statusCode,401);
  let assigned={host,cookie:""};
  for(const [i,{code}] of identities.entries()){
    const session=await app.inject({method:"POST",url:"/api/v1/session",headers:{host,origin},payload:{code}});
    assert.equal(session.statusCode,200);
    const headers={host,cookie:String(session.headers["set-cookie"]).split(";")[0]!};
    const response=await app.inject({url,headers}),index=await app.inject({url:list,headers});
    if(i===0){
      assigned=headers;assert.equal(session.json().forecast_reviews_enabled,true);
      assert.equal(response.statusCode,200);assert.equal(response.json().followup.next_step,"OBTAIN_MATCHING_BASELINE");
      assert.equal(index.json().items.length,1);
      assert.equal((await app.inject({url:url+"?side=candidate",headers})).statusCode,400);
      assert.equal(response.headers["cache-control"],"no-store");
    } else {
      assert.equal(session.json().forecast_reviews_enabled,undefined);
      assert.deepEqual(index.json(),{items:[]});assert.equal(response.statusCode,404);
    }
  }
  const mutated={...data,investigation:{...data.investigation,unused_private_field:"changed"}};
  await save(file,mutated);
  assert.equal((await app.inject({url,headers:assigned})).statusCode,503);
  assert.deepEqual((await app.inject({url:list,headers:assigned})).json(),{items:[]});
  await save(file,data);
  await save(install,{...registration,reviewer_actor_id:"qa-2"});
  assert.equal((await app.inject({url,headers:assigned})).statusCode,503);
  assert.equal((await app.inject({method:"POST",url,headers:{...assigned,origin},payload:{}})).statusCode,403);
});

// 由 CI 的独立 Chrome 实例验证正常登录、列表点击、详情与返回。只在显式提供浏览器时启动。
test("浏览器从登录进入分配的调查，显示缺基线并能返回列表",{
  skip:!process.env.EGAP_REVIEW_TEST_CHROME,timeout:45_000,
},async t=>{
  const data=packetFixture(true,true),view=projectForecastHandoff(data);
  const qa:Actor={id:"qa-browser",role:"QA",tenant_id:"browser-test",display_name:"实验 QA"};
  const reserve=createServer();reserve.listen(0,"127.0.0.1");await once(reserve,"listening");
  const address=reserve.address();assert.ok(address&&typeof address==="object");
  const port=address.port,origin="http://127.0.0.1:"+port;
  await new Promise<void>(resolve=>reserve.close(()=>resolve()));
  const code=randomUUID(),store=new ReviewStore("postgresql://unused@127.0.0.1/unused");
  const app=createReviewServer(store,{origin,identities:[{actor:qa,code_hash:createHash("sha256").update(code).digest("hex")}],
    forecastReviews:new Map([[view.run_id,{tenant_id:qa.tenant_id,reviewer_actor_id:qa.id,run_id:view.run_id,read:async()=>view}]])});
  t.after(async()=>{await app.close();await store.close();});
  await app.listen({host:"127.0.0.1",port});
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-browser-forecast-"));
  const chrome=spawn(process.env.EGAP_REVIEW_TEST_CHROME!,["--headless","--no-sandbox","--disable-dev-shm-usage",
    "--disable-background-networking","--disable-extensions","--no-first-run","--remote-debugging-port=0",
    "--user-data-dir="+dir,"about:blank"],{stdio:"ignore"});
  const ended=once(chrome,"exit");
  t.after(async()=>{chrome.kill();await ended;await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100});});
  async function until<T>(read:()=>Promise<T|undefined>){
    for(let i=0;i<100;i++){const value=await read();if(value!==undefined)return value;await delay(100);}
    throw new Error("浏览器在等待页面或调试端口时超时");
  }
  const devPort=await until(async()=>{try{return (await readFile(join(dir,"DevToolsActivePort"),"utf8")).split("\n")[0]||undefined;}catch{return;}});
  const targets=await (await fetch("http://127.0.0.1:"+devPort+"/json/list")).json() as Array<{type:string;webSocketDebuggerUrl:string}>;
  const target=targets.find(item=>item.type==="page");assert.ok(target);
  const ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve,reject)=>{ws.onopen=()=>resolve();ws.onerror=()=>reject(new Error("浏览器调试连接失败"));});
  t.after(()=>ws.close());let seq=0;
  // 顺序使用 Chrome DevTools 的页面接口，登录和导航仍经工作台自己的表单、链接及 HTTP 会话。
  async function command(method:string,params:Record<string,unknown>) {
    const id=++seq;
    return new Promise<Record<string,unknown>>((resolve,reject)=>{
      const timer=setTimeout(()=>{ws.removeEventListener("message",receive);reject(new Error("浏览器命令超时"));},5000);
      function receive(event:MessageEvent){const response=JSON.parse(String(event.data));if(response.id!==id)return;
        clearTimeout(timer);ws.removeEventListener("message",receive);
        if(response.error)reject(new Error("浏览器命令失败"));else resolve(response.result);}
      ws.addEventListener("message",receive);ws.send(JSON.stringify({id,method,params}));
    });
  }
  async function evaluate(expression:string){
    const result=await command("Runtime.evaluate",{expression,returnByValue:true});assert.equal(result.exceptionDetails,undefined);
    return (result.result as {value:unknown}).value;
  }
  await command("Page.navigate",{url:origin+"/#/forecasts"});
  await until(async()=>await evaluate("!!document.querySelector('#access-code')")?true:undefined);
  await evaluate("document.querySelector('#access-code').value="+JSON.stringify(code)+";document.querySelector('#access-code').form.requestSubmit()");
  const href="#/forecasts/"+view.run_id,detailLink="document.querySelector('a[href=\""+href+"\"]')";
  await until(async()=>await evaluate("!!"+detailLink)?true:undefined);
  await evaluate(detailLink+".click()");
  await until(async()=>await evaluate("document.querySelectorAll('tbody tr').length===4")?true:undefined);
  const text=String(await evaluate("document.querySelector('main').innerText"));
  assert.ok(text.includes("缺此版本原件")&&text.includes("已受理调查提案")&&text.includes(view.candidate_sha));
  await evaluate("Array.from(document.querySelectorAll('a')).find(a=>a.textContent.includes('返回调查列表')).click()");
  await until(async()=>await evaluate("!!"+detailLink)?true:undefined);
});
