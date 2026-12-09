import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir,writeFile,readFile,rm} from "node:fs/promises";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {join} from "node:path";
import {Runtime,type RuntimeConfig} from "@egap/verify-runtime";
import {createVerifyServer} from "@egap/verify-runtime/server";
import type {Json} from "@egap/verify-runtime/review-inputs";
import {launchGraph} from "./evidence-worker.js";
import {McpPhaseResultSource} from "./phase-result-source.js";
import {createPhaseResultMcpServer,McpPhaseResultReader} from "./phase-result-mcp.js";
import {findingFixture} from "./phase-finding-test-fixtures.js";

const faults={none:null,automatic_intake:null,bound_rule_intake:null,bound_rule_budget:null,no_progress_close:null,intake_unknown:null,wrong_basis:"FINDING_BASIS_STALE",closing_rejection:"FINDING_BASIS_STALE",missing_original:"FINDING_ORIGINAL_REFERENCES_REQUIRED",
  scope:"FINDING_REQUIREMENT_SCOPE_INVALID",hypothesis_update:"FINDING_HYPOTHESIS_UPDATE_NOT_ALLOWED",revoked:null,report_unknown:null};

for(const fault of Object.keys(faults) as (keyof typeof faults)[])test("PG + MCP + Graph 限定 Finding、有限纠正与恢复: "+fault,
  {skip:!process.env.EGAP_REVIEW_TEST_DATABASE_URL,timeout:40_000},async t=>{
  // 真实基础设施 + 合成 Provider/QA。此测试证明协议与事务，不声称模型发现缺陷。
  const f=findingFixture(),task=await f.assemble(),id=f.grant.review_run_id,token=randomUUID()+randomUUID();
  const boundRule=fault==="bound_rule_intake"||fault==="bound_rule_budget"||fault==="no_progress_close";
  const automaticIntake=boundRule||fault==="automatic_intake"||fault==="intake_unknown"||fault==="report_unknown";
  const contexts:Json[]=[],bodies:Json[]=[];let reportAttempts=0;
  let sawRecallOnly=false;
  const model=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"finding-protocol-stub",digest:"f".repeat(64)}]}));return;}
    let text="";for await(const chunk of req)text+=String(chunk);
    const request=JSON.parse(text),view=JSON.parse(request.messages[1].content).context_view as Json;contexts.push(view);
    if(fault==="bound_rule_intake"){
      const navigation=view.read_navigation as Json;
      const windows=(view.material_index as Json[]).flatMap(row=>row.read_windows as Json[]);
      const descriptors=(request.format.oneOf as Json[]).map(branch=>branch.properties as Json);
      const read=descriptors.find(branch=>(branch.action_kind as Json).const==="READ");
      const refs=(((read?.payload as Json|undefined)?.properties as Json|undefined)?.window_ref as Json|undefined)?.enum;
      sawRecallOnly=navigation.mode==="RECALL_ONLY"&&windows.length>0&&windows.every(window=>window.purpose==="RECALL_RECEIPT")&&
        Array.isArray(refs)&&refs.length===windows.length&&windows.every(window=>refs.includes(window.window_ref));
    }
    const basis=(view.finding_assessment as Json|undefined)?.basis as Json|undefined;
    const initial=!(view.hypotheses as unknown[]).length;
    const restricted=(view.investigation_focus as Json).restricted_material_refs as string[]|null;
    const recall=fault==="no_progress_close"&&contexts.length<=2;
    const material=(view.material_index as Json[]).find(m=>(recall||(restricted??[]).includes(String(m.material_ref)))&&
      (m.read_windows as unknown[]).length);
    const openDirection=initial&&!basis;
    const action=recall?"READ":openDirection?"UPDATE_DIRECTION":basis?"REPORT_FINDING":material?"READ":"STOP";
    const refs=basis?basis.evidence_material_refs as string[]:["diff:change"];
    const body:Json={action_kind:action,requirement_refs:["R6"],hypothesis_refs:initial?[]:["H1"],evidence_refs:refs,
      expected_information:"核对当前候选违反哪项已绑定规则，保留未决根因",rationale:"原始实验观察和规则绑定支持限定问题，模型解释不签发业务结论",
      decision_frame:{unresolved_questions:[{id:"Q1",question:"新事实是否保留了新评估义务？",why_unresolved:"根因与相邻行为仍需独立调查",evidence_refs:refs}],
        selected_question_id:"Q1",outcome_branches:[{observation:"原件支持行为反例",implication:"登记限定问题供人员审查",next_action:"REPORT_FINDING"},
          {observation:"证据不完整",implication:"补充原始观察",next_action:"READ"}]},
      payload:action==="READ"?{window_ref:(material!.read_windows as Json[])[0]!.window_ref}:openDirection?{focus:"H1"}:
        basis?{version:1,basis_ref:basis.ref,summary:"当前候选在已登记主场景未生成新 Job。",
          unresolved_causes:["需要进一步核对准入条件和重试键；尚未定位代码根因。"]}:{reason:"TEST_UNEXPECTED_GAP"},
      ...(openDirection?{hypothesis_updates:[{id:"H1",statement:"候选准入变化可能复用了旧 Job",status:"OPEN",evidence_refs:["diff:change"]}]}:
        action==="REPORT_FINDING"?{}:{hypothesis_updates:[]})};
    if(action==="REPORT_FINDING") {
      reportAttempts++;
      assert.ok((view.allowed_actions as string[]).includes(action));
      assert.match(request.messages[0].content,/REPORT_FINDING is available only/);
      if(fault==="bound_rule_intake"||fault==="no_progress_close") {
        const branch=(request.format.oneOf as Json[]).find(item=>((item.properties as Json).action_kind as Json).const===action)!;
        for(const field of ["requirement_refs","evidence_refs"]) {
          assert.equal(Object.hasOwn(branch.properties as Json,field),false);
          delete body[field];
        }
      }
      if(fault==="report_unknown"){
        // 第三次模型请求已收到。主动关闭连接，让 Runtime 保留原派发和已证实的独立观察。
        res.destroy();
        return;
      }
      if(reportAttempts===1) {
        if(fault==="wrong_basis"||fault==="closing_rejection")(body.payload as Json).basis_ref="finding-basis:"+"0".repeat(64);
        if(fault==="missing_original")body.evidence_refs=refs.slice(1);
        if(fault==="scope")body.requirement_refs=[];
        if(fault==="hypothesis_update")body.hypothesis_updates=[{id:"H1",statement:"模型试图将根因同时改成已确定",status:"SUPPORTED",evidence_refs:["diff:change"]}];
        if(fault==="revoked")f.deny();
      }
    }
    bodies.push(body);res.end(JSON.stringify({model:"finding-protocol-stub",done:true,message:{content:JSON.stringify(body)},prompt_eval_count:100,eval_count:80}));
  });
  await new Promise<void>(done=>model.listen(0,"127.0.0.1",done));
  t.after(async()=>{model.closeAllConnections();await new Promise<void>(done=>model.close(()=>done()));});
  const mcp=createPhaseResultMcpServer(f.registry,token);await mcp.listen({host:"127.0.0.1",port:0});t.after(()=>mcp.close());
  const source=new McpPhaseResultSource(f.registry,new McpPhaseResultReader(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`,token),task);
  const base:RuntimeConfig={databaseUrl:process.env.EGAP_REVIEW_TEST_DATABASE_URL!,plannerPrompt:"unused-v1-prompt",
    model:{endpoint:`http://127.0.0.1:${(model.address() as AddressInfo).port}`,name:"finding-protocol-stub",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:2000}};
  let lostReadRequests=0;
  const port=fault==="intake_unknown"?{identity:source.identity,authorize:source.authorize.bind(source),async read(){
    lostReadRequests++;throw new Error("FIXTURE_LOST_READ_RECEIPT");
  }}:source;
  const parentRuntime=new Runtime(base),config={...base,phaseResultSource:port,
    ...(automaticIntake?{phaseResultIntake:boundRule?"BOUND_ORIGINALS_AND_RULE_V1" as const:"BOUND_ORIGINALS_V1" as const}:{})},runtime=new Runtime(config);
  await runtime.store.migrate();
  const api=createVerifyServer(runtime);await api.listen({host:"127.0.0.1",port:0});
  const folder=join(process.cwd(),"artifacts/phase-finding-tests",id);await mkdir(folder,{recursive:true,mode:0o700});
  t.after(async()=>{
    await api.close();
    try{
      for(const table of ["events","outbox","operations","calls"])await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE run_id=ANY($1::uuid[])`,[[id,f.grant.parent_run_id]]);
      await runtime.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])",[[id,f.grant.parent_run_id]]);
    }finally{await runtime.close();await parentRuntime.close();await rm(folder,{recursive:true,force:true});}
  });
  await parentRuntime.acceptRun(f.parent,token,{model_calls:2,reads:1,no_progress:1,plan_repairs:0},f.grant.parent_run_id);
  // 正常/结束拒绝用完探索后消费 REVIEW_CLOSE；纠错场景在探索池内首次提交。
  // 既有结束池只有一次调用，已消耗后不能借修正池再开一轮结束审查。
  const reads=task.materials.filter(m=>m.kind==="CURRENT_PHASE_RESULT"||m.kind==="REGISTERED_RULE_EXCERPT")
    .reduce((n,m)=>n+Math.ceil(m.content.split("\n").length/200),0);
  const repairs=faults[fault]?2:0,closes=repairs===0||fault==="closing_rejection";
  const limits={model_calls:fault==="no_progress_close"?5:automaticIntake?3:reads+2+repairs+(closes?0:1),
    reads:fault==="bound_rule_budget"?reads-1:reads,no_progress:fault==="no_progress_close"?2:3,plan_repairs:repairs};
  await runtime.acceptRun(task,token,limits,id);
  if(fault==="intake_unknown"){
    assert.equal((await runtime.intakePhaseResultOriginals(id)).status,"INTAKE_ORIGINAL_NOT_CONFIRMED");
    assert.equal((await runtime.intakePhaseResultOriginals(id)).status,"INTAKE_NOT_ADMITTED");
    const blocked=await runtime.reconcileProjection(id);
    assert.equal(blocked.stop_reason,"MCP_READ_UNCERTAIN");
    assert.equal(blocked.model_calls_used,0);
    assert.equal(blocked.reads_used,1);
    assert.equal(lostReadRequests,1);
    assert.deepEqual(blocked.read_receipts,[]);
    return;
  }
  if(automaticIntake){
    const expected=fault==="bound_rule_budget"?"INTAKE_SCOPE_REQUIRES_TARGETED_READ":"INTAKE_ORIGINALS_COMPLETE";
    assert.equal((await runtime.intakePhaseResultOriginals(id)).status,expected);
    assert.equal((await runtime.intakePhaseResultOriginals(id)).status,expected);
    const staged=await runtime.reconcileProjection(id);
    assert.equal(staged.model_calls_used,0);
    assert.equal((staged.review_cycle as Json).decisions_completed,0);
    const stagedReads=boundRule&&fault!=="bound_rule_budget"?reads:reads-1;
    assert.equal(staged.reads_used,stagedReads);
    assert.equal((staged.read_receipts as Json[]).filter(read=>read.read_origin==="PHASE_RESULT_INTAKE").length,stagedReads);
    if(fault==="bound_rule_intake")assert.equal((staged.phase_evidence_assessment as Json).status,"SCOPED_FAILURE_SUPPORTED");
    if(fault==="bound_rule_budget"){
      assert.equal((staged.phase_evidence_assessment as Json).status,"READ_REQUIRED");
      assert.equal((staged.phase_evidence_assessment as Json).required_rule_material_ref,"rule:R6");
      assert.equal(contexts.length,0);
      return;
    }
  }
  const tokenFile=join(folder,"token.private"),output=join(folder,"graph.private.json");await writeFile(tokenFile,token,{mode:0o600});
  const launch={runtime_origin:`http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,run_id:id,token_file:tokenFile,output_file:output};
  await launchGraph(launch);
  const report=JSON.parse(await readFile(output,"utf8")) as Json;
  const saved=(await runtime.store.pool.query<{state:Json}>("SELECT state FROM verify_runtime.runs WHERE id=$1",[id])).rows[0]!.state;
  const operations=(await runtime.store.pool.query<{id:string;status:string;proposal:Json;result:Json}>("SELECT * FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at",[id])).rows;
  const findings=operations.filter(o=>o.result?.status==="SCOPED_FINDING_REGISTERED_FOR_REVIEW");
  if(fault==="report_unknown"){
    const current=await runtime.reconcileProjection(id),independent=current.phase_evidence_assessment as Json;
    assert.equal(current.stop_reason,"MODEL_EXECUTION_UNCERTAIN");
    assert.equal(reportAttempts,1);assert.equal(findings.length,0);
    assert.equal(independent.status,"SCOPED_FAILURE_SUPPORTED");
    assert.equal(independent.registered_finding_ref,null);
    assert.ok(String(independent.basis_ref).startsWith("finding-basis:"));
    assert.deepEqual(current.current_candidate_coverage,[]);assert.equal((current.final_eligibility as Json).eligible,false);
    return;
  }
  if(fault==="revoked"){
    assert.equal(saved.status,"BLOCKED");assert.equal(saved.stop_reason,"SOURCE_ACCESS_LOST_AFTER_MODEL");assert.equal(findings.length,0);
    assert.equal(saved.model_calls_used,contexts.length);
    const unknown=(await runtime.store.pool.query<{status:string;usage:Json}>("SELECT status,usage FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at DESC LIMIT 1",[id])).rows[0]!;
    assert.equal(unknown.status,"UNKNOWN");assert.equal(unknown.usage.prompt_tokens,100);return;
  }
  if(fault==="closing_rejection"){
    assert.equal(saved.status,"STOPPED");assert.equal(saved.stop_reason,"REVIEW_CLOSE_EXHAUSTED");
    assert.equal(findings.length,0);assert.equal(reportAttempts,1);assert.equal(saved.review_close_calls_reserved,1);
    assert.equal((saved.review_repair as Json).attempts_used,0,"结束池不能借用未消费修正额度重复结束");return;
  }
  assert.equal(report.outcome,"STOPPED",JSON.stringify({outcome:report.outcome,stop:saved.stop_reason,last:saved.latest_feedback}));
  assert.equal(saved.stop_reason,"SCOPED_FINDING_REGISTERED",JSON.stringify({actions:bodies.map(b=>b.action_kind),
    operations:operations.map(o=>[o.proposal.action_kind,o.status,o.result?.error_code]),
    last:saved.latest_feedback}));assert.equal(findings.length,1);
  assert.equal(report.scoped_finding_registered,true);assert.equal(report.business_verdict,"NOT_EVALUATED");
  assert.ok((report.trace as Json[]).some(row=>row.node==="propose_scoped_finding"));
  const finding=findings[0]!.result.finding as Json,basis=finding.basis as Json;
  assert.equal(basis.candidate_sha,task.candidate_sha);assert.equal(basis.failure_attribution,"NOT_ESTABLISHED");
  assert.equal((finding.model_note as Json).authority,"UNVERIFIED_MODEL_ANNOTATION");
  assert.deepEqual((report.projection as Json).current_candidate_coverage,[]);assert.equal(((report.projection as Json).final_eligibility as Json).eligible,false);
  const usedClose=closes&&fault!=="bound_rule_intake";
  assert.equal(saved.review_close_calls_reserved??0,usedClose?1:0);assert.equal(saved.reads_used,reads);
  if(fault==="bound_rule_intake"){
    assert.equal(contexts.length,1);
    assert.equal(sawRecallOnly,true,"预算耗尽后原件回看与生成 Schema 保留相同的精确窗口");
    const first=contexts[0]!;
    assert.equal(first.model_context_projection,"BOUND_SCOPED_FINDING_CONTEXT_V1");
    assert.equal(((first.finding_assessment as Json).basis as Json).ref,basis.ref);
    assert.ok((first.allowed_actions as unknown[]).includes("REPORT_FINDING"));
    assert.equal(bodies[0]!.action_kind,"REPORT_FINDING");
    assert.equal(Object.hasOwn(bodies[0]!,"evidence_refs"),false);
    assert.deepEqual((findings[0]!.proposal as Json).requirement_refs,[basis.requirement_ref]);
    assert.deepEqual((findings[0]!.proposal as Json).evidence_refs,basis.evidence_material_refs);
  } else if(fault==="no_progress_close"){
    assert.deepEqual(bodies.map(body=>body.action_kind),["READ","READ","REPORT_FINDING"]);
    assert.equal(operations.filter(row=>row.result?.status==="CACHE_REUSED").length,2);
    assert.equal((contexts.at(-1)!.allowed_actions as string[]).includes("READ"),false);
    assert.equal(saved.model_calls_used,3,"收口跳过剩余发现预算，按一次调用计");
  } else if(automaticIntake){
    assert.equal(contexts.length,3);
    const first=contexts[0]!,summary=first.current_paired_observations as Json,close=contexts.at(-1)!;
    assert.equal(first.model_context_projection,"BOUND_PHASE_RESULT_CONTEXT_V2");
    assert.equal(close.model_context_projection,"BOUND_SCOPED_FINDING_CONTEXT_V1");
    assert.equal(((close.finding_assessment as Json).basis as Json).ref,basis.ref);
    assert.deepEqual(summary.actual,{baseline:{main:true,control:true},candidate:{main:false,control:true}});
    assert.equal(summary.full_coverage,false);
    const modelReceipts=first.read_receipts as Json[];
    assert.ok(modelReceipts.every(row=>row.body_status==="OMITTED_RECALL_AVAILABLE"&&!Object.hasOwn(row,"content")));
    assert.ok(modelReceipts.every(row=>row.provenance_ref&&row.recall_window_ref&&!Object.hasOwn(row,"provenance")));
    assert.ok((saved.read_receipts as Json[]).every(row=>typeof row.content==="string"));
  }
  if(faults[fault]){
    assert.equal(reportAttempts,2);assert.equal((saved.review_repair as Json).attempts_used,1);assert.equal((saved.review_repair as Json).status,"SATISFIED");
    assert.ok(operations.some(o=>o.status==="REJECTED"&&o.result.error_code===faults[fault]));
    assert.equal((saved.hypotheses as Json[])[0]!.status,"OPEN","拒绝的假设更新不能生效");
  }
  const closeEvent=(await runtime.store.pool.query<{payload:Json}>("SELECT payload FROM verify_runtime.events WHERE run_id=$1 AND kind='MODEL_RESERVED' ORDER BY seq",[id])).rows;
  const assessment=(await runtime.reconcileProjection(id)).phase_evidence_assessment as Json;
  assert.equal(assessment.status,"SCOPED_FAILURE_SUPPORTED");
  assert.equal(assessment.basis_ref,basis.ref);
  assert.equal(assessment.registered_finding_ref,finding.ref);
  assert.equal(closeEvent.some(e=>e.payload.budget_pool==="REVIEW_CLOSE"),usedClose);
  const completed=contexts.length,restarted=new Runtime(config);t.after(()=>restarted.close());
  await restarted.acceptRun(task,token,limits,id);
  assert.equal((await restarted.submit(id,findings[0]!.proposal)).operation_id,findings[0]!.id,"相同提案重放返回原操作");
  await launchGraph({...launch,output_file:join(folder,"resumed.private.json")});assert.equal(contexts.length,completed);
  assert.equal((await restarted.projection(id)).model_calls_used,completed);
  const count=(await runtime.store.pool.query<{n:number}>("SELECT count(*)::int AS n FROM verify_runtime.events WHERE run_id=$1 AND kind='SCOPED_FINDING_REGISTERED'",[id])).rows[0]!.n;
  assert.equal(count,1);assert.equal((await parentRuntime.projection(f.grant.parent_run_id)).model_calls_used,0);
  f.deny();await assert.rejects(restarted.submit(id,findings[0]!.proposal),/SOURCE_ACCESS_DENIED/);
});
