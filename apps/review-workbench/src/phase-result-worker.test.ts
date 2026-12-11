import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {randomUUID} from "node:crypto";
import {mkdtemp,realpath,readFile,readdir,writeFile,rm,chmod,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {ProjectReviewAdmission,Runtime,type RuntimeConfig,type RegisteredReviewProject} from "@egap/verify-runtime";
import {digest,installedBusinessPack,requireUnresolvedSaasModelCall,
  saasAdmissionReviewProfile,saasAdmissionClosureProfile,saasAdmissionRecoveryProfile,type Json} from "@egap/verify-runtime/review-inputs";
import {PhaseResultLease,phaseLaunchCredential} from "./phase-result-launch-store.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {runPhaseResultWorker,phaseWorkerSummary,type PhaseResultWorkerInput} from "./phase-result-worker.js";
import {phaseResultRunId} from "./phase-result-task.js";
import {fixture,parentBundle} from "./phase-result-test-fixtures.js";
import {findingFixture,saasAdmissionOriginals} from "./phase-finding-test-fixtures.js";
import type {PhaseResultBootstrapPort} from "./phase-result-mcp.js";
import type {GraphLaunch} from "./evidence-worker.js";

const databaseUrl=process.env.EGAP_REVIEW_TEST_DATABASE_URL;
const privateTemp=async()=>mkdtemp(path.join(await realpath(tmpdir()),"egap-phase-worker-"));

test("worker 摘要区分限定 Finding 登记与一般停止，不打印模型注解或原件",()=>{
  for(const [status,reason,expected] of [["STOPPED","SCOPED_FINDING_REGISTERED",true],["STOPPED","DISCOVERY_BUDGET_EXHAUSTED",false],
    ["ACTIVE","SCOPED_FINDING_REGISTERED",false]] as const){
    const summary=phaseWorkerSummary(randomUUID(),{status,stop_reason:reason,latest_feedback:{summary:"private-business-text"}},false,false);
    assert.equal(summary.scoped_finding_registered,expected);assert.equal(summary.final_eligible,false);
    assert.doesNotMatch(JSON.stringify(summary),/private-business-text/);
  }
});

test("atomic launch identity survives concurrent writers, incomplete orphan and missing token; no budget reset",async()=>{
  const dir=await privateTemp(),id=randomUUID(),spec={model:"fixed",limits:{calls:4}};
  try {
    await writeFile(path.join(dir,".launch.private.json.crashed.tmp"),'{"token":',{mode:0o600});
    const credentials=await Promise.all(Array.from({length:12},()=>phaseLaunchCredential(dir,id,spec,true)));
    assert.equal(new Set(credentials.map(v=>v.identity.token)).size,1);
    assert.equal((await phaseLaunchCredential(dir,id,spec,false)).identity.token,credentials[0]!.identity.token);
    await rm(credentials[0]!.tokenFile);
    assert.equal((await phaseLaunchCredential(dir,id,spec,true)).identity.token,credentials[0]!.identity.token);
    await assert.rejects(phaseLaunchCredential(dir,id,{...spec,limits:{calls:8}},true),/LAUNCH_CONFLICT/);
    await writeFile(credentials[0]!.tokenFile,"0".repeat(64),{mode:0o600});
    await assert.rejects(phaseLaunchCredential(dir,id,spec,true),/TOKEN_CONFLICT/);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test("launch refuses shared/symlink directories and status never creates credentials",async()=>{
  const dir=await privateTemp(),id=randomUUID();
  try {
    const missing=path.join(dir,"absent");await assert.rejects(phaseLaunchCredential(missing,id,{},false));
    await assert.rejects(realpath(missing),{code:"ENOENT"});
    await chmod(dir,0o750);await assert.rejects(phaseLaunchCredential(dir,id,{},true),/DIRECTORY_REQUIRED/);await chmod(dir,0o700);
    const alias=path.join(dir,"alias");await symlink(dir,alias);
    await assert.rejects(phaseLaunchCredential(alias,id,{},true),/DIRECTORY_REQUIRED/);
  } finally{await rm(dir,{recursive:true,force:true});}
});

test("private config fixes model, bounded budget and all referenced bytes; rejects inline credentials and changed installation",async()=>{
  const dir=await privateTemp();
  try {
    const dsn=path.join(dir,"database.private"),phase=path.join(dir,"phase.private.json"),config=path.join(dir,"worker.private.json");
    await writeFile(dsn,"postgresql://lab:private@127.0.0.1:5432/lab",{mode:0o600});
    await writeFile(phase,JSON.stringify({schema_version:1,run_id:randomUUID(),baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
      runtime_dsn_file:dsn,source_reader_configs:[]}),{mode:0o600});
    const data={schema_version:1,phase_config_file:phase,permit_id:randomUUID(),
      model:{endpoint:"http://127.0.0.1:11434",name:"installed",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:2000},
      limits:{model_calls:8,reads:6,no_progress:2,plan_repairs:1}};
    const save=async(value:unknown)=>writeFile(config,JSON.stringify(value),{mode:0o600});
    await save(data);const loaded=await loadPhaseResultWorker(config);await loaded.assertInstallation();
    assert.equal(loaded.phaseConfigFile,phase);
    for(const delta of [{token:"private"},{model:{...data.model,endpoint:"https://outside.example"}},
      {limits:{...data.limits,model_calls:13}},{limits:{...data.limits,plan_repairs:7}}]) {
      await save({...data,...delta});await assert.rejects(loadPhaseResultWorker(config));
    }
    await save(data);await loaded.assertInstallation();
    await writeFile(dsn,"postgresql://lab:changed@127.0.0.1:5432/lab");
    await assert.rejects(loaded.assertInstallation(),/INSTALLATION_CHANGED/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test("客服原生结果复用 QA 安装的项目身份并保留历史空登记",async t=>{
  const dir=await privateTemp();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=(name:string)=>path.join(dir,name);
  const save=(name:string,value:unknown)=>writeFile(file(name),JSON.stringify(value),{mode:0o600});
  await writeFile(file("database.private"),"postgresql://lab:private@127.0.0.1:5432/lab",{mode:0o600});
  const phase={schema_version:1,run_id:randomUUID(),baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
    runtime_dsn_file:file("database.private"),experiment_dsn_file:file("retired-writer.private"),source_reader_configs:[]};
  const project={tenant_id:"lab:saas-owner",project_id:"registered-saas",product_id:"evid-support",
    repository:{kind:"LOCAL_REGISTERED_GIT",repository_ref:"evid-support"},
    comparison:{basis:"REGISTERED_BASELINE",baseline_commit:phase.baseline_sha},business_pack:installedBusinessPack("saas-support")};
  const review={schema_version:1,run_id:phase.run_id,baseline_sha:phase.baseline_sha,candidate_sha:phase.candidate_sha,
    tenant_id:project.tenant_id,reviewer_actor_id:"qa:test",source_reader_configs:[],
    runtime_dsn_file:phase.runtime_dsn_file,registered_project_file:file("project.private.json")};
  await save("phase.private.json",phase);
  await save("project.private.json",project);
  await save("review.private.json",review);
  await save("approval.private.json",{schema_version:1,phase_config_file:file("phase.private.json"),
    review_config_file:file("review.private.json"),workbench_dsn_file:file("database.private"),
    review_id:"1".repeat(64),expected_draft_digest:"2".repeat(64)});
  const protocol="saas-reevaluation-admission-v1";
  const worker={schema_version:7,phase_config_file:file("approval.private.json"),permit_id:randomUUID(),
    native_result_protocol:protocol,intake_policy:"BOUND_ORIGINALS_AND_RULE_V1",
    model:{endpoint:"http://127.0.0.1:11434",name:"registered",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:1000},
    limits:{model_calls:5,reads:5,no_progress:2,plan_repairs:0}};
  await save("worker.private.json",worker);
  const load=()=>loadPhaseResultWorker(file("worker.private.json"));
  const registered=await load();
  assert.deepEqual(registered.registeredProject,project);
  assert.equal(registered.nativeResultProtocol,protocol);
  await save("project.private.json",{...project,tenant_id:"lab:other"});
  await assert.rejects(registered.assertInstallation(),/INSTALLATION_CHANGED/);
  await assert.rejects(load(),/REGISTERED_SAAS_PROJECT_REQUIRED/);
  await save("project.private.json",project);
  await save("review.private.json",{...review,candidate_sha:"c".repeat(40)});
  await assert.rejects(load(),/APPROVED_PROJECT_SCOPE_MISMATCH/);
  await save("review.private.json",{...review,registered_project_file:null});
  const history=await load();
  assert.equal(history.registeredProject,undefined);
  assert.equal(history.nativeResultProtocol,protocol);
  assert.equal(history.permitReaderDsnFile,undefined);
  for(const dsn of [phase.experiment_dsn_file,phase.runtime_dsn_file]){
    await save("worker.private.json",{...worker,permit_reader_dsn_file:dsn});
    await assert.rejects(load(),/SAAS_DISTINCT_READER_REQUIRED/);
  }
  const observer=file("read-only.private");
  await writeFile(observer,"postgresql://observer:private@127.0.0.1:5432/lab",{mode:0o600});
  await save("worker.private.json",{...worker,permit_reader_dsn_file:observer});
  const scoped=await load();
  assert.equal(scoped.permitReaderDsnFile,observer);
  await scoped.assertInstallation();
  await assert.rejects(readFile(phase.experiment_dsn_file),{code:"ENOENT"});
  await writeFile(observer,"postgresql://observer:rotated@127.0.0.1:5432/lab");
  await assert.rejects(scoped.assertInstallation(),/INSTALLATION_CHANGED/);
  const recoveryCallId=randomUUID();
  const recovery={...worker,schema_version:14,native_result_protocol:saasAdmissionRecoveryProfile,
    permit_reader_dsn_file:observer,recovery_call_id:recoveryCallId,limits:{...worker.limits,model_calls:2}};
  await save("worker.private.json",recovery);
  assert.equal((await load()).recoveryCallId,recoveryCallId);
  for(const override of [{recovery_call_id:"unbound"}, {permit_reader_dsn_file:undefined},
    {limits:{...recovery.limits,model_calls:3}}]) {
    await save("worker.private.json",{...recovery,...override});
    await assert.rejects(load(),/CONFIG_INVALID|BUDGET_INVALID/);
  }
});

for(const scenario of ["closure","recovery"] as const)test(
  `PG + Worker + MCP 客服结果续查核对 QA 与登记项目 (${scenario})`,{skip:!databaseUrl,timeout:45000},async t=>{
  const f=findingFixture(),original=f.parent,source=original.review_request!,repo="https://github.com/guangxinsuuu/EvidSupportSUT.git";
  const prefix="services/genai-support-sut/",pack=installedBusinessPack("saas-support"),parentId=f.grant.parent_run_id;
  const repository={kind:"LOCAL_REGISTERED_GIT",repository_ref:"evid-support"} as const;
  const project:RegisteredReviewProject={tenant_id:"lab:saas-result",project_id:"support",product_id:"evid-support",repository,
    comparison:{basis:"REGISTERED_BASELINE",baseline_commit:original.baseline_sha},business_pack:pack};
  const parent={...original,input_provenance:"REGISTERED_EXTERNAL_PRODUCT" as const,catalog_commit:pack.knowledge.revision,
    product_binding:{schema_version:1,product_id:project.product_id,repository_url:repo,logical_prefix:prefix,
      baseline:{commit:original.baseline_sha,tree:"3".repeat(40)},candidate:{commit:original.candidate_sha,tree:"4".repeat(40)},
      egap_commit:"5".repeat(40),authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT",remote_attestation:false} as const,
    review_request:{...source,request_id:"review:support-"+parentId,baseline:{...source.baseline,source_ref:repo},
      candidate:{...source.candidate,source_ref:repo}},
    changes:original.changes.map(change=>({...change,path:prefix+change.path})),
    materials:original.materials.map(material=>material.kind==="UNTRUSTED_DIFF"?
      {...material,repository_id:project.product_id,source_path:material.path,path:prefix+material.path}:material)};
  // 原件走实际 MCP。合成模型只在恢复分支通过标准 Graph 提交已绑定的候选行为反例。
  let modelRequests=0;
  const modelServer=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"fixture",digest:"f".repeat(64)}]}));return;}
    modelRequests++;
    if(scenario!=="recovery"){res.writeHead(500).end();return;}
    let wire="";for await(const chunk of req)wire+=String(chunk);
    const view=JSON.parse(JSON.parse(wire).messages[1].content).context_view as Json;
    assert.deepEqual(view.allowed_actions,["REPORT_FINDING","STOP"]);
    const basis=(view.finding_assessment as Json).basis as Json;
    const body={action_kind:"REPORT_FINDING",hypothesis_refs:[],expected_information:"核对封存事实后的重评",
      rationale:"按本轮两侧原件登记限定反例",decision_frame:{
        unresolved_questions:[{id:"Q1",question:"封存后是否新建评估任务？",why_unresolved:"根因仍需调查",evidence_refs:basis.evidence_material_refs}],
        selected_question_id:"Q1",outcome_branches:[{observation:"候选复用旧任务",implication:"登记行为差异",next_action:"REPORT_FINDING"},
          {observation:"原件不足",implication:"保留未决问题",next_action:"STOP"}]},
      payload:{version:1,basis_ref:basis.ref,summary:"候选未为已封存的新事实创建重评任务。",unresolved_causes:["尚未定位源码根因。"]}};
    res.end(JSON.stringify({done:true,model:"fixture",message:{content:JSON.stringify(body)},prompt_eval_count:90,eval_count:50}));
  });
  await new Promise<void>(done=>modelServer.listen(0,"127.0.0.1",done));
  t.after(async()=>{modelServer.closeAllConnections();await new Promise<void>(done=>modelServer.close(()=>done()));});
  const model={endpoint:`http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`,
    name:"fixture",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:1000};
  const runtime=new Runtime({databaseUrl:databaseUrl!,registeredProject:project,model,plannerPrompt:"scope-fixture"});
  const followupProfile=scenario==="recovery"?saasAdmissionRecoveryProfile:saasAdmissionClosureProfile;
  const permitId=f.grant.permit_id,priorId=phaseResultRunId(parentId,permitId,saasAdmissionReviewProfile),
    followupId=phaseResultRunId(parentId,permitId,followupProfile);
  // 真实 Graph 只在仓库许可的 artifacts/ 目录创建执行报告。
  const ids=[parentId,priorId,followupId],privateRoot=path.join(process.cwd(),"artifacts/phase-result-worker-tests",randomUUID());
  t.after(async()=>{
    try {
      for(const table of ["events","outbox","operations","calls"])
        await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE run_id=ANY($1::uuid[])`,[ids]);
      await runtime.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])",[ids]);
    } finally{await runtime.close();await rm(privateRoot,{recursive:true,force:true});}
  });
  await runtime.store.migrate();
  const admission=new ProjectReviewAdmission(project),task=admission.freezeTask(parent,repository);
  await runtime.acceptRun(parent,"test-token-for-saas-registered-read",undefined,parentId,task);
  const updateState=(id:string,fields:Json)=>runtime.store.pool.query(
    "UPDATE verify_runtime.runs SET state=state||$2::jsonb WHERE id=$1",[id,fields]);
  await updateState(parentId,{status:"STOPPED"});
  const input:PhaseResultWorkerInput={databaseUrl:databaseUrl!,phaseConfigFile:f.grant.config_file,parentRunId:parentId,
    permitId,baselineSha:parent.baseline_sha,candidateSha:parent.candidate_sha,model,
    nativeResultProtocol:saasAdmissionReviewProfile,reviewProfile:saasAdmissionReviewProfile,
    intakePolicy:"BOUND_ORIGINALS_AND_RULE_V1",registeredProject:project,installationDigest:"1".repeat(64),
    limits:{model_calls:5,reads:8,no_progress:2,plan_repairs:0},async assertInstallation(){}};
  const native=saasAdmissionOriginals(f,parent);
  let opens=0,graphs=0;
  const port:PhaseResultBootstrapPort={
    async bindCurrent(expected){opens++;return {...f.grant,...expected};},
    async readFresh(){return structuredClone(native);}
  };
  const options={port,privateRoot,graph:async()=>{graphs++;}};
  await assert.rejects(runPhaseResultWorker({...input,registeredProject:{...project,project_id:"other"}},"run",options),
    /REVIEW_TASK_BINDING_MISMATCH/);
  const {registeredProject:_registered,...legacyInput}=input;
  await assert.rejects(runPhaseResultWorker(legacyInput,"run",options),/PARENT_PROJECT_MISMATCH/);
  await assert.rejects(runPhaseResultWorker(input,"run",options),/REGISTERED_PHASE_RESULT_PARENT_NOT_ACCEPTED/);
  assert.equal(opens,0);
  await updateState(parentId,{status:"PLANNED",stop_reason:"SCOPED_PLAN_ACCEPTED"});
  const result=await runPhaseResultWorker(input,"run",options);
  assert.equal(result.run_id,priorId);
  assert.equal(result.original_intake_status,"INTAKE_ORIGINALS_COMPLETE");
  assert.equal(result.independent_evidence_status,"SCOPED_FAILURE_SUPPORTED");

  const followup={...input,nativeResultProtocol:followupProfile,reviewProfile:followupProfile,
    limits:{...input.limits,model_calls:2}};
  if(scenario==="recovery") {
    // 预置进程中断时遗留的派发行，由真实 Runtime 时限扫描生成 UNKNOWN 事件。
    const callId=randomUUID();
    await runtime.store.pool.query(`INSERT INTO verify_runtime.calls
      (id,run_id,command_id,basis,status,context_ref,request,request_text,deadline)
      VALUES($1,$2,'interrupted',1,'DISPATCHED','fixture','{}','{}',now()-interval '1 second')`,[callId,priorId]);
    await runtime.store.pool.query("INSERT INTO verify_runtime.outbox(id,run_id,kind,status) VALUES($1,$2,'MODEL','DISPATCHED')",[callId,priorId]);
    await updateState(priorId,{model_calls_used:1});
    const blocked=await runPhaseResultWorker(input,"status",options);
    assert.equal(blocked.run_status,"BLOCKED");assert.equal(blocked.pending_reconciliation,true);
    await runtime.store.transaction(async client=>{
      // 在隔离事务检查新 GitHub 超时策略。回滚后继续验证本机 Worker 原有的崩溃恢复。
      await client.query("SAVEPOINT timeout_receipt_fixture");
      const reason="MODEL_EXECUTION_UNCERTAIN";
      const timeout={schema_version:1,clock_basis:"CLIENT_MONOTONIC_ELAPSED_MS",phase:"AWAITING_RESPONSE_HEADERS",
        outcome:"FAILED",failure_code:"MODEL_TRANSPORT_TIMEOUT",dispatch_started_elapsed_ms:1.2,
        response_bytes_received:0,http_status:null,response_headers_elapsed_ms:null,first_body_byte_elapsed_ms:null};
      await client.query("UPDATE verify_runtime.calls SET error_code=$2,transport_observation=$3 WHERE id=$1",[callId,reason,timeout]);
      await client.query(`UPDATE verify_runtime.events SET payload=payload||$2::jsonb
        WHERE run_id=$1 AND kind='MODEL_UNKNOWN' AND payload->>'model_call_id'=$3`,[priorId,{reason},callId]);
      await assert.rejects(requireUnresolvedSaasModelCall(client,priorId,callId),/RECOVERY_CALL_UNAVAILABLE/);
      await requireUnresolvedSaasModelCall(client,priorId,callId,reason);
      await client.query("UPDATE verify_runtime.calls SET transport_observation=$2 WHERE id=$1",
        [callId,{...timeout,phase:"READING_RESPONSE_BODY",response_bytes_received:12,http_status:200}]);
      await assert.rejects(requireUnresolvedSaasModelCall(client,priorId,callId,reason),/RECOVERY_CALL_UNAVAILABLE/);
      await client.query("ROLLBACK TO SAVEPOINT timeout_receipt_fixture");
    });
    const recovery={...followup,permitReaderDsnFile:path.join(privateRoot,"observer.private"),recoveryCallId:callId};
    native.execution_permission_current_status="ACTIVE";
    await assert.rejects(runPhaseResultWorker(recovery,"run",options),/RECOVERY_PERMIT_NOT_REVOKED/);
    native.execution_permission_current_status="REVOKED";
    await assert.rejects(runPhaseResultWorker({...recovery,recoveryCallId:randomUUID()},"run",options),/RECOVERY_CALL_UNAVAILABLE/);
    // 原回复已到的情况走原调用对账，即使 Run 状态仍显示 BLOCKED。
    await runtime.store.pool.query("UPDATE verify_runtime.calls SET raw_response='late-original' WHERE id=$1",[callId]);
    await assert.rejects(runPhaseResultWorker(recovery,"run",options),/RECOVERY_CALL_UNAVAILABLE/);
    await runtime.store.pool.query("UPDATE verify_runtime.calls SET raw_response=NULL WHERE id=$1",[callId]);
    await assert.rejects(readFile(path.join(privateRoot,followupId,"launch.private.json")),{code:"ENOENT"});
    const runOptions={port,privateRoot};
    const recovered=await runPhaseResultWorker(recovery,"run",runOptions);
    const audit=await runPhaseResultWorker(recovery,"audit",runOptions);
    assert.equal(recovered.run_id,followupId);
    if(!recovered.scoped_finding_registered) {
      const directory=path.join(privateRoot,followupId);
      const output=(await readdir(directory)).find(file=>file.startsWith("graph."));
      const graph=output?JSON.parse(await readFile(path.join(directory,output),"utf8")):null;
      assert.fail(JSON.stringify({recovered,model_decisions:audit.model_decisions,graph_outcome:graph?.outcome,trace:graph?.trace}));
    }
    assert.equal(recovered.final_eligible,false);
    assert.equal(recovered.release_authorized,false);
    assert.equal(recovered.current_candidate_coverage_updated,false);
    assert.equal(audit.recovery_call_id,callId);
    assert.equal(audit.finding_basis_revalidated,true);
    assert.equal((await runPhaseResultWorker(recovery,"run",runOptions)).graph_started,false);
    assert.equal(modelRequests,1);
    const original=(await runtime.store.pool.query("SELECT status,raw_response,usage,applied FROM verify_runtime.calls WHERE id=$1",[callId])).rows;
    assert.deepEqual(original,[{status:"UNKNOWN",raw_response:null,usage:null,applied:false}]);
    return;
  }
  // 补评只接旧 Run 的真实读取。改变项目标识模拟错配记录；恢复原记录后才准入。
  await updateState(priorId,{status:"STOPPED",stop_reason:"NO_PROGRESS_LIMIT",latest_feedback:{status:"CACHE_REUSED"},
    no_progress:input.limits.no_progress,project_scope_sha256:"0".repeat(64)});
  await assert.rejects(runPhaseResultWorker(followup,"run",options),/PHASE_WORKER_ADMISSION_CLOSURE_PROJECT_CHANGED/);
  assert.equal(graphs,1);
  await updateState(priorId,{project_scope_sha256:admission.scopeDigest});
  const closed=await runPhaseResultWorker(followup,"run",options);
  assert.equal(closed.run_id,followupId);assert.equal(closed.independent_evidence_status,"SCOPED_FAILURE_SUPPORTED");
  assert.equal(closed.final_eligible,false);assert.equal(closed.release_authorized,false);
  assert.equal(closed.current_candidate_coverage_updated,false);
  assert.equal(graphs,2);assert.equal(modelRequests,0);
});

test("PG session lease rejects another owner and does not reconnect after exact backend termination",{skip:!databaseUrl,timeout:15000},async()=>{
  const id=randomUUID(),pool=new pg.Pool({connectionString:databaseUrl});
  const first=await PhaseResultLease.acquire(databaseUrl!,id);
  try {
    await assert.rejects(PhaseResultLease.acquire(databaseUrl!,id),/ALREADY_RUNNING/);
    // 只终止本测试随机 Run 对应的锁持有者；不按 application_name 扫荡其他 Worker。
    const owners=await pool.query<{pid:number}>(`SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=1
      AND classid=((hashtextextended($1,935678)>>32)&4294967295)::oid
      AND objid=(hashtextextended($1,935678)&4294967295)::oid`,[id]);
    assert.equal(owners.rows.length,1);
    await pool.query("SELECT pg_terminate_backend($1)",[owners.rows[0]!.pid]);
    await assert.rejects(first.assertHeld(),/LEASE_LOST/);
    const next=await PhaseResultLease.acquire(databaseUrl!,id);
    try{await next.assertHeld();await assert.rejects(first.assertHeld(),/LEASE_LOST/);}finally{await next.close();}
  }finally{await first.close();await pool.end();}
});

/** 合成模型按协议消费材料，不评价风险选择正确性，不计入真实模型质量门禁。 */
function modelProposal(context:Json):Json {
  const initial=!(context.hypotheses as unknown[]).length;
  const refs=(context.allowed_evidence_refs as string[]).filter(ref=>ref==="diff:change"||ref.startsWith("phase-result:"));
  const focus=context.investigation_focus as Json,restricted=focus.restricted_material_refs as string[]|null;
  const material=(context.material_index as Json[]).find(m=>(restricted??[]).includes(String(m.material_ref))&&(m.read_windows as unknown[]).length);
  const action=initial?"UPDATE_DIRECTION":material?"READ":"STOP";
  return {action_kind:action,requirement_refs:["R6"],...(initial?{}:{hypothesis_refs:["H1"]}),evidence_refs:refs,
    hypothesis_updates:initial?[{id:"H1",statement:"合成结果需要逐件检查",status:"OPEN",evidence_refs:["diff:change"]}]:[],
    expected_information:"读取当前候选的原 QA 材料",rationale:"只验证恢复和协议，不签发业务通过",
    decision_frame:{unresolved_questions:[{id:"Q1",question:"还缺少哪些原件？",why_unresolved:"尚未核验完整业务语义",evidence_refs:refs}],
      selected_question_id:"Q1",outcome_branches:[{observation:"材料齐全",implication:"结束协议测试",next_action:"STOP"},
        {observation:"仍有缺项",implication:"继续读取",next_action:"READ"}]},
    payload:initial?{focus:"H1"}:material?{material_ref:material.material_ref,...Object.fromEntries(Object.entries((material.read_windows as Json[])[0]!)
      .filter(([key])=>["start_line","end_line"].includes(key)))}:{reason:"WORKER_PROTOCOL_ONLY"}};
}

for(const loseLease of [false,true])test(loseLease
  ? "PG + worker + Python Graph: lease lost during model response keeps cost and blocks late proposal and restart"
  : "PG + worker + Python Graph: interrupted first call resumes same run, no redispatch on terminal/status/config drift",{
  skip:!databaseUrl,timeout:45000},async t=>{
  const parent=parentBundle();parent.review_request={...parent.review_request!,request_id:"review:worker-"+randomUUID()};
  const f=fixture(digest(parent)),id=phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id);
  const root=path.join(process.cwd(),"artifacts/phase-result-worker-tests",randomUUID());
  let calls=0,modelIdentity="e".repeat(64),identityReads=0;
  const model=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/api/tags"){
      identityReads++;res.end(JSON.stringify({models:[{name:"phase-worker-protocol-stub",digest:modelIdentity}]}));return;
    }
    let raw="";for await(const chunk of req)raw+=String(chunk);
    const context=JSON.parse(JSON.parse(raw).messages[1].content).context_view as Json;calls++;
    if(loseLease) {
      const owner=await runtime.store.pool.query<{pid:number}>(`SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=1
        AND classid=((hashtextextended($1,935678)>>32)&4294967295)::oid AND objid=(hashtextextended($1,935678)&4294967295)::oid`,[id]);
      assert.equal(owner.rows.length,1);
      await runtime.store.pool.query("SELECT pg_terminate_backend($1)",[owner.rows[0]!.pid]);
    }
    res.end(JSON.stringify({done:true,model:"phase-worker-protocol-stub",message:{content:JSON.stringify(modelProposal(context))},prompt_eval_count:100,eval_count:80}));
  });
  await new Promise<void>(done=>model.listen(0,"127.0.0.1",done));
  // 构造器拒绝漂移配置时也释放已启动的协议服务器，避免错误被悬挂进程掩盖。
  t.after(async()=>{model.closeAllConnections();await new Promise<void>(done=>model.close(()=>done()));});
  const base:RuntimeConfig={databaseUrl:databaseUrl!,plannerPrompt:"protocol-test",
    model:{endpoint:`http://127.0.0.1:${(model.address() as AddressInfo).port}`,name:"phase-worker-protocol-stub",digest:"f".repeat(64),timeoutMs:5000,maxOutputTokens:2000},
    planningConfirmation:{schema_version:1,authority:"LOCAL_OPERATOR_CALIBRATION",operator_ref:"lab:worker-test",purpose:"协议夹具",bundle_digest:digest(parent),
      requirement_refs:["R6"],acknowledged_gap_ids:[],execution_authorized:false,release_authorized:false}};
  const runtime=new Runtime(base);await runtime.store.migrate();
  t.after(async()=>{
    try {for(const table of ["events","outbox","operations","calls"])await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE run_id=ANY($1::uuid[])`,[[id,f.grant.parent_run_id]]);
      await runtime.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])",[[id,f.grant.parent_run_id]]);
    }finally{await runtime.close();await rm(root,{recursive:true,force:true});}
  });
  await runtime.acceptRun(parent,"parent-test-token-".repeat(3),{model_calls:2,reads:1,no_progress:1,plan_repairs:0},f.grant.parent_run_id);
  const input:PhaseResultWorkerInput={databaseUrl:databaseUrl!,phaseConfigFile:f.grant.config_file,parentRunId:f.grant.parent_run_id,
    permitId:f.grant.permit_id,baselineSha:parent.baseline_sha,candidateSha:parent.candidate_sha,
    installationDigest:"a".repeat(64),async assertInstallation(){},model:base.model,limits:{model_calls:10,reads:6,no_progress:2,plan_repairs:0}};
  const port:PhaseResultBootstrapPort={...f.port,async bindCurrent(expected){return {...f.grant,...expected};}};
  const options={port,privateRoot:root};
  await assert.rejects(runPhaseResultWorker(input,"status",options),/RUN_NOT_STARTED/);
  assert.equal(identityReads,0);
  // 已验证来源可在修好模型后用同一许可启动。身份不符时，账本和私有凭据都仍未创建。
  await assert.rejects(runPhaseResultWorker(input,"run",options),/PHASE_WORKER_MODEL_IDENTITY_UNAVAILABLE/);
  assert.equal(calls,0);assert.equal(identityReads,1);
  assert.equal((await runtime.store.pool.query("SELECT 1 FROM verify_runtime.runs WHERE id=$1",[id])).rowCount,0);
  assert.equal((await runtime.store.pool.query("SELECT 1 FROM verify_runtime.calls WHERE run_id=$1",[id])).rowCount,0);
  await assert.rejects(readFile(path.join(root,id,"launch.private.json")),{code:"ENOENT"});
  modelIdentity=input.model.digest;
  if(loseLease) {
    await assert.rejects(runPhaseResultWorker(input,"run",options),/PHASE_WORKER_STOPPED|PHASE_WORKER_LEASE_LOST/);
    const saved=(await runtime.store.pool.query<{state:Json}>("SELECT state FROM verify_runtime.runs WHERE id=$1",[id])).rows[0]!.state;
    assert.equal(saved.status,"BLOCKED");assert.equal(saved.model_calls_used,1);assert.equal(saved.reads_used,0);
    const call=(await runtime.store.pool.query<{status:string;usage:Json;raw_response:string}>("SELECT status,usage,raw_response FROM verify_runtime.calls WHERE run_id=$1",[id])).rows[0]!;
    assert.equal(call.status,"UNKNOWN");assert.equal(call.usage.prompt_tokens,100);assert.ok(call.raw_response.length>0);
    const again=await runPhaseResultWorker(input,"run",options);
    assert.equal(again.graph_started,false);assert.equal(again.pending_reconciliation,true);assert.equal(calls,1);
    return;
  }
  // Graph 在模型完成后、提交动作之前消失。COMPLETED pending_decision 必须复用原文。
  const first=await runPhaseResultWorker(input,"run",{...options,async graph(launch:GraphLaunch){
    await assert.rejects(runPhaseResultWorker(input,"run",options),/ALREADY_RUNNING/);
    const token=await readFile(launch.token_file,"utf8"),headers={authorization:`Bearer ${token}`,"content-type":"application/json"};
    const url=`${launch.runtime_origin}/runs/${launch.run_id}`;
    const state=await (await fetch(url,{headers})).json() as Json;
    const result=await fetch(url+"/decide",{method:"POST",headers,body:JSON.stringify({command_id:state.next_command_id,based_on_decision_revision:state.decision_basis_revision})});
    assert.equal(result.status,200);assert.equal(((await result.json()) as Json).status,"COMPLETED");
    throw new Error("SIMULATED_GRAPH_DISAPPEARANCE");
  }});
  assert.equal(first.run_status,"ACTIVE");assert.equal(first.graph_interrupted,true);assert.equal(calls,1);
  const credential=await readFile(path.join(root,id,"launch.private.json"),"utf8");
  const identityReadsBeforeStatus=identityReads;
  const status=await runPhaseResultWorker(input,"status",options);assert.equal(status.graph_started,false);assert.equal(calls,1);
  assert.equal(identityReads,identityReadsBeforeStatus);
  await assert.rejects(runPhaseResultWorker({...input,limits:{...input.limits,model_calls:11}},"run",options),/LAUNCH_CONFLICT/);
  await assert.rejects(runPhaseResultWorker({...input,model:{...input.model,seed:11}},"run",options),/LAUNCH_CONFLICT/);assert.equal(calls,1);
  const resumed=await runPhaseResultWorker(input,"run",options);
  assert.equal(resumed.run_status,"STOPPED");assert.equal(resumed.model_calls_used,7);assert.equal(resumed.reads_used,5);assert.equal(calls,7);
  assert.equal(resumed.current_candidate_coverage_updated,false);assert.equal(resumed.final_eligible,false);
  assert.equal(await readFile(path.join(root,id,"launch.private.json"),"utf8"),credential);
  const finished=await runPhaseResultWorker(input,"run",options);assert.equal(finished.graph_started,false);assert.equal(calls,7);
  // 历史审核与恢复分开。模型配置已经变更，审计仍能复核原材料与成本，新的恢复入口保留旧身份限制。
  const drifted={...input,model:{...input.model,seed:37}};
  const audit=await runPhaseResultWorker(drifted,"audit",options);
  assert.equal(audit.status,"HISTORICAL_PHASE_RESULT_AUDITED");
  assert.equal(audit.run_id,id);assert.equal(audit.run_status,"STOPPED");
  assert.equal(audit.evidence_digest,f.grant.evidence_digest);
  assert.deepEqual(audit.model_usage,{model_calls:7,unknown_calls:0,known_input_tokens:700,known_output_tokens:560});
  const modelDecisions=audit.model_decisions as Json[];
  assert.equal(modelDecisions.length,7);
  assert.deepEqual(modelDecisions[0],{call_status:"COMPLETED",action_kind:"UPDATE_DIRECTION",applied:true,
    operation_status:"COMPLETED",error_code:null});
  assert.equal(modelDecisions.at(-1)!.action_kind,"STOP");
  assert.equal(audit.graph_started,false);assert.equal(audit.final_eligible,false);assert.equal(calls,7);
  assert.equal(await readFile(path.join(root,id,"launch.private.json"),"utf8"),credential);
  f.deny();await assert.rejects(runPhaseResultWorker(input,"audit",options),/SOURCE_ACCESS_DENIED/);
  await assert.rejects(runPhaseResultWorker(input,"run",options),/SOURCE_ACCESS_DENIED/);assert.equal(calls,7);
});

test("summary reports unknown original calls without evidence bodies or business PASS",()=>{
  const summary=phaseWorkerSummary(randomUUID(),{status:"ACTIVE",event_seq:5,model_calls_used:1,reads_used:0,
    model_calls:[{status:"UNKNOWN",raw_response:"private model body"}],operations:[]},false,false);
  assert.equal(summary.pending_reconciliation,true);assert.equal(summary.final_eligible,false);
  assert.doesNotMatch(JSON.stringify(summary),/private model body|raw_response/);
});
