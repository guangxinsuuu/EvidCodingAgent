import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {mkdtemp,writeFile,chmod,symlink,rm,mkdir} from "node:fs/promises";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {digest,validateBundle,phaseResultReadStatus,phaseResultRequestId,saasAdmissionClosureProfile,saasAdmissionRecoveryProfile,saasAdmissionReviewProfile,
  saasWordingReviewProfile,validateSaasAdmissionClosurePredecessor,type ReleaseBundle,
  type Json,type RunState} from "@egap/verify-runtime/review-inputs";
import {Runtime,type RuntimeConfig} from "@egap/verify-runtime";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {launchGraph} from "./evidence-worker.js";
import {phaseResultRunId,assemblePhaseResultTask,authorizePhaseResultTask,continueLocalPlanning} from "./phase-result-task.js";
import {McpPhaseResultSource} from "./phase-result-source.js";
import {auditWordingReview} from "./phase-outcome-audit.js";
import {RegisteredPhaseResults,createPhaseResultMcpServer,McpPhaseResultReader,readPhasePrivateFile,
  type PhaseResultGrant} from "./phase-result-mcp.js";

import {fixture,parentBundle} from "./phase-result-test-fixtures.js";

const token="phase-result-test-private-token-".repeat(2);
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");

async function inputFor(f:ReturnType<typeof fixture>,index=0) {
  const item=(await f.registry.list(f.grant.review_run_id))[index] as {material_ref:string;sha256:string;line_count:number};
  return {run_id:f.grant.review_run_id,operation_id:randomUUID(),material_ref:item.material_ref,sha256:item.sha256,
    start_line:1,end_line:item.line_count};
}

test("phase MCP separates forecasts, scoped QA failure and semantic follow-up; revoked execution does not erase facts",async()=>{
  const f=fixture(),input=await inputFor(f);
  const read=await f.registry.read(input),body=JSON.parse(read.content);
  assert.equal(body.comparison.forecast_matches.candidate,true);
  assert.equal(body.sides.candidate.scoped_result,"FAIL");
  assert.equal(body.final_eligible,false);assert.equal(body.release_authorized,false);
  const qa=JSON.parse((await f.registry.read(await inputFor(f,3))).content);
  assert.equal(qa.findings[0].status,"REVIEW_REQUIRED");assert.equal(qa.failed_checks[0].code,"NEW_JOB_REQUIRED");
  assert.equal(read.segment_sha256,sha(read.content));
});

test("phase MCP compares separate control dimensions without rewriting the original runner receipt",async()=>{
  const f=fixture();
  Object.assign(f.original.evidence.plan,{observation_field:"new_job_created",control_relation:"DIFFERENT",
    phase_control_forecast:{schema_version:1,baseline:"SAME",candidate:"DIFFERENT",control_across_versions:"SAME"}});
  Object.assign(f.original.evidence.comparison,{status:"OBSERVED_PAIR",
    actual:{baseline:{main:true,control:true},candidate:{main:false,control:true}}});
  const material=JSON.parse((await f.registry.read(await inputFor(f))).content);
  assert.deepEqual(material.comparison,f.original.evidence.comparison);
  assert.deepEqual(material.versioned_control_comparisons,{
    schema_version:1,status:"OBSERVED_PAIR",
    within_versions:{baseline:{expected:"SAME",actual:"SAME",matches:true},
      candidate:{expected:"DIFFERENT",actual:"DIFFERENT",matches:true}},
    control_across_versions:{expected:"SAME",actual:"SAME",matches:true},
  });
  Object.assign(f.original.evidence.comparison,{status:"INCOMPLETE_PAIR",
    actual:{baseline:{main:true,control:true},candidate:{main:false,control:null}}});
  const partial=JSON.parse((await f.registry.read(await inputFor(f))).content);
  assert.deepEqual(partial.versioned_control_comparisons,{
    schema_version:1,status:"INCOMPLETE_PAIR",within_versions:null,control_across_versions:null,
  });
});

test("every list/read reauthorizes: prior successful read cannot survive source ACL loss",async()=>{
  const f=fixture(),input=await inputFor(f);
  await f.registry.read(input);assert.equal(f.reads(),2);
  f.deny();
  await assert.rejects(f.registry.read(input),/SOURCE_ACCESS_DENIED/);
  await assert.rejects(f.registry.list(f.grant.review_run_id),/SOURCE_ACCESS_DENIED/);
  assert.equal(f.reads(),4);
});

test("registration freezes exact review/parent/permit identity and cannot accept arbitrary extra keys",async()=>{
  const f=fixture();f.registry.register({...f.grant});
  assert.throws(()=>f.registry.register({...f.grant,candidate_sha:"0".repeat(40)}),/GRANT_CONFLICT/);
  assert.throws(()=>f.registry.register({...f.grant,review_run_id:f.grant.parent_run_id}),/GRANT_INVALID/);
  assert.throws(()=>f.registry.register({...f.grant,path:"/etc/passwd"} as PhaseResultGrant),/GRANT_INVALID/);
  const input=await inputFor(f),count=f.reads();
  await assert.rejects(f.registry.read({...input,run_id:f.grant.parent_run_id}),/SCOPE_DENIED/);
  assert.equal(f.reads(),count,"未登记的 Run 不得触发资料访问");
});

test("wrong candidate, original QA and unknown handoff are rejected before material publication",async()=>{
  for(const fault of ["candidate","plan","side","qa","unknown","revalidated","final"]){
    const f=fixture();
    if(fault==="candidate")f.original.evidence.candidate_sha="0".repeat(40);
    if(fault==="plan")f.original.evidence.plan_binding_digest="0".repeat(64);
    if(fault==="side")f.original.evidence.sides.candidate.candidate_sha=f.grant.baseline_sha;
    if(fault==="qa")f.original.evidence.qa_follow_up.candidate.output_sha256="0".repeat(64);
    if(fault==="unknown")f.original.status="UNKNOWN";
    if(fault==="revalidated")f.original.original_qa_receipts_revalidated=false;
    if(fault==="final")f.original.evidence.final_eligible=true;
    await assert.rejects(f.registry.list(f.grant.review_run_id),/PHASE_RESULT_/,fault);
  }
});

test("material refs, ranges, hashes and arguments cannot expand registered evidence",async()=>{
  const f=fixture(),input=await inputFor(f);
  for(const delta of [{material_ref:"file:/etc/passwd"},{sha256:"0".repeat(64)},
    {end_line:201},{start_line:0},{end_line:input.end_line+1},{path:"/private/token"}]) {
    await assert.rejects(f.registry.read({...input,...delta}),/PHASE_RESULT_/);
  }
});

test("fixed phase tool surface rejects mutation, archive alias, browser identity and leaking port errors",async()=>{
  const f=fixture(),app=createPhaseResultMcpServer(f.registry,token);
  const headers={host:"127.0.0.1:4700",authorization:`Bearer ${token}`,"mcp-protocol-version":"2025-06-18"};
  const call=(method:string,params:object,extra={})=>app.inject({method:"POST",url:"/mcp",headers:{...headers,...extra},
    payload:{jsonrpc:"2.0",id:1,method,params}});
  try {
    assert.deepEqual((await call("tools/list",{})).json().result.tools.map((v:{name:string})=>v.name),["phase.results.list","phase.results.read"]);
    for(const name of ["phase.execute","review.accept","evidence.read_registered","register"])
      assert.equal((await call("tools/call",{name,arguments:{}})).json().error.code,-32602);
    assert.equal((await call("tools/list",{},{origin:"https://other.example"})).statusCode,403);
    assert.equal((await call("tools/list",{},{authorization:"Bearer browser"})).statusCode,403);
  } finally {await app.close();}
  const unsafe=new RegisteredPhaseResults({async readFresh(){throw new Error("private path /secrets and postgres://credential");}});
  unsafe.register(f.grant);const failed=createPhaseResultMcpServer(unsafe,token);
  try {
    const response=await failed.inject({method:"POST",url:"/mcp",headers,payload:{jsonrpc:"2.0",id:2,method:"tools/call",
      params:{name:"phase.results.list",arguments:{run_id:f.grant.review_run_id}}}});
    assert.equal(response.json().result.content[0].text,"MCP_READ_FAILED");assert.doesNotMatch(response.body,/secrets|postgres/);
  } finally {await failed.close();}
});

test("real loopback phase MCP reader binds original bytes and fails after ACL revocation",async()=>{
  const f=fixture(),input=await inputFor(f),app=createPhaseResultMcpServer(f.registry,token);
  try {
    await app.listen({host:"127.0.0.1",port:0});const address=app.server.address();assert.ok(address&&typeof address!=="string");
    const reader=new McpPhaseResultReader(`http://127.0.0.1:${address.port}/mcp`,token);
    const result=await reader.read(input);assert.equal(result.segment_sha256,sha(result.content));
    f.deny();await assert.rejects(reader.read(input),/MCP_READ_REJECTED/);
  } finally {await app.close();}
});

test("private file read rejects group access, symlinks, directories and oversized originals",async()=>{
  // macOS /var 是链接，使用已规范化 tmpdir 的真实路径才测试目标文件约束。
  const {realpath}=await import("node:fs/promises");
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-phase-mcp-")),file=join(dir,"result.private.json");
  try {
    await writeFile(file,"私有原件",{mode:0o600});
    assert.equal((await readPhasePrivateFile(file,100)).toString(),"私有原件");
    await assert.rejects(readPhasePrivateFile(file,3),/PRIVATE_FILE_REQUIRED/);
    await chmod(file,0o640);await assert.rejects(readPhasePrivateFile(file,100),/PRIVATE_FILE_REQUIRED/);await chmod(file,0o600);
    const link=join(dir,"link");await symlink(file,link);await assert.rejects(readPhasePrivateFile(link,100),/PRIVATE_PATH_INVALID/);
    await assert.rejects(readPhasePrivateFile(dir,100),/PRIVATE_FILE_REQUIRED/);
  } finally {await rm(dir,{recursive:true,force:true});}
});


test("result task uses one stable run, increments request revision and preserves exact business rules",async()=>{
  const parent=parentBundle(),before=structuredClone(parent),f=fixture(digest(parent));
  const grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);
  const task=await assemblePhaseResultTask(parent,grant,f.registry);
  assert.equal(task.review_request!.revision,2);assert.equal(task.review_request!.predecessor_run_id,grant.parent_run_id);
  assert.deepEqual(task.review_request!.requirements,parent.review_request!.requirements);
  assert.equal(task.review_request!.requirements[0]!.status,"PENDING");assert.deepEqual(task.current_candidate_coverage,[]);
  assert.deepEqual(parent,before);assert.equal(task.materials.length,parent.materials.length+4);
  assert.deepEqual(await assemblePhaseResultTask(parent,grant,f.registry),task,"重启装配不会产生新 Run 或修改原件");
  const confirmation=continueLocalPlanning(parent,task,{schema_version:1,authority:"LOCAL_OPERATOR_CALIBRATION",operator_ref:"lab:operator",
    purpose:"本地规划",bundle_digest:digest(parent),requirement_refs:["R6"],acknowledged_gap_ids:[],execution_authorized:false,release_authorized:false});
  assert.equal(confirmation.bundle_digest,digest(task));assert.equal(confirmation.execution_authorized,false);
  const changed=structuredClone(task);changed.materials[1]!.content="同 ID 的伪造规则";changed.materials[1]!.sha256=sha(changed.materials[1]!.content);
  assert.throws(()=>continueLocalPlanning(parent,changed,{...confirmation,bundle_digest:digest(parent)}),/RULE_SCOPE_CHANGED/);
  assert.equal((await authorizePhaseResultTask(task,f.registry)).reusable_authorization,false);
  f.deny();await assert.rejects(authorizePhaseResultTask(task,f.registry),/SOURCE_ACCESS_DENIED/);
});

function registeredSaasParent() {
  const parent=parentBundle(),url="https://github.com/guangxinsuuu/EvidSupportSUT.git",prefix="services/genai-support-sut/";
  parent.input_provenance="REGISTERED_EXTERNAL_PRODUCT";
  parent.product_binding={schema_version:1,product_id:"evid-support",logical_prefix:prefix,repository_url:url,
    baseline:{commit:parent.baseline_sha,tree:"1".repeat(40)},candidate:{commit:parent.candidate_sha,tree:"2".repeat(40)},
    egap_commit:"3".repeat(40),authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT",remote_attestation:false};
  const request=parent.review_request!;
  parent.review_request={...request,baseline:{...request.baseline,source_ref:url},candidate:{...request.candidate,source_ref:url}};
  Object.assign(parent.materials[0]!,{path:prefix+"src/example.py",source_path:"src/example.py",repository_id:"evid-support"});
  return parent;
}

test("versioned admission review can share a permit with the original task without sharing its revision identity",async()=>{
  const parent=registeredSaasParent();
  const f=fixture(digest(parent));
  const legacy={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(legacy);
  const original=await assemblePhaseResultTask(parent,legacy,f.registry);
  const review_profile=saasAdmissionReviewProfile;
  const grant={...legacy,review_profile,review_run_id:phaseResultRunId(legacy.parent_run_id,legacy.permit_id,review_profile),
    evidence_digest:"9".repeat(64)};
  const fresh={...f.original,evidence_digest:grant.evidence_digest,
    evidence:{...f.original.evidence,transition_review:{status:"UNIT_TEST_SOURCE_FIXTURE"}}};
  const scoped=new RegisteredPhaseResults({async readFresh(){return fresh;}});
  scoped.register(grant);
  const task=await assemblePhaseResultTask(parent,grant,scoped);
  assert.notEqual(grant.review_run_id,legacy.review_run_id);
  assert.notEqual(task.review_request!.request_id,original.review_request!.request_id);
  assert.equal(task.review_request!.revision,original.review_request!.revision);
  assert.equal(task.review_request!.request_id,phaseResultRequestId(parent.review_request!.request_id,legacy.permit_id,review_profile));
  assert.deepEqual(task.review_request!.requirements,original.review_request!.requirements);
  assert.equal((await authorizePhaseResultTask(task,scoped)).reusable_authorization,false);
  await assert.rejects(authorizePhaseResultTask(task,f.registry),/PHASE_RESULT_SCOPE_DENIED/);
  const missing=structuredClone(task);delete missing.phase_result_source.review_profile;
  await assert.rejects(authorizePhaseResultTask(missing,scoped),/PHASE_TASK_MANIFEST_CHANGED/);

  const after={...grant,review_profile:saasAdmissionClosureProfile,
    review_run_id:phaseResultRunId(grant.parent_run_id,grant.permit_id,saasAdmissionClosureProfile)};
  scoped.register(after);
  const resumed=await assemblePhaseResultTask(parent,after,scoped);
  const stopped:RunState={run_id:grant.review_run_id,status:"STOPPED",stop_reason:"NO_PROGRESS_LIMIT",no_progress:2,
    candidate_epoch:1,decision_basis_revision:10,event_seq:18,config_digest:"f".repeat(64),model_calls_used:2,reads_used:7,
    limits:{model_calls:3,reads:7,no_progress:2},latest_feedback:{status:"CACHE_REUSED"},hypotheses:[],read_receipts:[]};
  validateSaasAdmissionClosurePredecessor(task,stopped,resumed);
  assert.notEqual(resumed.review_request!.request_id,task.review_request!.request_id);
  assert.deepEqual(resumed.phase_result_source.materials,task.phase_result_source.materials);
  assert.throws(()=>validateSaasAdmissionClosurePredecessor(task,{...stopped,status:"BLOCKED"},resumed),/CLOSURE_NOT_APPLICABLE/);
  assert.throws(()=>validateSaasAdmissionClosurePredecessor(task,stopped,{...resumed,
    phase_result_source:{...resumed.phase_result_source,evidence_digest:"7".repeat(64)}}),/CLOSURE_SOURCE_CHANGED/);

  // 修复交接重新注册同一授权后，须能还原与恢复 Run 完全相同的 Bundle。
  const recovery={...grant,review_profile:saasAdmissionRecoveryProfile,recovery_call_id:randomUUID(),
    review_run_id:phaseResultRunId(grant.parent_run_id,grant.permit_id,saasAdmissionRecoveryProfile)};
  scoped.register(recovery);
  const reviewed=await assemblePhaseResultTask(parent,recovery,scoped);
  const repairRegistry=new RegisteredPhaseResults({async readFresh(){return fresh;}});
  const {recovery_call_id:_interrupted,...withoutOriginalCall}=recovery;
  assert.throws(()=>repairRegistry.register(withoutOriginalCall),/PHASE_RESULT_GRANT_INVALID/);
  repairRegistry.register(recovery);
  assert.equal(digest(await assemblePhaseResultTask(parent,recovery,repairRegistry)),digest(reviewed));
  await assert.rejects(authorizePhaseResultTask({...reviewed,
    phase_result_source:{...reviewed.phase_result_source,recovery_call_id:randomUUID()}},repairRegistry),/RECOVERY_GRANT_CHANGED/);
});

test("wording review binds both candidate and QA identities without creating a semantic verdict",async()=>{
  const parent=registeredSaasParent(),f=fixture(digest(parent)),review_profile=saasWordingReviewProfile;
  const grant={...f.grant,review_profile,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id,review_profile)};
  const {evidence}=f.original,main="late_usage",control="post_claim_usage";
  const stage=(flags:string[])=>({gaps:[] as string[],qa_review_items:flags,
    provider_text_equals_stored:true,stored_text_in_private_note:true});
  const sides=Object.fromEntries((["baseline","candidate"] as const).map(side=>[side,{
    candidate_sha:evidence.sides[side].candidate_sha,independent_qa:evidence.qa_follow_up[side].original_ref,
    cases:[{case:main,stages:{initial:stage(side==="baseline"?["COMMON"]:["COMMON","CANDIDATE_REVIEW"]),after_seal:stage([])}},
      {case:control,stages:{initial:stage([]),after_seal:stage([])}}],
  }]));
  const wording={schema_version:1,status:"SAAS_WORDING_ORIGINALS_AUDITED",run_id:grant.parent_run_id,permit_id:grant.permit_id,
    paired_evidence_digest:"4".repeat(64),wording_evidence_digest:"5".repeat(64),sides,semantic_verdict:"NOT_EVALUATED",
    current_candidate_coverage:[],business_reexecuted:false,final_eligible:false,release_authorized:false};
  const fresh={...f.original,evidence:{...evidence,plan:{...evidence.plan,main_case:main,control_case:control},wording_review:wording}};
  const registry=new RegisteredPhaseResults({async readFresh(){return fresh;}});
  registry.register(grant);
  const task=await assemblePhaseResultTask(parent,grant,registry);
  assert.deepEqual(task.current_candidate_coverage,[]);
  assert.equal(task.evaluation_status,"NOT_RUN");
  assert.equal(task.phase_result_source.review_profile,review_profile);
  const original=(await registry.snapshot(grant.review_run_id))[3]!;
  assert.deepEqual(JSON.parse(original.content).wording_review,sides.candidate);
  const audit=auditWordingReview(task);
  assert.equal(audit?.semantic_verdict,"NOT_EVALUATED");
  assert.deepEqual(audit?.candidate_review_items.map(item=>[item.case_stage,item.code,item.baseline_flag_observed]),[
    ["late_usage/initial","COMMON",true],["late_usage/initial","CANDIDATE_REVIEW",false]]);
  sides.baseline!.cases[0]!.stages.initial.gaps=["PROVIDER_DRAFT_UNAVAILABLE"];
  const partial=auditWordingReview(await assemblePhaseResultTask(parent,grant,registry));
  assert.deepEqual(partial?.candidate_review_items.map(item=>item.baseline_flag_observed),[null,null]);
  sides.candidate!.independent_qa=sides.baseline!.independent_qa;
  await assert.rejects(authorizePhaseResultTask(task,registry),/PHASE_RESULT_WORDING_SCOPE_MISMATCH/);
});

for(const revokeDuringModel of [false,true])test(revokeDuringModel
  ? "PG + Graph: source revocation during a model call preserves cost and discards late proposal"
  : "PG + Python Graph + MCP: current paired observations return to the same decision loop without inherited coverage",{
  skip:!process.env.EGAP_REVIEW_TEST_DATABASE_URL,timeout:30_000},async t=>{
  // 确定性 ModelPort 和合成 QA 只校验调用链/预算/恢复；不计入真实模型或业务能力评测。
  const parent=parentBundle();parent.review_request={...parent.review_request!,request_id:"review:phase-result-"+randomUUID()};
  const f=fixture(digest(parent)),grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);const task=await assemblePhaseResultTask(parent,grant,f.registry);
  const contexts:Json[]=[];
  const model=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"phase-result-protocol-stub",digest:"f".repeat(64)}]}));return;}
    let text="";for await(const chunk of req)text+=String(chunk);
    const context=JSON.parse(JSON.parse(text).messages[1].content).context_view as Json;contexts.push(context);
    const initial=!(context.hypotheses as unknown[]).length;
    const refs=(context.allowed_evidence_refs as string[]).filter(ref=>ref==="diff:change"||ref.startsWith("phase-result:"));
    const focus=context.investigation_focus as Json,restricted=focus.restricted_material_refs as string[]|null;
    const material=(context.material_index as Json[]).find(m=>(restricted??[]).includes(String(m.material_ref))&&(m.read_windows as unknown[]).length);
    const action=initial ? "UPDATE_DIRECTION" : material ? "READ" : "STOP";
    const body={action_kind:action,requirement_refs:["R6"],...(initial?{}:{hypothesis_refs:["H1"]}),evidence_refs:refs,
      hypothesis_updates:initial?[{id:"H1",statement:"合成配对观察需要继续核对，不能继承原计划通过",status:"OPEN",evidence_refs:["diff:change"]}]:[],
      expected_information:"核对原 QA 的当前候选观察与未完成语义范围",rationale:"协议测试按已登记材料取得回执，不形成业务批准",
      decision_frame:{unresolved_questions:[{id:"Q1",question:"原件支持哪些限定事实？",why_unresolved:"尚未完成全部业务语义验收",evidence_refs:refs}],
        selected_question_id:"Q1",outcome_branches:[{observation:"原 QA 发现断言失败",implication:"保留缺陷调查",next_action:"STOP"},
          {observation:"原件不完整",implication:"需要额外取证",next_action:"READ"}]},
      payload:initial?{focus:"H1"}:material?{material_ref:material.material_ref,...Object.fromEntries(Object.entries((material.read_windows as Json[])[0]!).filter(([k])=>["start_line","end_line"].includes(k)))}:{reason:"SCOPED_RESULT_PROTOCOL_REVIEW_ONLY"}};
    if(revokeDuringModel)f.deny();
    res.end(JSON.stringify({model:"phase-result-protocol-stub",done:true,message:{content:JSON.stringify(body)},prompt_eval_count:100,eval_count:80}));
  });
  await new Promise<void>(done=>model.listen(0,"127.0.0.1",done));
  // 在 Runtime 构造前登记清理；安装契约漂移也不能遗留监听器使测试进程悬挂。
  t.after(async()=>{model.closeAllConnections();await new Promise<void>(done=>model.close(()=>done()));});
  const mcp=createPhaseResultMcpServer(f.registry,token);await mcp.listen({host:"127.0.0.1",port:0});
  t.after(()=>mcp.close());
  const mcpAddress=mcp.server.address() as AddressInfo;
  const source=new McpPhaseResultSource(f.registry,new McpPhaseResultReader(`http://127.0.0.1:${mcpAddress.port}/mcp`,token),task);
  const base:RuntimeConfig={databaseUrl:process.env.EGAP_REVIEW_TEST_DATABASE_URL!,plannerPrompt:"unused-v1-prompt",
    model:{endpoint:`http://127.0.0.1:${(model.address() as AddressInfo).port}`,name:"phase-result-protocol-stub",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:2000}};
  const parentRuntime=new Runtime(base);await parentRuntime.store.migrate();
  const confirmation=continueLocalPlanning(parent,task,{schema_version:1,authority:"LOCAL_OPERATOR_CALIBRATION",operator_ref:"lab:protocol",
    purpose:"协议集成测试",bundle_digest:digest(parent),requirement_refs:["R6"],acknowledged_gap_ids:[],execution_authorized:false,release_authorized:false});
  const runtime=new Runtime({...base,phaseResultSource:source,planningConfirmation:confirmation});
  const api=createVerifyServer(runtime);await api.listen({host:"127.0.0.1",port:0});
  const folder=join(process.cwd(),"artifacts/phase-result-tests",grant.review_run_id);await mkdir(folder,{recursive:true,mode:0o700});
  t.after(async()=>{
    await api.close();
    try{
      const ids=[grant.review_run_id,grant.parent_run_id];
      for(const table of ["events","outbox","operations","calls"])
        await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE run_id=ANY($1::uuid[])`,[ids]);
      await runtime.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])",[ids]);
    }
    finally{await runtime.close();await parentRuntime.close();await rm(folder,{recursive:true,force:true});}
  });
  await parentRuntime.acceptRun(parent,token,{model_calls:2,reads:1,no_progress:1,plan_repairs:0},grant.parent_run_id);
  const limits={model_calls:10,reads:6,no_progress:2,plan_repairs:0};
  await assert.rejects(parentRuntime.acceptRun(task,token,limits,grant.review_run_id),/PHASE_RESULT_SOURCE_PORT_REQUIRED/);
  await runtime.acceptRun(task,token,limits,grant.review_run_id);
  await assert.rejects(runtime.acceptRun(task,token,limits,randomUUID()),/PHASE_RESULT_RUN_IDENTITY_MISMATCH/);
  await writeFile(join(folder,"token.private"),token,{mode:0o600});
  const apiAddress=api.server.address() as AddressInfo;
  await launchGraph({runtime_origin:`http://127.0.0.1:${apiAddress.port}`,run_id:grant.review_run_id,
    token_file:join(folder,"token.private"),output_file:join(folder,"graph.private.json")});
  if(revokeDuringModel) {
    const saved=(await runtime.store.pool.query<{state:Json}>("SELECT state FROM verify_runtime.runs WHERE id=$1",[grant.review_run_id])).rows[0]!.state;
    const calls=(await runtime.store.pool.query<{status:string;usage:Json;raw_response:string;transport_observation:Json}>("SELECT status,usage,raw_response,transport_observation FROM verify_runtime.calls WHERE run_id=$1",[grant.review_run_id])).rows;
    assert.equal(saved.status,"BLOCKED");assert.equal(saved.stop_reason,"SOURCE_ACCESS_LOST_AFTER_MODEL");
    assert.equal(saved.model_calls_used,1);assert.equal(saved.reads_used,0);
    assert.equal(calls.length,1);assert.equal(calls[0]!.status,"UNKNOWN");assert.equal(calls[0]!.usage.prompt_tokens,100);
    assert.ok(calls[0]!.raw_response.length>0,"迟到原文保留私有审计，不变成有效提案");
    assert.equal(calls[0]!.transport_observation.phase,"RESPONSE_COMPLETE","来源撤权不擦掉已经接收的传输观察");
    assert.equal(contexts.length,1);await assert.rejects(runtime.projection(grant.review_run_id),/SOURCE_ACCESS_DENIED/);
    return;
  }
  const projection=await runtime.projection(grant.review_run_id);
  assert.equal(projection.status,"STOPPED");assert.equal(projection.stop_reason,"SCOPED_RESULT_PROTOCOL_REVIEW_ONLY");
  const receipts=projection.read_receipts as Json[];
  assert.equal(receipts.filter(r=>r.transport==="MCP_PHASE_RESULT").length,4);
  assert.equal(contexts.length,7);assert.ok(JSON.stringify(contexts.at(-1)).includes("NEW_JOB_REQUIRED"));
  assert.ok(JSON.stringify(contexts.at(-1)).includes("REVIEW_REQUIRED"));
  assert.deepEqual(contexts.at(-1)!.current_candidate_coverage,[]);
  assert.equal((contexts.at(-1)!.final_eligibility as Json).eligible,false);
  assert.equal((await parentRuntime.projection(grant.parent_run_id)).model_calls_used,0,"父预算未被重置或借用");
  await runtime.acceptRun(task,token,limits,grant.review_run_id);
  assert.equal((await runtime.projection(grant.review_run_id)).model_calls_used,7,"相同身份重放保留已消费预算");
  await assert.rejects(runtime.acceptRun(task,token,{...limits,model_calls:11},grant.review_run_id),/RUN_IDENTITY_CONFLICT/);
  f.deny();await assert.rejects(runtime.projection(grant.review_run_id),/SOURCE_ACCESS_DENIED/);
  assert.equal(contexts.length,7,"权限失效不能隐式触发新模型调用");
});

test("result task refuses alternate parent, reset run ID, changed manifest and forged parent coverage",async()=>{
  const parent=parentBundle(),f=fixture(digest(parent));
  const grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);
  await assert.rejects(assemblePhaseResultTask({...parent,goal:"different"},grant,f.registry),/IDENTITY_MISMATCH|BINDING_MISMATCH/);
  await assert.rejects(assemblePhaseResultTask(parent,{...grant,review_run_id:randomUUID()},f.registry),/PARENT_BINDING_MISMATCH/);
  const task=await assemblePhaseResultTask(parent,grant,f.registry);
  const {phase_result_source,...withoutSource}=task;
  assert.throws(()=>validateBundle(withoutSource),/PHASE_RESULT_SOURCE_REQUIRED/);
  assert.throws(()=>validateBundle({...task,phase_result_source:{...phase_result_source,endpoint:"http://evil.example"}}),/PHASE_RESULT_BINDING_INVALID/);
  for(const change of ["manifest","binding","content","permission"]){
    const next=structuredClone(task);
    if(change==="manifest")next.phase_result_source.materials.pop();
    if(change==="binding")next.phase_result_source.plan_binding_digest="0".repeat(64);
    if(change==="content")next.materials.at(-1)!.content="forged";
    if(change==="permission")(next.phase_result_source as unknown as Record<string,unknown>).inherits_parent_coverage=true;
    await assert.rejects(authorizePhaseResultTask(next,f.registry),/PHASE_(TASK|RESULT)_/);
  }
  assert.equal(phaseResultRunId(grant.parent_run_id,grant.permit_id),grant.review_run_id);
  assert.notEqual(phaseResultRunId(grant.parent_run_id,randomUUID()),grant.review_run_id);
});

test("paired result gate requires complete current-epoch MCP receipts, never failed or old memory reads",async()=>{
  const parent=parentBundle(),f=fixture(digest(parent)),grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);const task=await assemblePhaseResultTask(parent,grant,f.registry);
  const state={candidate_epoch:1,read_receipts:[]} as unknown as RunState;
  const receipts=task.materials.filter(m=>m.kind==="CURRENT_PHASE_RESULT").map(m=>({material_ref:m.material_ref,source_sha256:m.sha256,
    status:"COMPLETED",transport:"MCP_PHASE_RESULT",candidate_epoch:1,start_line:1,end_line:m.content.split("\n").length}));
  for(const bad of [{status:"UNKNOWN"},{transport:"PINNED_MEMORY"},{candidate_epoch:2},{end_line:1},{source_sha256:"0".repeat(64)}]) {
    state.read_receipts=[...receipts.slice(0,3),{...receipts[3]!,...bad}];
    assert.equal(phaseResultReadStatus(task,state).status,"PAIRED_RESULTS_READ_REQUIRED");
  }
  state.read_receipts=receipts;
  assert.equal(phaseResultReadStatus(task,state).status,"PAIRED_RESULTS_READ_COMPLETE");
  assert.equal(phaseResultReadStatus(task,state).final_eligible,false);
});

test("Runtime source adapter freezes the full task, performs real MCP reads and never reuses an ACL result",async()=>{
  const parent=parentBundle(),f=fixture(digest(parent));
  const grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);const task=await assemblePhaseResultTask(parent,grant,f.registry);
  const app=createPhaseResultMcpServer(f.registry,token);
  try {
    await app.listen({host:"127.0.0.1",port:0});const address=app.server.address();assert.ok(address&&typeof address!=="string");
    const source=new McpPhaseResultSource(f.registry,new McpPhaseResultReader(`http://127.0.0.1:${address.port}/mcp`,token),task);
    assert.equal(source.identity.kind,"LOCAL_PHASE_RESULT_MCP");
    assert.equal((await source.authorize(task)).reusable_authorization,false);
    const first=task.materials.find(m=>m.kind==="CURRENT_PHASE_RESULT")!;
    const input={run_id:grant.review_run_id,operation_id:randomUUID(),material_ref:first.material_ref,sha256:first.sha256,start_line:1,end_line:2};
    assert.equal((await source.read(input)).content,first.content.split("\n").slice(0,2).join("\n"));
    await assert.rejects(source.read({...input,run_id:grant.parent_run_id}),/SOURCE_RUN_MISMATCH/);
    const changed=structuredClone(task);changed.goal="另一个任务";
    await assert.rejects(source.authorize(changed),/SOURCE_TASK_MISMATCH/);
    f.deny();await assert.rejects(source.authorize(task),/SOURCE_ACCESS_DENIED/);
    await assert.rejects(source.read(input),/MCP_READ_REJECTED/);
  } finally {await app.close();}
});
