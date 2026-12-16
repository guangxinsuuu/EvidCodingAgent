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
import {baselineHistoryFacts,baselineHistoryProfile,buildForecastTask,forecastProfile,keyProbeFacts,keyProbeProfile} from "@egap/verify-runtime/review-inputs";
import {attachKeyProbeHandoff} from "./r6-key-probe-handoff.js";
import {keyProbeFixture} from "./r6-key-probe-test-fixture.js";
import {httpReviewFixture} from "./r6-http-review-test-fixture.js";
import {projectHttpReviewHandoff} from "./r6-http-review-handoff.js";
import {readAdmissionEvidence} from "./r6-admission-readback.js";
import {installAdmissionFixture} from "./r6-admission-test-fixture.js";
import {assessHttpChoice,httpReplayFacts,httpReplayProfile} from "@egap/verify-runtime/review-inputs";
import {loadFrozenForecastSource} from "./forecast-review-routes.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {projectForecastHandoff} from "./r6-forecast-handoff.js";
import {compareR6Forecast} from "./r6-forecast-review.js";
import {forecastFixture} from "./r6-forecast-test-fixture.js";
import {baselineHistoryFixture} from "./r6-baseline-history-test-fixture.js";
import {compareR6BaselineHistory} from "./r6-baseline-history.js";
import {attachHistoryHandoff} from "./r6-history-handoff.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";
import type {Actor} from "./types.js";

function packetFixture(unmatched:boolean,accepted:boolean,review?:ReturnType<typeof compareR6Forecast>){
  const f=forecastFixture(unmatched),r=review??compareR6Forecast(f.review,f.source,f.installation);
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

function supplementFixture(){
  const f=baselineHistoryFixture();
  const history=compareR6BaselineHistory(f.sources,f.prior,f.repairSpecs),facts=baselineHistoryFacts(history),ref="read:"+randomUUID();
  const intake={run_id:reviewRunId(baselineHistoryProfile,facts.plan_run_id,facts.history_sha256),plan_run_id:facts.plan_run_id,
    candidate_sha:facts.candidate_sha,review_sha256:facts.forecast_review_sha256,source_mode:"SEPARATE_NATIVE_RUNS",
    source_readback_sha256:facts.history_sha256,run_status:"STOPPED",stop_reason:"HISTORICAL_BASELINE_OBSERVED",event_seq:5,
    reads_used:1,model_calls:0,known_prompt_tokens:0,known_output_tokens:0,model_origin:null,followup:null,
    exact_read_refs:[ref],baseline_history:{receipt_ref:ref,...facts},business_dispatched:false,release_authorized:false,
    final_eligible:false,current_candidate_coverage:[]};
  return {original:packetFixture(true,true,f.sources.comparison),extra:{schema_version:1,kind:"FROZEN_R6_BASELINE_SUPPLEMENT",history,intake}};
}

function methodFixture(parent:ReturnType<typeof projectForecastHandoff>,extra:ReturnType<typeof supplementFixture>["extra"]){
  const h=attachHistoryHandoff(parent,extra),b=extra.history.requested_baseline,c=extra.history.repair_candidate;
  const f=keyProbeFixture({kind:"R6_HISTORY_QUERY_PROBE_INPUT",packet_sha256:digest(extra),history_sha256:h.history_sha256,receipt_ref:h.receipt_ref,
    intake_run_id:h.intake_run_id,plan_run_id:h.plan_run_id,plan_binding_sha256:h.plan_binding_sha256,baseline:{commit:b.commit,tree:b.tree},
    candidate:{commit:c.commit,tree:c.tree},requires_paired_service_recheck:true});
  const facts=keyProbeFacts(f.raw),ref="read:"+randomUUID();
  const intake={...extra.intake,status:"PLAN_FORECAST_FOLLOWUP_SNAPSHOT",run_id:reviewRunId(keyProbeProfile,h.plan_run_id,f.resultSha),
    source_mode:"MATCHED_PRODUCT_METHOD_EXPERIMENT",stop_reason:"MATCHED_KEY_PROBE_OBSERVED",source_readback_sha256:f.resultSha,exact_read_refs:[ref],
    key_probe_observation:{receipt_ref:ref,...facts}};
  return {schema_version:1,kind:"FROZEN_R6_MATCHED_METHOD_SUPPLEMENT",history_packet_sha256:digest(extra),material:f.raw,intake};
}
test("补件只绑定请求 C0 的原调查；重写保护字段、观察或来源都会拒绝",async t=>{
  const {original,extra}=supplementFixture(),parent=projectForecastHandoff(original);
  const v=attachHistoryHandoff(parent,extra);
  assert.deepEqual(v.rows.map(x=>x.repair_before),[true,false]);assert.equal(v.requested_pair_executed,false);
  assert.throws(()=>attachHistoryHandoff(projectForecastHandoff(packetFixture(false,false)),extra),/INVALID/);
  for(const patch of [{release_authorized:true},{exact_read_refs:["read:"+randomUUID()]},{model_calls:1},
    {baseline_history:{...extra.intake.baseline_history,identical_scenarios:true}}])
    assert.throws(()=>attachHistoryHandoff(parent,{...extra,intake:{...extra.intake,...patch}}),/INVALID/);
  const directory=await mkdtemp(join(await realpath(tmpdir()),"egap-qa-supplement-"));t.after(()=>rm(directory,{recursive:true,force:true}));
  const registration_file=join(directory,"registration.private.json"),packet_file=join(directory,"original.private.json"),
    history_file=join(directory,"history.private.json");
  const registration={schema_version:2,tenant_id:"tenant",reviewer_actor_id:"qa",run_id:parent.run_id,
    packet_sha256:digest(original),packet_file,history_sha256:digest(extra),history_file};
  const put=(p:string,value:unknown)=>writeFile(p,JSON.stringify(value),{mode:0o600});
  await put(packet_file,original);await put(history_file,extra);await put(registration_file,registration);
  const source=await loadFrozenForecastSource(registration_file),detail=await source.read();
  const {history_supplement:attached,...asOf}=detail;assert.deepEqual(attached,v);assert.deepEqual(asOf,parent);
  await put(history_file,{...extra,invalid:true});await assert.rejects(source.read(),/PACKET_CHANGED/);
  await put(history_file,extra);await put(registration_file,{...registration,reviewer_actor_id:"different"});
  await assert.rejects(source.read(),/REGISTRATION_CHANGED/);
});

/** 用父方法的回执构造这条测试证据链；HTTP 原件与模型提案各自携带独立的权限与阶段。 */
function httpFixture(method:ReturnType<typeof attachKeyProbeHandoff>,pin:string){
  const {material_sha256:_ignore,...base}=httpReviewFixture();
  const raw={...base,plan_run_id:method.plan_run_id,plan_binding_sha256:method.plan_binding_sha256,method_intake_run:method.intake_run_id,
    method_read_ref:method.receipt_ref,method_result_sha256:method.result_sha256,baseline_sha:method.baseline_sha,candidate_sha:method.candidate_sha};
  const material={...raw,material_sha256:digest(raw)},f=httpReplayFacts(material),ref="read:"+randomUUID();
  const snapshot={status:"PLAN_FORECAST_FOLLOWUP_SNAPSHOT",run_id:reviewRunId(httpReplayProfile,f.plan_run_id,f.result_sha256),
    plan_run_id:f.plan_run_id,candidate_sha:f.candidate_sha,source_mode:"MATCHED_HTTP_REPLAY",review_sha256:method.review_sha256,source_readback_sha256:f.result_sha256,
    run_status:"ACTIVE",stop_reason:null,event_seq:4,reads_used:1,model_calls:0,known_prompt_tokens:0,known_output_tokens:0,model_decisions:[],
    exact_read_refs:[ref],http_observation:{...f,read_receipt_ref:ref,material_ref:"http-replay:"+f.result_sha256},http_followup:null,followup:null,
    model_origin:null,business_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  return {schema_version:1,kind:"FROZEN_R6_HTTP_REVIEW",method_packet_sha256:pin,material,snapshot};
}
test("HTTP 交接区分未决快照、结算提案及无结论终态；只在相同原调查逐层安装",async t=>{
  const {original,extra}=supplementFixture(),parent=projectForecastHandoff(original),packet=methodFixture(parent,extra);
  const method=attachKeyProbeHandoff(parent,extra,packet),pin=digest(packet),http=httpFixture(method,pin),s=http.snapshot;
  const h=projectHttpReviewHandoff(method,pin,http);assert.equal(h.decision_state,"ORIGINAL_RECEIVED");assert.equal(h.pairs.length,12);assert.equal(h.followup,null);
  const choice={row_ref:"OTHER_TICKET_REEVALUATED.ORIGINAL_KEY",baseline_status:202,candidate_status:202,baseline_result:"J1",candidate_result:"OTHER_J2",next_step:"REFER_SCOPED_REGRESSION"} as const;
  const accepted=assessHttpChoice(s.http_observation,choice).proposal;assert(accepted);
  const done={...s,run_status:"PLANNED",stop_reason:"EVIDENCE_RESPONSE_PROPOSED",model_calls:1,known_prompt_tokens:10,http_followup:accepted,
    model_decisions:[{call_status:"COMPLETED",action_kind:"PROPOSE_EVIDENCE_RESPONSE",operation_status:"COMPLETED",applied:true,error_code:null}]};
  assert.equal(projectHttpReviewHandoff(method,pin,{...http,snapshot:done}).followup?.row_ref,choice.row_ref);
  for(const invalid of [{...s,run_id:randomUUID()},{...s,exact_read_refs:[method.receipt_ref]},{...s,model_calls:1},
    {...s,final_eligible:true},{...done,http_followup:{...accepted,candidate_result:"J1"}},{...done,run_status:"ACTIVE"}])
    assert.throws(()=>projectHttpReviewHandoff(method,pin,{...http,snapshot:invalid}),/INVALID/);
  assert.throws(()=>projectHttpReviewHandoff({...method,receipt_ref:"read:"+randomUUID()},pin,http),/INVALID/);
  const stopped={...s,run_status:"STOPPED",stop_reason:"NO_PROGRESS_LIMIT",model_calls:1,
    model_decisions:[{call_status:"COMPLETED",action_kind:"PROPOSE_EVIDENCE_RESPONSE",operation_status:"REJECTED",applied:true,error_code:"HTTP_REPLAY_CHOICE_MISMATCH"}]};
  assert.equal(projectHttpReviewHandoff(method,pin,{...http,snapshot:stopped}).decision_state,"CLOSED_WITHOUT_PROPOSAL");
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-http-install-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const install={schema_version:4,tenant_id:"tenant",reviewer_actor_id:"qa",run_id:parent.run_id,packet_file:join(dir,"original"),packet_sha256:digest(original),
    history_file:join(dir,"history"),history_sha256:digest(extra),method_file:join(dir,"method"),method_sha256:pin,http_file:join(dir,"http"),http_sha256:digest(http)};
  for(const [p,obj] of [[install.packet_file,original],[install.history_file,extra],[install.method_file,packet],[install.http_file,http],[join(dir,"install"),install]] as const)
    await writeFile(p,JSON.stringify(obj),{mode:0o600});
  const registered=await loadFrozenForecastSource(join(dir,"install"));assert.deepEqual((await registered.read()).http_supplement,h);
  await writeFile(install.http_file,JSON.stringify({...http,snapshot:done}));await assert.rejects(registered.read(),/PACKET_CHANGED/);
});
test("冻结事务原件可独立复核，跨调查、复用 XID 或多算 outbox 均不能生成排查线索",async t=>{
  const {original,extra}=supplementFixture(),parent=projectForecastHandoff(original),packet=methodFixture(parent,extra),methodPin=digest(packet);
  const method=attachKeyProbeHandoff(parent,extra,packet),httpPacket=httpFixture(method,methodPin);
  const http=projectHttpReviewHandoff(method,methodPin,httpPacket),httpPin=digest(httpPacket);
  const base=await mkdtemp(join(await realpath(tmpdir()),"egap-tx-handoff-"));t.after(()=>rm(base,{recursive:true,force:true}));
  for(const damage of [undefined,"OUTBOX","XID","PARENT","BODY","MISSING_QUERY","UNREAD_KEY","MISSING_KEY"] as const){
    const dir=join(base,damage??"normal"),{pin,resultPin}=await installAdmissionFixture(dir,http,httpPin,methodPin,damage);
    const read=()=>readAdmissionEvidence(http,httpPin,methodPin,pin,resultPin,dir);
    if(damage&&damage!=="BODY"&&damage!=="MISSING_KEY"){await assert.rejects(read(),/BINDING_INVALID/);continue;}
    const view=await read();assert.deepEqual(view.observed.baseline_observed,["J1","J1","J1"]);
    assert.equal(view.investigation?.symbol??null,damage?null:"IntegrationStore.operation");
    assert.equal(view.rows[1]!.agrees_with_http,damage!=="BODY");assert.equal(view.repair_authorized,false);assert.deepEqual(view.current_candidate_coverage,[]);
    const trace=view.rows[2]!.lookup_trace.candidate;
    assert.equal(trace.saved_key.rows,damage==="MISSING_KEY"?0:1);
    assert.equal(trace.related_job?.rows??null,damage==="MISSING_KEY"?null:0);
    assert.equal(view.rows[1]!.lookup_trace.candidate.related_job?.rows,1);
    await assert.rejects(readAdmissionEvidence({...http,intake_run_id:randomUUID()},httpPin,methodPin,pin,resultPin,dir),/BINDING_INVALID/);
    await writeFile(join(dir,pin,"candidate","OTHER_TICKET_REEVALUATED.started.private.json"),"{}");await assert.rejects(read(),/BINDING_INVALID/);
  }
});
test("方法对照的安装、旧补件与新回执各自绑定；同候选不同调查或篡改均停止交付",async t=>{
  const {original,extra}=supplementFixture(),parent=projectForecastHandoff(original),packet=methodFixture(parent,extra);
  const h=attachKeyProbeHandoff(parent,extra,packet);
  assert.equal(h.pairs.length,12);assert.equal(h.pairs.filter(p=>p.relation==="CANDIDATE_REGRESSION").length,1);
  assert.deepEqual([h.matched_controls,h.scoped_counterexamples,h.method_calls,h.product_selects],[12,1,24,36]);
  assert.throws(()=>attachKeyProbeHandoff({...parent,run_id:randomUUID()},extra,packet),/INVALID/);
  for(const patch of [{final_eligible:true},{model_calls:1},{exact_read_refs:extra.intake.exact_read_refs},
    {key_probe_observation:{...packet.intake.key_probe_observation,matched_controls:99}}])
    assert.throws(()=>attachKeyProbeHandoff(parent,extra,{...packet,intake:{...packet.intake,...patch}}),/INVALID/);
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-method-handoff-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const packet_file=join(dir,"original"),history_file=join(dir,"history"),method_file=join(dir,"method"),cfg=join(dir,"install");
  const put=(p:string,v:unknown)=>writeFile(p,JSON.stringify(v),{mode:0o600});
  const reg={schema_version:3,tenant_id:"tenant",reviewer_actor_id:"qa",run_id:parent.run_id,packet_file,packet_sha256:digest(original),
    history_file,history_sha256:digest(extra),method_file,method_sha256:digest(packet)};
  await put(packet_file,original);await put(history_file,extra);await put(method_file,packet);await put(cfg,reg);
  const source=await loadFrozenForecastSource(cfg),detail=await source.read();assert.deepEqual(detail.method_supplement,h);
  await put(method_file,{...packet,history_packet_sha256:digest("other")});await assert.rejects(source.read(),/PACKET_CHANGED/);
  await put(method_file,packet);await put(cfg,{...reg,method_file:history_file});await assert.rejects(source.read(),/REGISTRATION_CHANGED/);
});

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
  skip:!process.env.EGAP_REVIEW_TEST_CHROME,timeout:70_000,
},async t=>{
  const {original,extra}=supplementFixture(),parent=projectForecastHandoff(original);
  const packet=methodFixture(parent,extra),method=attachKeyProbeHandoff(parent,extra,packet),pin=digest(packet);
  const packetHttp=httpFixture(method,pin),httpPin=digest(packetHttp),http=projectHttpReviewHandoff(method,pin,packetHttp);
  const proofDir=await mkdtemp(join(await realpath(tmpdir()),"egap-browser-admission-"));t.after(()=>rm(proofDir,{recursive:true,force:true}));
  const tx=await installAdmissionFixture(proofDir,http,httpPin,pin);
  const view={...parent,history_supplement:attachHistoryHandoff(parent,extra),method_supplement:method,http_supplement:http,
    admission_supplement:await readAdmissionEvidence(http,httpPin,pin,tx.pin,tx.resultPin,proofDir)};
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
  async function until<T>(read:()=>Promise<T|undefined>,limitMs=10_000){
    const deadline=performance.now()+limitMs;
    while(performance.now()<deadline){
      if(chrome.exitCode!==null||chrome.signalCode!==null)throw new Error("验收浏览器提前退出："+(chrome.exitCode??chrome.signalCode));
      const value=await read();if(value!==undefined)return value;await delay(100);
    }
    throw new Error("验收浏览器等待超时："+limitMs+"ms");
  }
  // 共享 Runner 首次启动 Chrome 比后续页面导航慢，单独留出启动时间。
  const devPort=await until(async()=>{try{return (await readFile(join(dir,"DevToolsActivePort"),"utf8")).split("\n")[0]||undefined;}catch{return;}},30_000);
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
  await until(async()=>await evaluate(`!!document.querySelector('table[aria-label="产品方法同输入对照"]')`)?true:undefined);
  const text=String(await evaluate("document.querySelector('main').innerText"));
  assert.ok(text.includes("缺此版本原件")&&text.includes("已受理调查提案")&&text.includes(view.candidate_sha));
  assert.ok(text.includes("补充取得的 C0 历史原件")&&text.includes(view.history_supplement.receipt_ref)&&
    text.includes("2026-02-01T00:00:00Z")&&text.includes("同条件配对复验"));
  assert.ok(text.includes("仅另一张工单重评后")&&text.includes("另一张工单的 J2")&&text.includes("C1 新增偏离")&&text.includes(view.method_supplement.receipt_ref));
  await evaluate("Array.from(document.querySelectorAll('summary')).find(s=>s.textContent.includes('查看负对照')).click()");
  assert.equal(await evaluate("document.querySelector('details[open] tbody').rows.length"),6);
  assert.ok(String(await evaluate("document.querySelector('details[open]').innerText")).includes("指纹冲突"));
  assert.ok(text.includes("202 · 另一张工单的 J2")&&text.includes("已收取原件，等待模型选择")&&text.includes(view.http_supplement.receipt_ref));
  assert.ok(text.includes("原生受理与事务恢复")&&text.includes("IntegrationStore.operation")&&text.includes(view.admission_supplement.result_sha256));
  await evaluate("Array.from(document.querySelectorAll('summary')).find(s=>s.textContent.includes('查看两版 SQL 命中行数')).click()");
  const rowCells=await evaluate(`Array.from(document.querySelector('table[aria-label="两次查找的分步回执"] tbody').rows,r=>Array.from(r.cells,c=>c.innerText))`);
  assert(Array.isArray(rowCells));assert.equal(rowCells.length,6);
  assert.deepEqual(rowCells[3],["另一工单重评后 · 原键","C1","1 行","1 行","另一张工单的 J2"]);
  assert.deepEqual(rowCells[5],["另一工单重评后 · 备用键","C1","1 行","0 行","本工单 J1"]);
  await evaluate("Array.from(document.querySelectorAll('summary')).find(s=>s.textContent.includes('查看 HTTP 身份与冲突对照')).click()");
  assert.equal(await evaluate(`document.querySelector('table[aria-label="HTTP 身份与冲突对照"] tbody').rows.length`),6);
  assert.ok(String(await evaluate("document.querySelector('main').innerText")).includes("身份核查 0 次，产品查询 0 次"));
  await evaluate("Array.from(document.querySelectorAll('a')).find(a=>a.textContent.includes('返回调查列表')).click()");
  await until(async()=>await evaluate("!!"+detailLink)?true:undefined);
});
