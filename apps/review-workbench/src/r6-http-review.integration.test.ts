import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {join,resolve} from "node:path";
import {test} from "node:test";
import {httpReplayKind,type HttpReplayChoice} from "@egap/contracts";
import {Runtime} from "@egap/verify-runtime";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {assessHttpChoice,buildHttpReplayTask,digest,httpCases,httpReplayFacts,httpReplayProfile,httpReplayScope,keyStages,observedHttpReplay,type Json,type RunState} from "@egap/verify-runtime/review-inputs";
import {McpArchiveReader,RegisteredArchive,createBoundedReadMcpServer} from "./evidence-mcp.js";
import {launchGraph} from "./evidence-worker.js";
import {McpReadJournal} from "./mcp-read-journal.js";

type Variant="NEW"|"CONTROL"|"INHERITED"|"HEALTHY";
const rowId=(stage:number,caseIndex:number)=>keyStages[stage]+"."+httpCases[caseIndex];
/** 合成协议样本可移动退化位置或使控制失效，防止门禁把公开案例的一行写成答案。 */
function fixture(variant:Variant="NEW",introducedAt=2){
  const cases=keyStages.flatMap((stage,i)=>httpCases.map((_,j)=>{
    function arm(candidate:boolean){
      const expected=["J1","J1","OPERATION_KEY_CONFLICT","UNAUTHORIZED"][j]!;
      let observed=expected;
      if(j===1&&i===0&&variant!=="HEALTHY")observed="J2";
      if(j===0&&i===introducedAt&&candidate&&(variant==="NEW"||variant==="CONTROL"))observed="OTHER_J2";
      const controlLost=variant==="CONTROL"&&j===3&&i===1&&candidate;
      return {http_status:[202,202,409,401][j]!,observed,identity_checks:j===3?0:1,
        product_lookups:controlLost?1:j===3?0:1,receipt_sha256:digest({stage,j,candidate,variant})};
    }
    return {row_ref:rowId(i,j),baseline:arm(false),candidate:arm(true)};
  }));
  const raw={kind:httpReplayKind,scope:httpReplayScope,identity_source:"INJECTED_TEST_IDENTITY",plan_run_id:randomUUID(),plan_binding_sha256:"1".repeat(64),
    method_intake_run:randomUUID(),method_read_ref:"read:"+randomUUID(),method_result_sha256:"2".repeat(64),plan_sha256:"3".repeat(64),result_sha256:"4".repeat(64),
    baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),cases,full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  return {...raw,material_sha256:digest(raw)};
}
function observed(raw:ReturnType<typeof fixture>){
  const task=buildHttpReplayTask(raw),m=task.materials[0]!,id="read:"+randomUUID();
  const receipt={status:"COMPLETED",transport:"MCP_HTTP_REPLAY",read_origin:"MATCHED_HTTP_ORIGINAL",proves_scoped_execution_observations:true,
    proves_current_business_behavior:false,start_line:1,end_line:1,material_ref:m.material_ref,candidate_epoch:1,receipt_ref:id,
    source_sha256:m.sha256,fragment_sha256:m.sha256,content:m.content};
  const state={candidate_epoch:1,read_receipts:[receipt]} as unknown as RunState;
  const facts=observedHttpReplay(task,state);assert(facts);
  return {facts,task,state,receipt};
}
const choice=(row_ref:string,baseline_result:string,candidate_result:string,next_step:HttpReplayChoice["next_step"],status=202):HttpReplayChoice=>({
  row_ref,baseline_status:status,candidate_status:status,baseline_result,candidate_result,next_step});

test("HTTP 门禁按本轮实际行选择；跨候选、旧回执、只看 202、忽略失败对照均不能推进",()=>{
  const raw=fixture("NEW",1),{facts,task,state,receipt}=observed(raw);
  for(const fields of [{transport:"MCP_KEY_PROBE"},{candidate_epoch:2},{read_origin:"OTHER"},{content:"{}"},{fragment_sha256:"0".repeat(64)}]){
    assert.equal(observedHttpReplay(task,{...state,read_receipts:[{...receipt,...fields}]}),undefined);
  }
  assert.equal(observedHttpReplay(task,{...state,read_receipts:[]}),undefined);
  assert.throws(()=>httpReplayFacts({...raw,cases:raw.cases.slice(1)}));
  const exact=choice(rowId(1,0),"J1","OTHER_J2","REFER_SCOPED_REGRESSION");
  for(const step of ["REFER_SCOPED_REGRESSION","REQUEST_SERVICE_RECHECK"] as const){
    const accepted=assessHttpChoice(facts,{...exact,next_step:step}).proposal;
    assert.equal(accepted?.receipt_ref,receipt.receipt_ref);assert.equal(accepted?.final_eligible,false);
  }
  assert(assessHttpChoice(facts,{...exact,candidate_result:"J1"}).issues.includes("RECHECK_RESPONSE_JOB_OR_ERROR_FOR_BOTH_VERSIONS"));
  assert(assessHttpChoice(facts,{...exact,candidate_status:409}).issues.includes("RECHECK_BOTH_HTTP_STATUSES"));
  assert(assessHttpChoice(facts,choice(rowId(0,1),"J2","J2","TRACE_SHARED_MISMATCH")).issues.includes("COMPARE_NEW_AND_PREEXISTING_FAILURES"));
  const control=observed(fixture("CONTROL",1)).facts;
  assert(assessHttpChoice(control,exact).issues.includes("CHECK_THE_FAILED_CONTROL_FIRST"));
  assert(assessHttpChoice(control,choice(rowId(1,3),"UNAUTHORIZED","UNAUTHORIZED","INVESTIGATE_CONTROL",401)).proposal);
  assert(assessHttpChoice(observed(fixture("INHERITED")).facts,choice(rowId(0,1),"J2","J2","TRACE_SHARED_MISMATCH")).proposal);
  const healthy=observed(fixture("HEALTHY")).facts;
  assert(!assessHttpChoice(healthy,choice(rowId(0,0),"J1","J1","REFER_SCOPED_REGRESSION")).proposal);
  assert(assessHttpChoice(healthy,choice(rowId(0,0),"J1","J1","REQUEST_SERVICE_RECHECK")).proposal);
});

const db=process.env.EGAP_VERIFY_TEST_DATABASE_URL;
test("Python Graph 先取单一原件再暂停，同一 Run 重启后由模型协议替身修正选择，保留两个决策和真实 MCP 回执",
  {skip:!db,timeout:35_000},async t=>{
    const raw=fixture("NEW",1),task=buildHttpReplayTask(raw),id=randomUUID(),token=randomBytes(32).toString("hex");
    const root=resolve("artifacts");await mkdir(root,{recursive:true,mode:0o700});
    const dir=await realpath(await mkdtemp(join(root,"test-http-react-"))),tokenFile=join(dir,"run.private");
    await writeFile(tokenFile,token,{mode:0o600});let posted=0,sourceReads=0;
    const archive=new RegisteredArchive();archive.register(id,task.materials);
    const authorize=async (run:string)=>{assert.equal(run,id);};
    const journal=new McpReadJournal(dir,id,digest(task),task.materials,1,()=>authorize(id));
    const mcp=createBoundedReadMcpServer(journal.wrap({list:r=>archive.list(r),read:r=>{sourceReads++;return archive.read(r);}}),token,"http_replay");
    const source=await mcp.listen({host:"127.0.0.1",port:0});
    const observedPrompts:Json[]=[];
    const provider=createServer(async(req,res)=>{
      if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"http-protocol",digest:"a".repeat(64)}]}));return;}
      let rawRequest="";for await(const chunk of req)rawRequest+=chunk.toString();
      const view=JSON.parse(JSON.parse(rawRequest).messages[1].content).context_view;observedPrompts.push(view);posted++;
      const picked=posted===1?choice(rowId(0,1),"J2","J2","TRACE_SHARED_MISMATCH"):choice(rowId(1,0),"J1","OTHER_J2","REQUEST_SERVICE_RECHECK");
      const proposal={action_kind:"PROPOSE_EVIDENCE_RESPONSE",unresolved_questions:["原键得到哪张工单的响应？"],expected_information:"核实版本差异。",
        rationale:"两版接收请求后仍须核对响应归属。",payload:{receipt_ref:view.observations.read_receipt_ref,http_replay_choice:picked}};
      res.end(JSON.stringify({model:"http-protocol",done:true,message:{content:JSON.stringify(proposal)},prompt_eval_count:40,eval_count:20}));
    });
    await new Promise<void>(done=>provider.listen(0,"127.0.0.1",done));const p=provider.address();assert(p&&typeof p==="object");
    const config={databaseUrl:db!,plannerPrompt:httpReplayProfile,componentEvidenceReview:{runId:id,inputSha256:digest(task)},
      componentReadReceiptRecovery:"MCP_READ_RECEIPT_V1" as const,assertEvidenceDispatchAllowed:authorize,
      model:{name:"http-protocol",digest:"a".repeat(64),endpoint:"http://127.0.0.1:"+p.port,timeoutMs:3000,maxOutputTokens:1400},
      evidenceReadPort:new McpArchiveReader(source+"/mcp",token,3000,"component.read_http_replay")};
    let runtime=new Runtime(config),api=createVerifyServer(runtime),address=await api.listen({host:"127.0.0.1",port:0});
    t.after(async()=>{
      await api.close();try{for(const table of ["events","outbox","operations","calls","runs"])await runtime.store.pool.query(
        "DELETE FROM verify_runtime."+table+" WHERE "+(table==="runs"?"id":"run_id")+"=$1",[id]);}
      finally{await runtime.close();await mcp.close();journal.close();provider.closeAllConnections();
        await new Promise<void>(done=>provider.close(()=>done()));await rm(dir,{recursive:true,force:true});}
    });
    await runtime.store.migrate();await runtime.acceptRun(task,token,{model_calls:2,reads:1,no_progress:2},id);
    const invoke=async(singleStep:boolean)=>{
      const report=join(dir,randomUUID()+".private.json");
      await launchGraph({runtime_origin:address,run_id:id,token_file:tokenFile,output_file:report,singleStep});
      const recorded=JSON.parse(await readFile(report,"utf8"));assert.equal(recorded.run_id,id);return recorded.outcome as string;
    };
    await invoke(true);
    const first=await runtime.reconcileProjection(id);assert.equal(first.status,"ACTIVE");assert.equal(first.model_calls_used,0);
    assert.equal(posted,0);assert.equal(sourceReads,1);const original=(first.read_receipts as Json[])[0]!;assert.equal(original.read_origin,"MATCHED_HTTP_ORIGINAL");
    await api.close();await runtime.close();runtime=new Runtime(config);api=createVerifyServer(runtime);address=await api.listen({host:"127.0.0.1",port:0});
    await invoke(false);
    const final=await runtime.reconcileProjection(id);
    assert.equal(posted,2);assert.equal(sourceReads,1);assert.equal(final.stop_reason,"EVIDENCE_RESPONSE_PROPOSED");assert.deepEqual(final.current_candidate_coverage,[]);
    const ops=(await runtime.store.pool.query("SELECT status,result FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at,id",[id])).rows;
    assert.deepEqual(ops.map(o=>o.status),["COMPLETED","REJECTED","COMPLETED"]);
    assert(ops[1].result.issues.includes("COMPARE_NEW_AND_PREEXISTING_FAILURES"));assert.equal(ops[2].result.http_followup.receipt_ref,original.receipt_ref);
    assert.equal(ops[2].result.http_followup.application,"PROPOSAL_ONLY");assert.equal(ops[2].result.http_followup.release_authorized,false);
    const revision=observedPrompts[1]!.revision as {issues:string[]};assert(revision.issues.includes("COMPARE_NEW_AND_PREEXISTING_FAILURES"));
    assert(!JSON.stringify(observedPrompts).includes("CANDIDATE_REGRESSION"));
    await invoke(false);assert.equal((await runtime.reconcileProjection(id)).event_seq,final.event_seq);assert.equal(posted,2);
  });
