import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {projectRepairRecheckContext,repairRecheckContextVersion} from "./decision-prompt.js";
import {installedBusinessPack,ProjectReviewAdmission} from "./registered-review.js";
import {allowedReviewActions} from "./review-profile.js";
import {mlInvalidImageRecheckVerdict,saasR6RecheckVerdict,repairRecheckDiagnosticRequestId,repairRecheckReadStatus,
  expandSaasDiagnosticDecision,saasDiagnosticModelSchema,saasR6DiagnosticContextVersion,
  type RepairRecheckReviewBundle} from "./repair-recheck-source.js";
import {Runtime} from "./runtime.js";
import {digest,sha,validateBundle,type Json,type Material,type ReleaseBundle,type RunState} from "./types.js";

function scope(requirement="ML.JOB_RECOVERY",diagnostic=false) {
  const products=JSON.parse(readFileSync(new URL("../../../config/external-products.v1.json",import.meta.url),"utf8")).products;
  const saas=requirement==="R6";
  const product=products.find((entry:Json)=>entry.id===(saas?"evid-support":"ml-inference"));
  const commit=(letter:string,tree:string)=>({commit:letter.repeat(40),tree:tree.repeat(40)});
  const baseline=commit("a","1"),repairInput=commit("b","2"),candidate=commit("c","1");
  const originalRun=randomUUID(),run=randomUUID(),experiment=randomUUID(),permit=randomUUID();
  const evidence=sha("native C1 receipt");
  const suffixes=diagnostic?["scope","baseline-status","candidate-status"]:["scope","verdict","baseline-qa","candidate-qa"];
  const refs=suffixes.map(suffix=>`repair-recheck:${evidence}:${suffix}`);
  const materials:Material[]=refs.map((ref,i)=>{
    const content=`material ${i}\nobservation\nlast line`;
    return {material_ref:ref,kind:"CURRENT_REPAIR_RECHECK",title:ref,git_commit:candidate.commit,
      path:`repair-evidence/${i}.json`,sha256:sha(content),content,
      provenance:{candidate_sha:candidate.commit,experiment_run_id:experiment,permit_id:permit,evidence_digest:evidence}};
  });
  const goal=saas?"复验客服新事实允许重新评估":"复验当前候选的同一推理 Job 恢复";
  const bundle:RepairRecheckReviewBundle={
    schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",
    input_provenance:"REGISTERED_EXTERNAL_PRODUCT",goal,baseline_sha:baseline.commit,candidate_sha:candidate.commit,
    catalog_commit:"e".repeat(40),catalog_basis_commit:"e".repeat(40),requirement_refs:[requirement],
    changes:[],materials,catalog:{status:"DRAFT",dispatch_authorized:false},gaps:[],
    current_candidate_coverage:[],evaluation_status:"NOT_RUN",
    product_binding:{schema_version:1,product_id:product.id,repository_url:product.repository_url,logical_prefix:product.logical_prefix,
      baseline,candidate,egap_commit:"e".repeat(40),authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT",remote_attestation:false},
    review_request:{schema_version:1,request_id:"review:"+randomUUID(),revision:3,requester_ref:"operator:test",
      owner_ref:"owner:test",goal,non_goals:[],known_gaps:[],predecessor_run_id:originalRun,
      baseline:{commit:baseline.commit,source_ref:product.repository_url,reason:"固定比较基线"},
      candidate:{commit:candidate.commit,source_ref:product.repository_url},
      requirements:[{id:requirement,kind:"PRESERVE",statement:saas?"新事实可创建新的评估 Job":"回收租约后继续原 Job",
        material_ref:"rule:"+requirement,authority:"LOCAL_CALIBRATION",status:"CONFIRMED_LOCAL",owner_ref:"owner:test"}]},
    repair_recheck_source:{schema_version:diagnostic?6:1,
      kind:diagnostic?"LOCAL_CURRENT_REPAIR_RECHECK_DIAGNOSTIC":"LOCAL_CURRENT_REPAIR_RECHECK",review_run_id:run,
      original_finding_run_id:originalRun,original_bundle_digest:sha("prior finding bundle"),finding_ref:"finding:"+randomUUID(),
      experiment_run_id:experiment,permit_id:permit,subject_digest:sha("frozen subject"),evidence_digest:evidence,
      baseline,repair_input:repairInput,candidate,requirement_ref:requirement,
      obligation_ref:saas?"R6:NEW_FACTS_NEW_ASSESSMENT":"ml.recovery.same_job",
      materials:materials.map(({material_ref,sha256})=>({material_ref,sha256})),
      business_execution_authorized:false,release_authorized:false},
  };
  const state:RunState={run_id:run,status:"ACTIVE",candidate_epoch:1,decision_basis_revision:1,
    event_seq:0,config_digest:sha("config"),limits:{model_calls:8,reads:6,no_progress:2},
    model_calls_used:0,reads_used:0,no_progress:0,hypotheses:[],read_receipts:[],latest_feedback:null,stop_reason:null};
  return {bundle,state};
}

function receipt(material:Material,start:number,end:number):Json {
  const content=material.content.split("\n").slice(start-1,end).join("\n");
  return {status:"COMPLETED",transport:"MCP_REPAIR_RECHECK",candidate_epoch:1,receipt_ref:"read:"+randomUUID(),
    material_ref:material.material_ref,source_sha256:material.sha256,provenance:material.provenance,
    start_line:start,end_line:end,fragment_sha256:sha(content),content};
}

test("空源码差异只允许登记的复验，并保持三版本与四份原件绑定",()=>{
  const {bundle}=scope();
  assert.deepEqual(validateBundle(bundle),bundle);
  const {repair_recheck_source:_removed,...ordinary}=bundle;
  assert.throws(()=>validateBundle(ordinary),/INVALID_RELEASE_BUNDLE/);
  const changedTree=structuredClone(bundle);
  changedTree.repair_recheck_source.candidate.tree="3".repeat(40);
  assert.throws(()=>validateBundle(changedTree),/REPAIR_RECHECK_DIFF_REQUIRED/);
  const repeatedCandidate=structuredClone(bundle);
  repeatedCandidate.repair_recheck_source.repair_input.commit=repeatedCandidate.candidate_sha;
  assert.throws(()=>validateBundle(repeatedCandidate),/REPAIR_RECHECK_BINDING_INVALID/);
  const swapped=structuredClone(bundle);
  swapped.materials[3]!.provenance!.permit_id=randomUUID();
  assert.throws(()=>validateBundle(swapped),/REPAIR_RECHECK_MANIFEST_INVALID/);
});

test("GitHub C1 只能由安装的同一份原生复验来源准入",async()=>{
  const {bundle}=scope("R6");
  const pack=installedBusinessPack("saas-support");
  bundle.catalog_commit=pack.knowledge.revision;
  bundle.repair_recheck_source.schema_version=5;
  const source={kind:"GITHUB_PULL_REQUEST",installation_id:"123",repository_id:"456",pull_request:18,
    target_ref:"refs/heads/main",target_commit:bundle.baseline_sha} as const;
  const project=new ProjectReviewAdmission({tenant_id:"fixture",project_id:"github-c1",product_id:"evid-support",
    repository:{kind:source.kind,installation_id:source.installation_id,repository_id:source.repository_id,
      allowed_target_refs:[source.target_ref]},business_pack:pack,comparison:{basis:"PULL_REQUEST_MERGE_BASE"}});
  const task=project.freezeTask(bundle,source),run=bundle.repair_recheck_source.review_run_id;
  const base={databaseUrl:"postgresql://fixture:fixture@127.0.0.1:9/fixture",registeredProject:project.profile,plannerPrompt:"test",
    model:{name:"unused",endpoint:"http://127.0.0.1:9",digest:sha("unused"),timeoutMs:1000,maxOutputTokens:128}};
  const without=new Runtime(base);
  try {
    await assert.rejects(without.acceptRun(bundle,randomUUID()+randomUUID(),undefined,run,task),/REPAIR_RECHECK_RUN_IDENTITY_MISMATCH/);
  } finally { await without.close(); }
  const wrong=sha("different C1");
  assert.throws(()=>new Runtime({...base,githubRepairRecheckBinding:wrong}),/GITHUB_REPAIR_RECHECK_REQUIRES_SCOPED_ORIGINALS/);
  const bound=new Runtime({...base,githubRepairRecheckBinding:wrong,repairRecheckIntake:"BOUND_ORIGINALS_V1",
    repairRecheckClosure:"SCOPED_NATIVE_QA_V1",repairRecheckSource:{identity:{binding_digest:wrong},
      async authorize(){throw new Error("UNEXPECTED_READ");},async read(){throw new Error("UNEXPECTED_READ");}}});
  try {
    await assert.rejects(bound.acceptRun(bundle,randomUUID()+randomUUID(),undefined,run,task),/GITHUB_REPAIR_RECHECK_BINDING_MISMATCH/);
  } finally { await bound.close(); }
});

test("复验读完要求当前 Run 的无断点真回执，始终保留覆盖与发布缺口",()=>{
  const {bundle,state}=scope();
  const last=bundle.materials[3]!;
  const firstTwo=bundle.materials.slice(0,3).map(row=>receipt(row,1,3));
  state.read_receipts=[...firstTwo,receipt(last,1,1),receipt(last,3,3)];
  const complete=receipt(last,2,2);
  for(const change of [{status:"UNKNOWN"},{candidate_epoch:0},{transport:"PINNED_MEMORY"},
    {provenance:{...last.provenance,permit_id:randomUUID()}},{fragment_sha256:sha("wrong fragment")}]) {
    state.read_receipts.push({...complete,...change});
    assert.deepEqual(repairRecheckReadStatus(bundle,state).unread_material_refs,[last.material_ref]);
    state.read_receipts.pop();
  }
  assert.deepEqual(allowedReviewActions(bundle,state),["READ","STOP"]);
  state.read_receipts.push(complete);
  assert.deepEqual(repairRecheckReadStatus(bundle,state),{status:"REPAIR_RECHECK_READ_COMPLETE",
    unread_material_refs:[],current_candidate_coverage:[],final_eligible:false});
  assert.deepEqual(allowedReviewActions(bundle,state),["STOP"]);
  assert.equal(repairRecheckReadStatus(bundle,{...state,run_id:bundle.repair_recheck_source.original_finding_run_id}).status,
    "REPAIR_RECHECK_READ_REQUIRED");
  assert.equal(repairRecheckReadStatus(bundle,{...state,candidate_epoch:2}).status,"REPAIR_RECHECK_READ_REQUIRED");
});

test("真实 C1 的独立 QA 判定只来自同一候选四份已读取原件",()=>{
  const {bundle,state}=scope();bundle.repair_recheck_source.schema_version=3;
  const verdict=bundle.materials.find(m=>m.material_ref.endsWith(":verdict"))!;
  verdict.content=JSON.stringify({verdict:"SCOPED_RECOVERY_PRESERVED",authority:"ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_REPAIR_CALIBRATION",
    coverage:[],final_eligible:false,release_authorized:false});
  verdict.sha256=sha(verdict.content);
  bundle.repair_recheck_source.materials.find(m=>m.material_ref===verdict.material_ref)!.sha256=verdict.sha256;
  validateBundle(bundle);
  state.read_receipts=bundle.materials.slice(0,3).map(m=>receipt(m,1,m.content.split("\n").length));
  assert.equal(repairRecheckReadStatus(bundle,state).business_verdict,"NOT_EVALUATED");
  const last=bundle.materials[3]!;
  state.read_receipts.push(receipt(last,1,last.content.split("\n").length));
  assert.deepEqual(repairRecheckReadStatus(bundle,state),{status:"REPAIR_RECHECK_READ_COMPLETE",unread_material_refs:[],
    purpose:"CURRENT_CANDIDATE_RECHECK",business_verdict:"SCOPED_RECOVERY_PRESERVED",verdict_material_ref:verdict.material_ref,
    current_candidate_coverage:[],final_eligible:false});
  assert.equal(repairRecheckReadStatus(bundle,{...state,candidate_epoch:2}).business_verdict,"NOT_EVALUATED");
});

test("坏图片 C1 不采用租约裁决。范围、来源和本轮读取须相符",()=>{
  const foreign=scope().bundle;
  foreign.repair_recheck_source.schema_version=4;
  assert.throws(()=>validateBundle(foreign),/REPAIR_RECHECK_BINDING_INVALID/);
  const {bundle,state}=scope("ML.INVALID_IMAGE");
  bundle.repair_recheck_source.schema_version=4;
  const verdict=bundle.materials[1]!;
  for(const [authority,value,expected] of [
    ["ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_REPAIR_CALIBRATION","SCOPED_RECOVERY_PRESERVED","NOT_EVALUATED"],
    [mlInvalidImageRecheckVerdict.authority,mlInvalidImageRecheckVerdict.outcomes[0],mlInvalidImageRecheckVerdict.outcomes[0]],
  ]) {
    verdict.content=JSON.stringify({verdict:value,authority,coverage:[],final_eligible:false,release_authorized:false});
    verdict.sha256=sha(verdict.content);
    bundle.repair_recheck_source.materials[1]!.sha256=verdict.sha256;
    validateBundle(bundle);
    state.read_receipts=bundle.materials.map(m=>receipt(m,1,m.content.split("\n").length));
    const result=repairRecheckReadStatus(bundle,state);
    assert.equal(result.business_verdict,expected);
    assert.deepEqual(result.current_candidate_coverage,[]);
  }
});

test("C1 结算上下文保留完整原件、差异和失败回执，仍有调查动作时使用原视图",()=>{
  const {bundle,state}=scope();
  const view={allowed_actions:["READ","STOP"],candidate_recheck:{candidate_sha:bundle.candidate_sha},
    repair_recheck_read_status:repairRecheckReadStatus(bundle,state),known_gaps:["pending-qa"],
    latest_feedback:{status:"INVALID",validation_issues:[{path:"/evidence_refs",keyword:"uniqueItems"}]},
    changes:bundle.changes,capability_catalog:[{unavailable_for_recheck:"x".repeat(2_000)}],read_receipts:state.read_receipts};
  assert.equal(projectRepairRecheckContext(view),null);
  state.read_receipts=bundle.materials.map(m=>receipt(m,1,3));
  const ready={...view,allowed_actions:["STOP"],repair_recheck_read_status:repairRecheckReadStatus(bundle,state),
    read_receipts:state.read_receipts};
  const projected=projectRepairRecheckContext(ready)!;
  assert.equal(projected.receipt.version,repairRecheckContextVersion);
  assert.deepEqual(projected.view.read_receipts,ready.read_receipts);
  assert.deepEqual(projected.view.latest_feedback,ready.latest_feedback);
  assert.deepEqual(projected.view.changes,ready.changes);
  assert.deepEqual(projected.view.known_gaps,ready.known_gaps);
  assert.equal("capability_catalog" in projected.view,false);
});

test("客服诊断只在读齐当前 C1 原件后出示原动作；完整证据留在运行时",()=>{
  const {bundle,state}=scope("R6",true),source=bundle.repair_recheck_source,material=bundle.materials[0]!;
  const action={side:"candidate",action_id:randomUUID(),operation:"late_usage.receive",status:"UNKNOWN",
    evidence_needed:"ORIGINAL_BILLING_SOURCE_RECEIPT"};
  const lookup={side:"candidate",action_id:randomUUID(),operation:"late_usage.reconcile.1",status:"DISPATCHED",
    target_action_id:action.action_id,evidence_needed:"ORIGINAL_READ_ONLY_RECONCILIATION_RECEIPT"};
  const focus={open_actions:[action,lookup],qa:[{side:"candidate",status:"NOT_STARTED",original:"UNAVAILABLE"}]};
  const comparison={main_case:"late_usage",control_case:"post_claim_usage"};
  material.content=JSON.stringify({subject_digest:source.subject_digest,permit_state:"ACTIVE",business_verdict:"NOT_EVALUATED",
    obligation:{obligation_ref:source.obligation_ref,...comparison},native_execution_focus:focus});
  material.sha256=sha(material.content);
  source.materials[0]!.sha256=material.sha256;
  validateBundle(bundle);
  state.read_receipts=bundle.materials.slice(0,2).map(m=>receipt(m,1,m.content.split("\n").length));
  assert.equal(repairRecheckReadStatus(bundle,state).execution_diagnostic,undefined);
  assert.equal(saasDiagnosticModelSchema(bundle,state),undefined);
  state.read_receipts.push(receipt(bundle.materials[2]!,1,3));
  const status=repairRecheckReadStatus(bundle,state);
  assert.deepEqual(status.execution_diagnostic,{scope_material_ref:material.material_ref,permit_state:"ACTIVE",open_action_count:2,
    comparison,...focus});
  assert.equal(status.business_verdict,"NOT_EVALUATED");
  const context=projectRepairRecheckContext({allowed_actions:["STOP"],candidate_recheck:{candidate_sha:bundle.candidate_sha},
    repair_recheck_read_status:status,read_receipts:state.read_receipts,unused:"z".repeat(10000)})!;
  assert.equal(context.receipt.version,saasR6DiagnosticContextVersion);
  assert.deepEqual(context.view.execution_diagnostic,status.execution_diagnostic);
  assert.ok((context.view.read_receipts as Json[]).every(row=>!Object.hasOwn(row,"content")));
  assert.ok(state.read_receipts.every(row=>typeof row.content==="string"));
  const schema=saasDiagnosticModelSchema(bundle,state)!;
  assert.deepEqual((schema.properties as Json).original_action_id,{enum:[action.action_id,lookup.action_id]});
  const proposal={action_kind:"STOP",original_action_id:action.action_id,unresolved_question:"收到原用量凭证了吗？",
    evidence_request:"只查同一许可和操作键在计费源留下的接收回执。",
    if_original_is_confirmed:"对账原动作并保留独立 QA 缺项。",
    if_original_is_missing:"保持 UNKNOWN，保留待查回执。"};
  const expanded=expandSaasDiagnosticDecision(proposal,bundle,state)!;
  assert.deepEqual(expanded.evidence_refs,[material.material_ref]);
  assert.match(String((expanded.payload as Json).reason),new RegExp(action.action_id+".*UNKNOWN"));
  assert.match(String(expanded.expected_information),new RegExp(lookup.action_id+".*"+action.action_id));
  assert.equal((expanded.decision_frame as Json).selected_question_id,action.action_id);
  const pendingLookup=expandSaasDiagnosticDecision({...proposal,original_action_id:lookup.action_id},bundle,state)!;
  assert.deepEqual(pendingLookup.evidence_refs,[material.material_ref]);
  assert.match(String((pendingLookup.payload as Json).reason),new RegExp(lookup.action_id+".*DISPATCHED.*"+action.action_id));
  assert.equal((pendingLookup.decision_frame as Json).selected_question_id,lookup.action_id);
  assert.throws(()=>expandSaasDiagnosticDecision({...proposal,original_action_id:randomUUID()},bundle,state),
    /SAAS_RECHECK_DIAGNOSTIC_PROPOSAL_INVALID/);
  assert.throws(()=>expandSaasDiagnosticDecision({...proposal,expected_information:"replace official status"},bundle,state),
    /SAAS_RECHECK_DIAGNOSTIC_PROPOSAL_INVALID/);
});

const databaseUrl=process.env.EGAP_VERIFY_TEST_DATABASE_URL;
for(const scenario of ["complete","unknown","budget","native-closure","saas-r6-closure","saas-r6-diagnostic","saas-r6-followup"] as const)test("PG 原件入库先于修复复验: "+scenario,
  {skip:!databaseUrl,timeout:15_000},async t=>{
    const followUp=scenario==="saas-r6-followup",diagnostic=scenario==="saas-r6-diagnostic";
    const saas=diagnostic||scenario==="saas-r6-closure"||followUp;
    const native=scenario==="saas-r6-closure"||scenario==="native-closure"||followUp;
    const {bundle}=scope(saas?"R6":native?"ML.INVALID_IMAGE":"ML.JOB_RECOVERY",diagnostic),source=bundle.repair_recheck_source;
    const pack=installedBusinessPack(saas?"saas-support":"ml-inference",native&&!saas?"local-advisory.v2":undefined);
    const nativeVerdict=saas?saasR6RecheckVerdict.preserved:"SCOPED_INVALID_IMAGE_BEHAVIOR_PRESERVED";
    if(native){
      source.schema_version=saas?5:4;
      const verdict=bundle.materials[1]!;
      verdict.content=JSON.stringify({verdict:followUp?saasR6RecheckVerdict.needsReview:nativeVerdict,
        authority:saas?saasR6RecheckVerdict.authority:mlInvalidImageRecheckVerdict.authority,
        coverage:[],final_eligible:false,release_authorized:false});
      verdict.sha256=sha(verdict.content);
      source.materials[1]!.sha256=verdict.sha256;
    }
    bundle.catalog_commit=pack.knowledge.revision;
    const product=bundle.product_binding!.product_id;
    const repository={kind:"LOCAL_REGISTERED_GIT",repository_ref:product} as const;
    const project=new ProjectReviewAdmission({tenant_id:"fixture:"+randomUUID(),project_id:"product-recheck",product_id:product,
      repository,comparison:{basis:"REGISTERED_BASELINE",baseline_commit:source.baseline.commit},business_pack:pack});
    const originalFinding={ref:source.finding_ref,basis:{baseline_sha:source.baseline.commit,candidate_sha:source.repair_input.commit,
      requirement_ref:source.requirement_ref,obligation_ref:source.obligation_ref}};
    const path=saas?"src/genai_support/integrations/persistence.py":"src/inference_service/worker/queue.py";
    const content="-test baseline\n+test repair input\n";
    const diff={material_ref:"diff:fixture",kind:"UNTRUSTED_DIFF",title:"C0 protocol fixture",content,sha256:sha(content),
      git_commit:source.repair_input.commit,path:bundle.product_binding!.logical_prefix+path,source_path:path,repository_id:product};
    const {repair_recheck_source:_removed,...retained}=bundle;
    const parent:ReleaseBundle={...retained,candidate_sha:source.repair_input.commit,materials:[diff],
      changes:[{path:diff.path,source_path:path,status:"M",diff_material_ref:diff.material_ref}],
      product_binding:{...bundle.product_binding!,candidate:source.repair_input},review_request:{...bundle.review_request!,revision:2,
        predecessor_run_id:null,candidate:{...bundle.review_request!.candidate,commit:source.repair_input.commit}}};
    if(diagnostic)bundle.review_request={...bundle.review_request!,
      request_id:repairRecheckDiagnosticRequestId(parent.review_request!.request_id,source.permit_id)};
    source.original_bundle_digest=digest(parent);
    const calls:string[]=[];
    const tasks=new Map([[source.review_run_id,bundle]]);
    const runtime=new Runtime({databaseUrl:databaseUrl!,registeredProject:project.profile,plannerPrompt:"fixture",
      model:{name:"unused",endpoint:"http://127.0.0.1:9",digest:sha("unused"),timeoutMs:1000,maxOutputTokens:128},
      repairRecheckIntake:"BOUND_ORIGINALS_V1",...(native?{repairRecheckClosure:"SCOPED_NATIVE_QA_V1" as const}:{}),
      repairRecheckSource:{identity:{fixture:true,...(diagnostic?{protocol:6}:{})},async authorize(){return {fixture:true};},
        async read(request){
          calls.push(request.operation_id);
          if(scenario==="unknown")throw new Error("FIXTURE_SOCKET_CLOSED");
          const material=tasks.get(request.run_id)!.materials.find(m=>m.material_ref===request.material_ref)!;
          const fragment=material.content.split("\n").slice(request.start_line-1,request.end_line).join("\n");
          return {...request,content:fragment,segment_sha256:sha(fragment)};
        }}});
    const ids=[source.original_finding_run_id,source.review_run_id],token=randomUUID()+randomUUID();
    t.after(async()=>{
      try {
        for(const table of ["events","outbox","operations","calls","runs"])
          await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE ${table==="runs"?"id":"run_id"}=ANY($1::uuid[])`,[ids]);
      } finally {await runtime.close();}
    });
    await runtime.store.migrate();
    await runtime.acceptRun(parent,token,{model_calls:2,reads:1,no_progress:1,plan_repairs:0},ids[0],project.freezeTask(parent,repository));
    // 此处只模拟已登记 Finding 的协议前提。PG 准入仍校验原角色、候选、义务和快照。
    const previous=await runtime.reconcileProjection(ids[0]!);
    await runtime.store.pool.query("UPDATE verify_runtime.runs SET state=$2 WHERE id=$1",[ids[0],{...previous,status:"STOPPED",
      stop_reason:"SCOPED_FINDING_REGISTERED",review_cycle:{registered_finding_ref:source.finding_ref}}]);
    await runtime.store.pool.query(`INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status,result)
      VALUES($1,$2,$3,$4,$5,'COMPLETED',$6)`,[source.finding_ref.slice(8),ids[0],randomUUID(),"fixture-finding",
      {action_kind:"REPORT_FINDING"},{status:"SCOPED_FINDING_REGISTERED_FOR_REVIEW",finding:originalFinding}]);
    await runtime.acceptRun(bundle,token,{model_calls:2,reads:scenario==="budget"?3:4,no_progress:2,plan_repairs:0},ids[1],
      project.freezeTask(bundle,repository));
    const complete=scenario==="complete"||native||diagnostic;
    const expected=complete?"INTAKE_ORIGINALS_COMPLETE":scenario==="unknown"?
      "INTAKE_ORIGINAL_NOT_CONFIRMED":"INTAKE_SCOPE_REQUIRES_TARGETED_READ";
    assert.equal((await runtime.intakeRepairRecheckOriginals(ids[1]!)).status,expected);
    assert.equal((await runtime.intakeRepairRecheckOriginals(ids[1]!)).status,scenario==="unknown"?"INTAKE_NOT_ADMITTED":expected);
    const state=await runtime.reconcileProjection(ids[1]!);
    const count=complete?source.materials.length:scenario==="unknown"?1:0;
    assert.equal(calls.length,count);
    assert.equal(new Set(calls).size,count);
    assert.equal(state.model_calls_used,0);
    assert.equal(state.reads_used,count);
    assert.equal(state.stop_reason,scenario==="unknown"?"MCP_READ_UNCERTAIN":null);
    assert.equal((state.repair_recheck_read_status as Json).status,complete?"REPAIR_RECHECK_READ_COMPLETE":"REPAIR_RECHECK_READ_REQUIRED");
    assert.deepEqual((state.read_receipts as Json[]).map(row=>row.read_origin),complete?Array(count).fill("REPAIR_RECHECK_INTAKE"):[]);
    assert.deepEqual(state.current_candidate_coverage,[]);
    assert.equal((state.final_eligibility as Json).eligible,false);
    if(diagnostic){
      assert.equal((state.repair_recheck_read_status as Json).purpose,"EXECUTION_DIAGNOSTIC");
      assert.equal((state.repair_recheck_read_status as Json).business_verdict,"NOT_EVALUATED");
      assert.equal(state.scoped_recheck_closure,undefined);
      assert.deepEqual(allowedReviewActions(bundle,state as unknown as RunState),["STOP"]);
    }
    if(native){
      let target=source,snapshot=state;
      if(followUp) {
        let previousBundle=bundle;
        for(const version of ["d","e"]){
          // 夹具只模拟失败侧的模型停止。相邻准入、原件登记和最终关闭均由真实 Runtime 执行。
          const prior=previousBundle.repair_recheck_source;
          await runtime.store.pool.query("UPDATE verify_runtime.runs SET state=state || $2 WHERE id=$1",[prior.review_run_id,{status:"STOPPED"}]);
          const next=structuredClone(previousBundle),current=next.repair_recheck_source,evidence=sha(version+" native originals");
          Object.assign(current,{schema_version:7,review_run_id:randomUUID(),permit_id:randomUUID(),experiment_run_id:randomUUID(),
            subject_digest:sha(version+" sealed ticket"),evidence_digest:evidence,repair_input:prior.candidate,
            candidate:{commit:version.repeat(40),tree:source.baseline.tree},follow_up:{review_run_id:prior.review_run_id,
              bundle_digest:digest(previousBundle),permit_id:prior.permit_id,subject_digest:prior.subject_digest,
              evidence_digest:prior.evidence_digest,previous_repair_input:prior.repair_input}});
          next.candidate_sha=current.candidate.commit;
          next.product_binding!.candidate=current.candidate;
          next.review_request={...next.review_request!,predecessor_run_id:prior.review_run_id,revision:next.review_request!.revision+1,
            candidate:{...next.review_request!.candidate,commit:current.candidate.commit}};
          for(const material of next.materials) {
            const suffix=material.material_ref.split(":").at(-1);
            material.material_ref=`repair-recheck:${evidence}:${suffix}`;
            material.git_commit=current.candidate.commit;
            material.provenance={candidate_sha:current.candidate.commit,experiment_run_id:current.experiment_run_id,
              permit_id:current.permit_id,evidence_digest:evidence};
            if(suffix==="verdict")material.content=JSON.stringify({verdict:version==="d"?saasR6RecheckVerdict.needsReview:nativeVerdict,
              authority:saasR6RecheckVerdict.authority,coverage:[],final_eligible:false,release_authorized:false});
            material.sha256=sha(material.content);
          }
          current.materials=next.materials.map(({material_ref,sha256})=>({material_ref,sha256}));
          ids.push(current.review_run_id);
          const limits={model_calls:2,reads:4,no_progress:2,plan_repairs:0};
          const altered=structuredClone(next);
          altered.repair_recheck_source.follow_up!.evidence_digest=sha("another previous result");
          await assert.rejects(runtime.acceptRun(altered,token,limits,current.review_run_id,project.freezeTask(altered,repository)),
            /REPAIR_RECHECK_FOLLOWUP_PREDECESSOR_CHANGED/);
          tasks.set(current.review_run_id,next);
          await runtime.acceptRun(next,token,limits,current.review_run_id,project.freezeTask(next,repository));
          assert.equal((await runtime.intakeRepairRecheckOriginals(current.review_run_id)).status,"INTAKE_ORIGINALS_COMPLETE");
          target=current;
          snapshot=await runtime.reconcileProjection(current.review_run_id);
          previousBundle=next;
        }
      }
      const closureRun=target.review_run_id;
      const command={command_id:String(snapshot.next_command_id),based_on_decision_revision:Number(snapshot.decision_basis_revision)};
      const [result,replayed]=await Promise.all([runtime.decide(closureRun,command),runtime.decide(closureRun,command)]);
      assert.deepEqual(result,replayed);
      assert.equal(result.status,"SCOPED_RECHECK_RECORDED");
      assert.equal((result.closure as Json).evidence_digest,target.evidence_digest);
      assert.equal((result.closure as Json).candidate_sha,target.candidate.commit);
      assert.equal((result.closure as Json).business_verdict,nativeVerdict);
      const stopped=await runtime.reconcileProjection(closureRun);
      assert.equal(stopped.status,"STOPPED");
      assert.equal(stopped.model_calls_used,0);
      assert.deepEqual(stopped.model_calls,[]);
      assert.deepEqual(stopped.current_candidate_coverage,[]);
      assert.equal((stopped.final_eligibility as Json).eligible,false);
      const events=await runtime.store.pool.query("SELECT 1 FROM verify_runtime.events WHERE run_id=$1 AND kind='SCOPED_NATIVE_QA_RECHECK_RECORDED'",[closureRun]);
      assert.equal(events.rowCount,1);
      await assert.rejects(runtime.decide(closureRun,{...command,based_on_decision_revision:command.based_on_decision_revision+1}),/COMMAND_ID_CONFLICT/);
    }
  });
