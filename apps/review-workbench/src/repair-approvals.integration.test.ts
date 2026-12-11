import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,readdir,realpath,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {digest,installedBusinessPack,saasR6RecheckVerdict,type RepairRecheckReviewBundle,type RunState} from "@egap/verify-runtime/review-inputs";
import {bindRepairReservation,localRepairReservation,RepairApprovalStore,type LocalRepairPolicy} from "./repair-approvals.js";
import {createReviewServer} from "./server.js";
import {ReviewStore} from "./store.js";
import {ReviewError,type Actor} from "./types.js";
import type {PhaseRepairBrief} from "./repair-brief.js";
import {buildRepairFollowUpDraft,followUpApprovalBrief,type LocalRepairBrief} from "./repair-follow-up.js";
import {reuseFrozenRepairRepository} from "./repair-candidate.js";
import {verifyFollowUpCustody} from "./repair-follow-up-custody.js";
import {verifySaasRepairCustody} from "./repair-saas-custody.js";
import {prepareSaasRepairProductSource} from "./repair-saas-build-source.js";
import {runLocalRepair,type CodingProposalPort} from "./repair-worker.js";
import {prepareLocalRepairRecheck} from "./repair-recheck.js";
import type {GitHubRepairBrief} from "./github-repair-source.js";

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

test("R6 后续修复接续同一主组及对照，缺原件、对照异常或换版本时拒绝",()=>{
  const prior=briefFor("local-r6-test"),file="src/genai_support/integrations/persistence.py";
  const {needsReview,authority}=saasR6RecheckVerdict;
  const baseline=prior.source.baseline,repairInput=prior.source.candidate,candidate={commit:"c".repeat(40),tree:"5".repeat(40)};
  const requireRef="R6",obligationRef="R6:NEW_FACTS_NEW_ASSESSMENT",reviewRun=randomUUID(),permit=randomUUID(),experiment=randomUUID();
  const evidenceDigest=digest("independent qa"),subjectDigest=digest("frozen C1");
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
  const brief:PhaseRepairBrief={...prior,source:{...prior.source,product_id:"evid-support"},
    finding:{...prior.finding,requirement_ref:requireRef,obligation_ref:obligationRef},
    proposed_source_paths:[{...prior.proposed_source_paths[0]!,path:file}],recheck:{...prior.recheck,
      source_result_protocol:"saas-reevaluation-admission-v1",main_case:"post_claim_usage",control_case:"late_usage"}};
  const diff={material_ref:"diff:r6-c1",kind:"UNTRUSTED_DIFF",title:"C1 changes",path:file,source_path:file,
    content:"-old\n+new",sha256:sha("-old\n+new"),git_commit:candidate.commit};
  const provenance={candidate_sha:candidate.commit,experiment_run_id:experiment,permit_id:permit,evidence_digest:evidenceDigest};
  const fixture=(healthyControl:boolean)=>{
    const qa=(main:boolean,control:boolean)=>({observation:{actual:{main,control}},incomplete_cases:[]});
    const originals=Object.entries({scope:provenance,verdict:{authority,verdict:needsReview,coverage:[],final_eligible:false,release_authorized:false},
      "baseline-qa":qa(true,true),"candidate-qa":qa(false,healthyControl)}).map(([kind,value])=>{
      const content=JSON.stringify(value),material_ref=`repair-recheck:${evidenceDigest}:${kind}`;
      return {material_ref,kind:"CURRENT_REPAIR_RECHECK",title:kind,path:kind,content,sha256:sha(content),git_commit:candidate.commit,provenance};
    });
    const task:RepairRecheckReviewBundle={schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",
      input_provenance:"REGISTERED_EXTERNAL_PRODUCT",goal:"复验客服重评",baseline_sha:baseline.commit,candidate_sha:candidate.commit,
      catalog_commit:"e".repeat(40),catalog_basis_commit:"e".repeat(40),catalog:{status:"DRAFT",dispatch_authorized:false},
      requirement_refs:[requireRef],changes:[{path:file,source_path:file,status:"M",diff_material_ref:diff.material_ref}],
      materials:[...originals,diff],gaps:[],current_candidate_coverage:[],evaluation_status:"NOT_RUN",
      repair_recheck_source:{schema_version:5,kind:"LOCAL_CURRENT_REPAIR_RECHECK",review_run_id:reviewRun,
        original_finding_run_id:brief.review_run_id,original_bundle_digest:brief.review_bundle_digest,finding_ref:brief.finding.ref,
        experiment_run_id:experiment,permit_id:permit,subject_digest:subjectDigest,evidence_digest:evidenceDigest,
        baseline,repair_input:repairInput,candidate,requirement_ref:requireRef,obligation_ref:obligationRef,
        materials:originals.map(({material_ref,sha256})=>({material_ref,sha256})),business_execution_authorized:false,release_authorized:false}};
    const state:RunState={run_id:reviewRun,status:"STOPPED",candidate_epoch:1,decision_basis_revision:1,event_seq:0,config_digest:digest("config"),
      limits:{model_calls:2,reads:4,no_progress:2},model_calls_used:1,reads_used:4,no_progress:0,hypotheses:[],
      latest_feedback:null,stop_reason:"SCOPED_OBJECTIVE_COMPLETE",read_receipts:originals.map(material=>({status:"COMPLETED",
        transport:"MCP_REPAIR_RECHECK",candidate_epoch:1,receipt_ref:"read:"+randomUUID(),material_ref:material.material_ref,
        source_sha256:material.sha256,provenance,start_line:1,end_line:1,fragment_sha256:material.sha256,content:material.content}))};
    return {task,state};
  };
  const proof={status:"LOCAL_FOLLOWUP_SOURCE_REVALIDATED",schema_version:1,experiment_run_id:experiment,permit_id:permit,
    subject_digest:subjectDigest,evidence_digest:evidenceDigest,candidate,source_path:file,source_sha256:digest("C1 bytes"),
    repair_authorized:false,release_authorized:false};
  const snapshot={operations:[],calls:[]};
  const {task,state}=fixture(true),draft=buildRepairFollowUpDraft(task,brief,state,snapshot,proof);
  const approval=followUpApprovalBrief(brief,draft);
  assert.deepEqual(approval.source.candidate,candidate);
  assert.deepEqual(approval.follow_up?.previous_repair_input,repairInput);
  assert.deepEqual(approval.follow_up?.recurrence.observations.candidate,{
    main:{case_name:"post_claim_usage",new_job_created:false},control:{case_name:"late_usage",new_job_created:true}});
  assert.equal(approval.authorization_status,"PENDING_REVIEW");
  assert.equal(approval.repair_authorized,false);
  assert.throws(()=>buildRepairFollowUpDraft(task,brief,state,snapshot,{...proof,candidate:repairInput}),/FOLLOWUP_SOURCE_MISMATCH/);
  assert.throws(()=>buildRepairFollowUpDraft(task,brief,{...state,read_receipts:state.read_receipts.slice(0,3)},snapshot,proof),
    /FOLLOWUP_INDEPENDENT_REGRESSION_REQUIRED/);
  const failedControl=fixture(false);
  assert.throws(()=>buildRepairFollowUpDraft(failedControl.task,brief,failedControl.state,snapshot,proof),/FOLLOWUP_QA_REQUIRED/);
});

async function setup(t:TestContext,ttl=3600,source?:Pick<PhaseRepairBrief,"source"|"proposed_source_paths">&Partial<Pick<PhaseRepairBrief,"recheck"|"finding">>,
  maxRunSeconds=90,provider?:LocalRepairPolicy["provider"],followUp?:LocalRepairBrief["follow_up"]) {
  const webStore=new ReviewStore(databaseUrl!),store=new RepairApprovalStore(webStore.pool);
  const owner:Actor={id:"repair-source:"+randomUUID(),display_name:"协议测试负责人",role:"SOURCE",tenant_id:"repair-test:"+randomUUID()};
  const policy:LocalRepairPolicy={approver_actor_id:owner.id,allowed_paths:source?.proposed_source_paths.map(file=>file.path)??[sourcePath],
    approval_ttl_seconds:ttl,max_run_seconds:maxRunSeconds,
    ...(provider?{provider}:{})};
  const initial=briefFor(owner.tenant_id);
  const {brief_ref:_ref,brief_digest:_digest,...body}=initial;
  const project=source?.source.product_id==="evid-support"?{...body.project,business_pack:installedBusinessPack("saas-support")}:
    body.project;
  const exact={...body,project,...source,...(followUp?{follow_up:followUp}:{})},fingerprint=digest(exact);
  const brief={...exact,brief_ref:"repair-brief:"+fingerprint,brief_digest:fingerprint};
  let original=brief,available=true;
  const read=async()=>{if(!available)throw new Error("ORIGINAL_SOURCE_UNAVAILABLE");return original;};
  await store.migrate();
  const id=await store.install(read,policy);
  t.after(async()=>{
    await webStore.pool.query(`DELETE FROM egap_repair_reviews.outcomes WHERE attempt_id IN
        (SELECT id FROM egap_repair_reviews.attempts WHERE approval_id=$1)`,[id]);
    for(const table of ["events","commands","attempts","approvals"])
      await webStore.pool.query(`DELETE FROM egap_repair_reviews.${table} WHERE ${table==="approvals"?"id":"approval_id"}=$1`,[id]);
    await webStore.close();
  });
  const approval=(decision:"APPROVED"|"REJECTED"="APPROVED")=>({command_id:randomUUID(),reviewed_object_digest:id,expected_version:1,
    decision,reason:"核对当前候选和准确修复范围。"});
  return {webStore,store,owner,policy,brief,id,read,approval,evidenceUnavailable:()=>{available=false;},
    replaceOrigin:()=>{original=briefFor(owner.tenant_id);}};
}

pgTest("GitHub 修复以原 PR 验证批准和新派发，历史批准始终可对账和撤销",async t=>{
  const web=new ReviewStore(databaseUrl!),store=new RepairApprovalStore(web.pool);
  const owner:Actor={role:"SOURCE",id:`owner:${randomUUID()}`,tenant_id:`tenant:${randomUUID()}`,display_name:"测试负责人"};
  const {brief_digest:_original,brief_ref:_ref,...seed}=briefFor(owner.tenant_id);
  const file="src/genai_support/integrations/persistence.py",pack=installedBusinessPack("saas-support");
  const {baseline,candidate}=seed.source;
  const body={...seed,authority:"GITHUB_SCOPED_VERIFICATION",
    github_origin:{task:{schema_version:2,mode:"ADVISORY_PLANNING",tenant_id:owner.tenant_id,project_id:seed.project.project_id,
      source:{kind:"GITHUB_PULL_REQUEST",installation_id:"501",repository_id:"502",pull_request:17,target_ref:"refs/heads/main",target_commit:baseline.commit},
      request:{id:"r6-test",revision:1,sha256:digest("request")},comparison:{basis:"PULL_REQUEST_MERGE_BASE",baseline,candidate},
      business_pack:pack,bundle_sha256:seed.review_bundle_digest},
      permit_id:randomUUID(),snapshot_sha256:digest("snapshot"),native_evidence_digest:digest("native originals")},
    project:{...seed.project,business_pack:pack},
    source:{...seed.source,product_id:"evid-support",repository:"https://github.com/example/support.git"},
    finding:{...seed.finding,requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT",
      observed:{baseline:{main:true,control:true},candidate:{main:false,control:true}}},
    proposed_source_paths:[{...seed.proposed_source_paths[0],path:file}],
    recheck:{...seed.recheck,source_result_protocol:"saas-reevaluation-admission-v1",admission_witness_digest:digest("witness"),
      observation_field:"new_job_created",main_case:"post_claim_usage",control_case:"late_usage",
      behavior_context:{kind:"READ_ONLY_SCOPED_REEVALUATION_BEHAVIOR",
        rule:{material_ref:"rule:R6",sha256:digest("rule"),excerpt:"核对封存新事实后的显式重评"},baseline:[],candidate:[]}},
  } as const;
  const fingerprint=digest(body),brief:GitHubRepairBrief={...body,
    recheck:{...body.recheck,behavior_context:{...body.recheck.behavior_context,baseline:[],candidate:[]}},
    brief_ref:`repair-brief:${fingerprint}`,brief_digest:fingerprint};
  let current=true,reads=0,id:string|undefined;
  const source={tenant_id:owner.tenant_id,project_id:brief.project.project_id,expected_brief_digest:fingerprint,async readCurrent(){
    reads++;
    if(!current)throw new Error("APP_PR_CHANGED");
    return brief;
  }};
  const provider={adapter:"codex-local-stdio.v10",execution_mode:"live",identity_digest:"a".repeat(64)} as const;
  const policy={approver_actor_id:owner.id,allowed_paths:[file],approval_ttl_seconds:600,max_run_seconds:30,provider};
  await store.migrate();
  t.after(async()=>{
    try {
      if(id) {
        await web.pool.query("DELETE FROM egap_repair_reviews.outcomes WHERE attempt_id IN (SELECT id FROM egap_repair_reviews.attempts WHERE approval_id=$1)",[id]);
        for(const table of ["events","commands","attempts","approvals"])
          await web.pool.query(`DELETE FROM egap_repair_reviews.${table} WHERE ${table==="approvals"?"id":"approval_id"}=$1`,[id]);
      }
    } finally {await web.close();}
  });
  const approval=await store.installGitHub(source,policy);
  id=approval;
  const decision={command_id:randomUUID(),reviewed_object_digest:id,expected_version:1,decision:"APPROVED",reason:"核对此 PR 的 R6 原件。"};
  assert.equal(reads,1);
  await assert.rejects(store.decide(id,{...owner,role:"QA"},decision),code("REPAIR_REVIEW_NOT_FOUND"));
  await assert.rejects(store.decide(id,{...owner,tenant_id:"other"},decision),code("REPAIR_REVIEW_NOT_FOUND"));
  assert.equal(reads,1);
  current=false;
  await assert.rejects(store.decide(id,owner,decision),code("REPAIR_SOURCE_UNVERIFIED"));
  assert.equal((await store.view(id,owner)).decision_record,null);
  current=true;
  const decided=await store.decide(id,owner,decision),reservation=localRepairReservation(store.executionObject(id));
  current=false;
  assert.deepEqual(await store.decide(id,owner,decision),decided);
  await assert.rejects(store.reserve(reservation),code("REPAIR_SOURCE_UNVERIFIED"));
  assert.equal((await store.view(id,owner)).attempt,null);
  current=true;
  await store.reserve(reservation);
  current=false;
  const reopened=new RepairApprovalStore(web.pool),beforeRestart=reads;
  assert.equal(await reopened.installGitHub(source,policy,id),id);
  assert.equal(reads,beforeRestart); // 启动恢复历史人审不需要活跃 PR。
  await assert.rejects(reopened.beginDispatch(reservation,provider),code("REPAIR_SOURCE_UNVERIFIED"));
  current=true;
  const dispatched=await Promise.all([reopened.beginDispatch(reservation,provider),store.beginDispatch(reservation,provider)]);
  assert.equal(dispatched.filter(value=>value.dispatch_authorized).length,1);
  assert.equal(dispatched[0]!.dispatch_id,dispatched[1]!.dispatch_id);
  current=false;
  const beforeReplay=reads;
  assert.equal((await reopened.beginDispatch(reservation,provider)).dispatch_authorized,false);
  await reopened.revoke(id,owner,{command_id:randomUUID(),reviewed_object_digest:id,reason:"当前 PR 已变化。"});
  assert.equal(reads,beforeReplay);
  assert.equal((await reopened.view(id,owner)).attempt?.state,"DISPATCH_ADMITTED");

  // 新候选可回读独立 QA，原 PR 进度变化和撤回不抹掉历史派发。另一张原许可的结果不能借用当前审批。
  const dispatch=dispatched[0]!.dispatch_id!,c1={commit:"c".repeat(40),tree:"e".repeat(40)};
  await reopened.settleDispatch(reservation,dispatch,{provider,usage:{input_tokens:4,output_tokens:2},
    result:{status:"CANDIDATE_PROPOSED",candidate_commit:c1.commit,candidate_tree:c1.tree,candidate_digest:digest("C1")},
    business_verified:false,release_authorized:false});
  const status=saasR6RecheckVerdict.preserved,permit=randomUUID(),evidence=digest("C1 QA");
  const rows=(["baseline","candidate"] as const).map(side=>({side,candidate_sha:side==="baseline"?baseline.commit:c1.commit,
    main_new_job:true,control_new_job:true,qa_status:"PASS_SCOPED_DETERMINISTIC_CHECKS",qa_ref:"qa:"+"e".repeat(32),
    qa_output_sha256:digest(side),material_ref:`repair-recheck:${evidence}:${side}-qa`,material_sha256:digest([side])}));
  const scope={source_finding_ref:brief.finding.ref,requirement_ref:"R6",obligation_ref:brief.finding.obligation_ref,
    status,verdict:status,read_status:"NATIVE_RECHECK_ORIGINALS_VERIFIED",baseline,previous_repair_input:candidate,
    current_candidate:c1,review_run_id:randomUUID(),permit_id:permit,evidence_digest:evidence,github_origin_digest:digest(brief.github_origin),
    materials:rows.map(row=>({material_ref:row.material_ref,sha256:row.material_sha256})),
    closure:{business_verdict:status,candidate_sha:c1.commit,permit_id:permit,evidence_digest:evidence,release_authorized:false},
    full_coverage:false,final_eligible:false,release_authorized:false};
  let nativeScope=scope;
  const host="127.0.0.1:4199",origin="http://"+host,sessionCode=randomUUID()+randomUUID();
  const app=createReviewServer(web,{origin,repairs:reopened,identities:[{actor:owner,code_hash:createHash("sha256").update(sessionCode).digest("hex")}],
    repairResults:new Map([[id,async()=>({status:"GITHUB_NATIVE_REPAIR_RECHECK_AUDITED",scope:nativeScope,
      execution_permission_now:"REVOKED",pending_reconciliation:false,repair_dispatch:{reviewed_object_digest:id,
        dispatch_id:dispatch,attempt_id:reservation.attempt_id},business_executed:false,final_eligible:false,release_authorized:false,
      qa_observations:{main_case:brief.recheck.main_case,control_case:brief.recheck.control_case,rows}})]])});
  t.after(()=>app.close());
  const session=await app.inject({method:"POST",url:"/api/v1/session",headers:{host,origin},payload:{code:sessionCode}});
  assert.equal(session.statusCode,200);
  const read=()=>app.inject({url:`/api/v1/repair-approvals/${id}/recheck`,headers:{host,cookie:String(session.headers["set-cookie"]).split(";")[0]!}});
  assert.deepEqual((await read()).json().qa_observations?.rows,rows);
  nativeScope={...scope,github_origin_digest:digest({...brief.github_origin,permit_id:randomUUID()})};
  assert.equal((await read()).json().error_code,"REPAIR_RECHECK_GITHUB_ORIGIN_MISMATCH");
});

pgTest("工作台只对原审批负责人展示同一派发的 R6 复验，缺项保持待核对",async t=>{
  const seed=briefFor("fixture"),provider={adapter:"codex-local-stdio.v10",execution_mode:"live",identity_digest:"a".repeat(64)} as const;
  const f=await setup(t,3600,{source:{...seed.source,product_id:"evid-support"},proposed_source_paths:seed.proposed_source_paths,
    finding:{...seed.finding,requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT"},
    recheck:{...seed.recheck,source_result_protocol:"saas-reevaluation-admission-v1",observation_field:"new_job_created",
      main_case:"post_claim_usage",control_case:"late_usage"}},90,provider);
  const other={...f.owner,id:"foreign-source",tenant_id:"foreign-tenant"};
  const actors=[f.owner,other],codes=actors.map(()=>randomUUID()+randomUUID());
  const host="127.0.0.1:4199",origin="http://"+host;
  const candidate={commit:"c".repeat(40),tree:"c".repeat(40)},reviewRun=randomUUID(),permitId=randomUUID();
  const verdict=saasR6RecheckVerdict.preserved,evidenceDigest="d".repeat(64);
  const rows=(["baseline","candidate"] as const).map((side,i)=>({side,candidate_sha:i===0?f.brief.source.baseline.commit:candidate.commit,
    main_new_job:true,control_new_job:true,qa_status:"PASS_SCOPED_DETERMINISTIC_CHECKS",qa_ref:"qa:"+String(i).repeat(32),
    qa_output_sha256:"e".repeat(64),material_ref:`repair-recheck:${evidenceDigest}:${side}-qa`,material_sha256:"a".repeat(64)}));
  const qa={main_case:f.brief.recheck.main_case,control_case:f.brief.recheck.control_case,rows};
  const scope={schema_version:1,status:String(verdict),verdict,source_finding_ref:f.brief.finding.ref,requirement_ref:"R6",
    obligation_ref:f.brief.finding.obligation_ref,baseline:f.brief.source.baseline,previous_repair_input:f.brief.source.candidate,
    current_candidate:candidate,review_run_id:reviewRun,permit_id:permitId,evidence_digest:evidenceDigest,
    read_status:"REPAIR_RECHECK_READ_COMPLETE",remaining_materials:0,full_coverage:false,final_eligible:false,release_authorized:false,
    materials:rows.map(row=>({material_ref:row.material_ref,sha256:row.material_sha256})),
    closure:{business_verdict:verdict,candidate_sha:candidate.commit,permit_id:permitId,evidence_digest:evidenceDigest,release_authorized:false}};
  const audit={status:"HISTORICAL_REPAIR_RECHECK_AUDITED",run_status:"STOPPED",pending_reconciliation:false,scope,
    repair_dispatch:{reviewed_object_digest:f.id,attempt_id:"",dispatch_id:""},model_decisions:["private coding dialogue"],
    business_executed:false,final_eligible:false,release_authorized:false};
  let reads=0,unavailable=false,resultView:Record<string,unknown>=audit;
  const replayAttachment={approval_id:f.id,candidate_sha:candidate.commit,candidate_tree:candidate.tree,
    trial_id:"r6-replay-"+"5".repeat(24),evidence_sha256:"3".repeat(64)};
  const replayResult={...replayAttachment,status:"SCOPED_PRESERVED",requirement_ref:"R6",
    profile:"R6_ORIGINAL_REQUEST_AFTER_REEVALUATION_V1",observations:[],
    current_candidate_coverage_updated:false,final_eligible:false,release_authorized:false} as const;
  let replayReads=0;
  const app=createReviewServer(f.webStore,{origin,repairs:f.store,
    repairResults:new Map([[f.id,async()=>{reads++;if(unavailable)throw new Error("private-role-config");return resultView;}]]),
    r6PostReplayReaders:new Map([[f.id,{attachment:replayAttachment,async read(){
      replayReads++;
      if(unavailable)throw new Error("private-replay-source");
      return {...replayResult,observations:[]};
    }}]]),
    identities:actors.map((actor,i)=>({actor,code_hash:createHash("sha256").update(codes[i]!).digest("hex")}))});
  t.after(()=>app.close());
  const login=async(i:number)=>{
    const response=await app.inject({method:"POST",url:"/api/v1/session",headers:{host,origin,"content-type":"application/json"},payload:{code:codes[i]}});
    assert.equal(response.statusCode,200);
    return {host,cookie:String(response.headers["set-cookie"]).split(";")[0]!};
  };
  const [owner,foreign]=await Promise.all([login(0),login(1)]),base="/api/v1/repair-approvals/"+f.id;
  const read=(headers=owner)=>app.inject({method:"GET",url:base+"/recheck",headers});
  const replay=(headers=owner)=>app.inject({method:"GET",url:base+"/post-reevaluation-replay",headers});
  assert.equal((await read(foreign)).statusCode,404);
  assert.equal((await read()).statusCode,404);
  assert.equal((await replay(foreign)).statusCode,404);
  assert.equal((await replay()).statusCode,409);
  assert.equal(replayReads,0);
  assert.equal(reads,0);
  await f.store.decide(f.id,f.owner,f.approval());
  const reservation=localRepairReservation(f.store.executionObject(f.id));
  await f.store.reserve(reservation);
  const dispatch=await f.store.beginDispatch(reservation,provider);
  assert.ok(dispatch.dispatch_id);
  await f.store.settleDispatch(reservation,dispatch.dispatch_id,{provider,result:{status:"CANDIDATE_PROPOSED",
    candidate_commit:candidate.commit,candidate_tree:candidate.tree,candidate_digest:"e".repeat(64)},
    usage:{input_tokens:10,output_tokens:5},business_verified:false,release_authorized:false});
  const archived = new RepairApprovalStore(f.webStore.pool);
  await assert.rejects(archived.view(f.id,f.owner),/REPAIR_REVIEW_NOT_FOUND/);
  assert.deepEqual(await archived.viewArchivedByOwner(f.id,f.owner),await f.store.view(f.id,f.owner));
  await assert.rejects(archived.viewArchivedByOwner(f.id,other),/REPAIR_REVIEW_NOT_FOUND/);
  audit.repair_dispatch.attempt_id=reservation.attempt_id;
  audit.repair_dispatch.dispatch_id=dispatch.dispatch_id;
  const view=await app.inject({method:"GET",url:base,headers:owner});
  assert.equal(view.json().recheck_view_available,true);
  assert.equal(view.json().r6_post_replay_available,true);
  assert.equal(reads,0); // 审批详情不触发独立来源读取。
  assert.equal(replayReads,0);
  assert.deepEqual((await replay()).json(),replayResult);
  replayAttachment.candidate_tree="b".repeat(40);
  assert.equal((await replay()).statusCode,409);
  assert.equal(replayReads,1);
  replayAttachment.candidate_tree=candidate.tree;
  unavailable=true;
  assert.deepEqual((await replay()).json(),{error_code:"R6_POST_REPLAY_ORIGINALS_UNAVAILABLE"});
  unavailable=false;
  const confirmed=await read();
  assert.equal(confirmed.statusCode,200);
  assert.deepEqual(confirmed.json(),{status:verdict,candidate_sha:candidate.commit,requirement_ref:"R6",
    obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT",review_run_id:reviewRun,evidence_digest:evidenceDigest,
    final_eligible:false,release_authorized:false});
  resultView={...audit,qa_observations:{...qa,rows:rows.map(row=>({...row,private_trace:"hidden"}))}};
  assert.deepEqual((await read()).json().qa_observations,qa);
  const forged={...qa,rows:[rows[0],{...rows[1],material_sha256:"0".repeat(64)}]};
  resultView={...audit,qa_observations:forged};
  const invalid=await read();
  assert.equal(invalid.statusCode,409);
  assert.equal(invalid.json().error_code,"REPAIR_RECHECK_QA_EVIDENCE_MISMATCH");
  resultView={...audit,qa_observations:qa};
  audit.repair_dispatch.dispatch_id=randomUUID();
  assert.equal((await read()).json().error_code,"REPAIR_RECHECK_CURRENT_CANDIDATE_MISMATCH");
  audit.repair_dispatch.dispatch_id=dispatch.dispatch_id;
  scope.remaining_materials=1;
  const pending=(await read()).json();
  assert.equal(pending.status,"REPAIR_RECHECK_PENDING");
  assert.equal(pending.qa_observations,undefined);
  const action=randomUUID();
  resultView={...audit,native_unsettled_action_ids:[action],scope:{...scope,purpose:"EXECUTION_DIAGNOSTIC",
    status:"OPERATION_RECONCILIATION_REQUIRED",verdict:"NOT_EVALUATED",closure:undefined}};
  const beforeForeign=reads;
  assert.equal((await read(foreign)).statusCode,404);
  assert.equal(reads,beforeForeign);
  const diagnosis=(await read()).json();
  assert.equal(diagnosis.status,"REPAIR_RECHECK_RECONCILIATION_REQUIRED");
  assert.deepEqual(diagnosis.unsettled_action_ids,[action]);
  assert.equal(diagnosis.unsettled_action_count,1);
  assert.equal(diagnosis.final_eligible,false);
  assert.equal(diagnosis.release_authorized,false);
  resultView={...audit,native_unsettled_action_ids:[action],scope:{...scope,purpose:"EXECUTION_DIAGNOSTIC"}};
  assert.equal((await read()).statusCode,409);
  unavailable=true;
  const blocked=await read();
  assert.equal(blocked.statusCode,503);
  assert.deepEqual(blocked.json(),{error_code:"REPAIR_RECHECK_ORIGINALS_UNAVAILABLE"});
});

pgTest("原范围请求结算后只有一份待审续单。旧授权不能派发新版通道",async t=>{
  const original={adapter:"codex-local-stdio.v5",execution_mode:"live",identity_digest:"5".repeat(64)} as const;
  const provider={adapter:"codex-local-stdio.v6",execution_mode:"live",identity_digest:"6".repeat(64)} as const;
  const f=await setup(t,3600,undefined,90,original);
  await f.store.decide(f.id,f.owner,f.approval());
  const plan=localRepairReservation(f.store.executionObject(f.id));
  await f.store.reserve(plan);
  const dispatch=await f.store.beginDispatch(plan,original);
  assert.ok(dispatch.dispatch_id&&dispatch.dispatch_authorized);
  const observed={status:"failed" as const,error_present:true,prediction_count:null,entry_pending:false,entry_present:false};
  const side={qa_material_ref:"test:qa",qa_sha256:"a".repeat(64),invalid_input:observed,valid_control:observed};
  const {brief_digest:_digest,brief_ref:_ref,...base}=f.brief;
  const body={...base,recheck:{...base.recheck,behavior_context:{kind:"READ_ONLY_SCOPED_REPAIR_BEHAVIOR" as const,
    rule:{material_ref:"rule:ML.INVALID_IMAGE",sha256:"b".repeat(64),excerpt:"定版规则正文"},baseline:side,candidate:side}}};
  const fingerprint=digest(body);
  const read=async()=>({...body,brief_ref:"repair-brief:"+fingerprint,brief_digest:fingerprint});
  const options={...f.policy,provider};
  const install=()=>f.store.install(read,options,undefined,f.id);
  await assert.rejects(install,code("REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED"));
  await f.store.settleDispatch(plan,dispatch.dispatch_id,{provider:original,result:{status:"SCOPE_CHANGE_REQUEST"},
    usage:{input_tokens:15,output_tokens:3},business_verified:false,release_authorized:false});
  await assert.rejects(f.store.install(read,{...options,max_run_seconds:91},undefined,f.id),code("REPAIR_CONTINUATION_OUTSIDE_SCOPE"));
  const [id,replayed]=await Promise.all([install(),install()]);
  try {
    assert.equal(id,replayed);
    assert.notEqual(id,f.id);
    const pending=await f.store.view(id,f.owner);
    assert.equal(pending.decision_record,null);
    assert.equal(pending.reviewed_object.continuation_of,f.id);
    const resume=localRepairReservation(pending.reviewed_object);
    await assert.rejects(f.store.reserve(resume),code("REPAIR_APPROVAL_INACTIVE"));
    await assert.rejects(f.store.install(read,{...options,provider:{...provider,identity_digest:"7".repeat(64)}},undefined,f.id),
      code("REPAIR_REVIEW_ALREADY_BOUND"));
    await f.store.decide(id,f.owner,{...f.approval(),reviewed_object_digest:id});
    assert.equal((await f.store.reserve(resume)).state,"RESERVED");
    await assert.rejects(f.store.beginDispatch(resume,original),code("REPAIR_PROVIDER_OUTSIDE_APPROVAL"));
    assert.equal((await f.store.outcome(plan))?.result.status,"SCOPE_CHANGE_REQUEST");
  } finally {
    for(const table of ["events","commands","attempts","approvals"])
      await f.webStore.pool.query("DELETE FROM egap_repair_reviews."+table+" WHERE "+(table==="approvals"?"id":"approval_id")+"=$1",[id]);
  }
});

pgTest("已结算的错误定位只换坐标协议并要求同一负责人作出新的决定",async t=>{
  const original={adapter:"codex-local-stdio.v7",execution_mode:"live",identity_digest:"7".repeat(64)} as const;
  const provider={adapter:"codex-local-stdio.v8",execution_mode:"live",identity_digest:"8".repeat(64)} as const;
  const seed=briefFor("fixture"),observation={status:"failed" as const,error_present:true,prediction_count:null,entry_pending:false,entry_present:false};
  const side={qa_material_ref:"test:qa",qa_sha256:"a".repeat(64),invalid_input:observation,valid_control:observation};
  const behavior={kind:"READ_ONLY_SCOPED_REPAIR_BEHAVIOR" as const,rule:{material_ref:"rule:ML.INVALID_IMAGE",
    sha256:"b".repeat(64),excerpt:"定版验收文字"},baseline:side,candidate:side};
  const f=await setup(t,3600,{source:seed.source,proposed_source_paths:seed.proposed_source_paths,
    recheck:{...seed.recheck,behavior_context:behavior}},90,original);
  await f.store.decide(f.id,f.owner,f.approval());
  const reservation=localRepairReservation(f.store.executionObject(f.id));
  await f.store.reserve(reservation);
  const sent=await f.store.beginDispatch(reservation,original);
  await f.store.settleDispatch(reservation,sent.dispatch_id!,{provider:original,
    result:{status:"PROPOSAL_REJECTED",code:"REPAIR_CODEX_EDIT_NOT_UNIQUE"},
    usage:{input_tokens:25,output_tokens:4},business_verified:false,release_authorized:false});
  const {brief_ref:_ref,brief_digest:_digest,...body}=f.brief;
  const different={...body,recheck:{...body.recheck,behavior_context:{...behavior,rule:{...behavior.rule,excerpt:"替换的规则"}}}};
  const key=digest(different);
  await assert.rejects(f.store.install(async()=>({...different,brief_ref:"repair-brief:"+key,brief_digest:key}),
    {...f.policy,provider},undefined,f.id),code("REPAIR_CONTINUATION_SCOPE_REQUEST_REQUIRED"));
  const next=await f.store.install(f.read,{...f.policy,provider},undefined,f.id);
  try {
    assert.equal((await f.store.view(next,f.owner)).decision_record,null);
    await assert.rejects(f.store.reserve(localRepairReservation(f.store.executionObject(next))),code("REPAIR_APPROVAL_INACTIVE"));
    assert.equal((await f.store.outcome(reservation))?.result.status,"PROPOSAL_REJECTED");
  } finally {
    for(const table of ["events","commands","attempts","approvals"])
      await f.webStore.pool.query("DELETE FROM egap_repair_reviews."+table+" WHERE "+(table==="approvals"?"id":"approval_id")+"=$1",[next]);
  }
});

pgTest("客服基线还原续单必须绑定同一源码负责人、已结算的拒绝和独立证据",async t=>{
  const original={adapter:"codex-local-stdio.v11",execution_mode:"live",identity_digest:"a".repeat(64)} as const;
  const provider={adapter:"codex-local-stdio.v12",execution_mode:"live",identity_digest:"b".repeat(64)} as const;
  const seed=briefFor("fixture"),ref="R6:NEW_FACTS_NEW_ASSESSMENT",verdict=saasR6RecheckVerdict.needsReview;
  const follow:LocalRepairBrief["follow_up"]={brief_ref:"repair-followup:"+"c".repeat(64),brief_digest:"c".repeat(64),
    previous_repair_input:seed.source.candidate,model_review_status:"STOPPED",model_unknown_calls:0,model_reconciliation_required:false,
    recurrence:{requirement_ref:"R6",obligation_ref:ref,verdict,experiment_run_id:randomUUID(),permit_id:randomUUID(),
      evidence_digest:"d".repeat(64),subject_digest:"e".repeat(64),observations:{},evidence:[],root_cause:"NOT_ESTABLISHED"}};
  const f=await setup(t,3600,{source:{...seed.source,product_id:"evid-support"},proposed_source_paths:seed.proposed_source_paths,
    finding:{...seed.finding,requirement_ref:"R6",obligation_ref:ref},
    recheck:{...seed.recheck,source_result_protocol:"saas-reevaluation-admission-v1"}},90,original,follow);
  const options={...f.policy,provider};
  const install=()=>f.store.install(f.read,options,undefined,f.id);
  await assert.rejects(f.store.install(f.read,options),code("REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED"));
  await f.store.decide(f.id,f.owner,f.approval());
  const request=localRepairReservation(f.store.executionObject(f.id));
  await f.store.reserve(request);
  const dispatch=await f.store.beginDispatch(request,original);
  await assert.rejects(install,code("REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED"));
  await f.store.settleDispatch(request,dispatch.dispatch_id!,{provider:original,result:{status:"PROPOSAL_REJECTED",code:"REPAIR_CODEX_EDIT_INVALID"},
    usage:{input_tokens:20,output_tokens:6},business_verified:false,release_authorized:false});
  await assert.rejects(f.store.install(f.read,{...options,approver_actor_id:"source:other"},undefined,f.id),code("REPAIR_CONTINUATION_OUTSIDE_SCOPE"));
  const next=await install();
  try {
    assert.equal((await f.store.view(next,f.owner)).decision_record,null);
    await assert.rejects(f.store.reserve(localRepairReservation(f.store.executionObject(next))),code("REPAIR_APPROVAL_INACTIVE"));
    assert.equal(await install(),next);
    assert.equal((await f.store.outcome(request))?.result.status,"PROPOSAL_REJECTED");
  } finally {
    for(const table of ["events","commands","attempts","approvals"])
      await f.webStore.pool.query("DELETE FROM egap_repair_reviews."+table+" WHERE "+(table==="approvals"?"id":"approval_id")+"=$1",[next]);
  }
});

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

pgTest("真实编码通道只接受已审通道，旧校准授权不能变成模型源码发送权",async t=>{
  const provider={adapter:"codex-local-stdio.v1",execution_mode:"live",identity_digest:"8".repeat(64)} as const;
  const legacy=await setup(t),scoped=await setup(t,3600,undefined,90,provider);
  await legacy.store.decide(legacy.id,legacy.owner,legacy.approval());
  let calls=0;
  const unexpected:CodingProposalPort={identity:provider,async propose(){calls++;throw new Error("not admitted");}};
  // 通道校验在准备 Git 源码和保留额度前，路径甚至无需存在。
  await assert.rejects(runLocalRepair(legacy.store,legacy.id,"/unavailable","/unavailable",unexpected),code("REPAIR_PROVIDER_OUTSIDE_APPROVAL"));
  assert.equal((await legacy.store.view(legacy.id,legacy.owner)).attempt,null);
  assert.equal(calls,0);
  await scoped.store.decide(scoped.id,scoped.owner,scoped.approval());
  const view=await scoped.store.view(scoped.id,scoped.owner);
  assert.deepEqual(view.reviewed_object.approved_provider,provider);
  const request=bindRepairReservation(view.reviewed_object,randomUUID());
  await scoped.store.reserve(request);
  const wrong={...provider,identity_digest:"9".repeat(64)};
  await assert.rejects(scoped.store.beginDispatch(request,wrong),code("REPAIR_PROVIDER_OUTSIDE_APPROVAL"));
  await assert.rejects(scoped.store.beginDispatch(request),code("REPAIR_PROVIDER_OUTSIDE_APPROVAL"));
  const granted=await scoped.store.beginDispatch(request,provider);
  assert.equal(granted.dispatch_authorized,true);
  const receipt={provider:wrong,result:{status:"NO_CHANGE_PROPOSED"},usage:{input_tokens:null,output_tokens:null},
    business_verified:false,release_authorized:false} as const;
  await assert.rejects(scoped.store.settleDispatch(request,granted.dispatch_id!,receipt),code("REPAIR_PROVIDER_OUTSIDE_APPROVAL"));
  await scoped.store.settleDispatch(request,granted.dispatch_id!,{...receipt,provider});
  assert.deepEqual((await scoped.store.outcome(request))?.provider,provider);
});

pgTest("后续实验从原批准和已封存回执确认 C2，未结算或换树的票据不能准入",async t=>{
  const provider={adapter:"codex-local-stdio.v4",execution_mode:"live",identity_digest:"8".repeat(64)} as const;
  const evidence_digest="6".repeat(64),brief_digest="9".repeat(64);
  const followUp:LocalRepairBrief["follow_up"]={brief_ref:"repair-followup:"+brief_digest,brief_digest,
    previous_repair_input:{commit:"c".repeat(40),tree:"c".repeat(40)},model_review_status:"STOPPED",
    model_unknown_calls:0,model_reconciliation_required:false,
    recurrence:{requirement_ref:"ML.JOB_RECOVERY",obligation_ref:"test:deadline",verdict:"SCOPED_RECOVERY_REGRESSION",
      experiment_run_id:randomUUID(),permit_id:randomUUID(),evidence_digest,subject_digest:"7".repeat(64),
      observations:{},evidence:[],root_cause:"NOT_ESTABLISHED"}};
  const f=await setup(t,3600,undefined,90,provider,followUp);
  const reviewed=f.store.executionObject(f.id),attempt=localRepairReservation(reviewed);
  await f.store.decide(f.id,f.owner,f.approval());
  await f.store.reserve(attempt);
  const dispatch=await f.store.beginDispatch(attempt,provider);
  assert(dispatch.dispatch_authorized&&dispatch.dispatch_id);
  const output={status:"CANDIDATE_PROPOSED",candidate_digest:"5".repeat(64),candidate_commit:"d".repeat(40),
    candidate_tree:"e".repeat(40)} as const;
  const folder=await mkdtemp(path.join(await realpath(tmpdir()),"egap-c2-custody-test-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const workbench_dsn_file=path.join(folder,"db.private");
  await writeFile(workbench_dsn_file,databaseUrl!,{mode:0o600});
  const subject={schema_version:2,attempt_id:attempt.attempt_id,dispatch_id:dispatch.dispatch_id,reviewed_object_digest:f.id,
    original_review_run_id:f.brief.review_run_id,project:f.brief.project,source:{comparison_baseline:f.brief.source.baseline,
      repair_input:f.brief.source.candidate,candidate:{commit:output.candidate_commit,tree:output.candidate_tree},
      candidate_digest:output.candidate_digest,changed_paths:[sourcePath]},prior_recheck:{
      review_bundle_digest:f.brief.review_bundle_digest,follow_up_brief_digest:brief_digest,evidence_digest}};
  const ticket=async(name:string,value:typeof subject)=>{
    const filename=path.join(folder,name+".private.json");
    await writeFile(filename,JSON.stringify({classification:"LOCAL_LIVE_CODEX_CALIBRATION_FOLLOW_UP",
      subject:value,subject_digest:digest(value),workbench_dsn_file}),{mode:0o600});
    return filename;
  };
  const original=await ticket("original",subject);
  await assert.rejects(verifyFollowUpCustody(original),/REPAIR_FOLLOWUP_CUSTODY_NOT_FOUND/);
  // 测试以合成收集回执驱动真实 PG 授权链。候选运行质量由独立 ML 原件验证。
  await f.store.settleDispatch(attempt,dispatch.dispatch_id,{provider,result:output,
    usage:{input_tokens:2,output_tokens:1},business_verified:false,release_authorized:false});
  await f.store.revoke(f.id,f.owner,{command_id:randomUUID(),reviewed_object_digest:f.id,reason:"已结算的原派发保留回执。"});
  assert.deepEqual(await verifyFollowUpCustody(original),
    {status:"REPAIR_FOLLOWUP_CUSTODY_VERIFIED",subject_digest:digest(subject),release_authorized:false});
  const altered=await ticket("tree-changed",{...subject,source:{...subject.source,
    candidate:{...subject.source.candidate,tree:"f".repeat(40)}}});
  await assert.rejects(verifyFollowUpCustody(altered),/REPAIR_FOLLOWUP_CUSTODY_CANDIDATE_CONFLICT/);
});

async function localCandidate(t:TestContext,maxRunSeconds=90) {
  // 候选隔离层校验真实路径，CI 和本机分别使用各自的临时目录。
  const temporary=await mkdtemp(path.join(await realpath(tmpdir()),"egap-repair-objects-"));
  t.after(()=>rm(temporary,{recursive:true,force:true}));
  const source=path.join(temporary,"local-source"),artifacts=path.join(temporary,"artifacts");
  await mkdir(path.dirname(path.join(source,sourcePath)),{recursive:true,mode:0o700});
  const git=(...args:string[])=>execFileSync("/usr/bin/git",
    ["-c","core.hooksPath=/dev/null","-c","user.name=Test Repair","-c","user.email=test@localhost","-c","commit.gpgsign=false",...args],
    {cwd:source,encoding:"utf8"}).trim();
  git("init","--quiet","--template=");
  await writeFile(path.join(source,"fixture.py"),"PRESERVED = True\n");
  await writeFile(path.join(source,sourcePath),"LEASE_MULTIPLIER = 1\n");
  git("add",".");git("commit","--quiet","-m","B");
  const baseline={commit:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")};
  const broken="LEASE_MULTIPLIER = 60\n";
  await writeFile(path.join(source,sourcePath),broken);
  git("add",".");git("commit","--quiet","-m","C0 synthetic");
  const candidate={commit:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")};
  const f=await setup(t,3600,{source:{product_id:"ml-inference",repository:"local synthetic fixture",baseline,candidate},
    proposed_source_paths:[{path:sourcePath,candidate_sha256:createHash("sha256").update(broken).digest("hex"),
      diff_material_ref:"diff:queue",diff_sha256:"b".repeat(64)}]},maxRunSeconds);
  return {...f,source,artifacts,candidate,baseline,git};
}

pgTest("单次批准从准确 C0 封存完整 C1，数据库结算中断后只恢复回执",async t=>{
  const f=await localCandidate(t),calls={n:0};
  await f.store.decide(f.id,f.owner,f.approval());
  const provider:CodingProposalPort={identity:{adapter:"scripted-protocol",execution_mode:"scripted-fake",identity_digest:"7".repeat(64)},
    sourceContext:"VERSIONED_DIFF_V1",
    async propose(input) {
      calls.n++; assert.deepEqual(input.files.map(file=>file.path),[sourcePath]);
      assert.match(input.files[0]!.source,/60/);
      assert.equal(input.comparison?.baseline_commit,f.baseline.commit);
      assert.equal(input.comparison?.repair_input_commit,f.candidate.commit);
      const comparison=input.comparison?.files[0];
      assert.equal(comparison?.path,sourcePath);
      assert.equal(comparison?.status,"COMPLETE");
      assert.match(comparison?.unified_diff??"",/-LEASE_MULTIPLIER = 1\n\+LEASE_MULTIPLIER = 60/);
      assert.equal(comparison?.diff_sha256,createHash("sha256").update(comparison!.unified_diff!).digest("hex"));
      return {proposal:{outcome:"PROPOSE_CHANGES",reason:"校准单一租约条件。",edits:[
        {path:sourcePath,content:"LEASE_MULTIPLIER = 1\n"}]},usage:{input_tokens:null,output_tokens:null}};
    }};
  const settle=f.store.settleDispatch.bind(f.store);
  f.store.settleDispatch=async()=>{throw new Error("LOCAL_FIXTURE_RESULT_CONNECTION_LOST");};
  await assert.rejects(runLocalRepair(f.store,f.id,f.source,f.artifacts,provider),/LOCAL_FIXTURE_RESULT_CONNECTION_LOST/);
  const recheckRoot=path.join(path.dirname(f.artifacts),"rechecks");
  await assert.rejects(prepareLocalRepairRecheck(f.store,f.id,f.artifacts,recheckRoot),/REPAIR_RECHECK_CANDIDATE_REQUIRED/);
  const afterRestart=new RepairApprovalStore(f.webStore.pool);
  await afterRestart.install(f.read,f.policy);
  // 阻断重复派发借由 durable original receipt，第二个 Store 实例不调用 provider。
  const recovered=await runLocalRepair(afterRestart,f.id,f.source,f.artifacts,provider);
  assert.equal(recovered.state,"SETTLED");
  if(recovered.state!=="SETTLED")throw new Error("FIXTURE_NOT_SETTLED");
  const result=recovered.receipt.result;
  assert.equal(result.status,"CANDIDATE_PROPOSED");
  if(result.status!=="CANDIDATE_PROPOSED")throw new Error(JSON.stringify(result));
  assert.equal(calls.n,1);
  assert.equal(recovered.receipt.business_verified,false);
  assert.equal(recovered.receipt.usage.input_tokens,null);
  const [attempt]=await readdir(f.artifacts);
  const folder=path.join(f.artifacts,attempt!,result.candidate_digest);
  const manifest=JSON.parse(await readFile(path.join(folder,"candidate.private.json"),"utf8"));
  assert.equal(manifest.repair_input,f.candidate.commit);
  assert.equal(manifest.comparison_baseline,f.baseline.commit);
  assert.equal(manifest.reviewed_object_digest,f.id);
  const bundle=path.join(folder,"candidate.bundle");
  const independent=path.join(f.artifacts,"collector-test.git");
  f.git("clone","--quiet","--bare",bundle,independent);
  assert.equal(f.git("--git-dir="+independent,"rev-parse","HEAD"),result.candidate_commit);
  assert.equal(f.git("--git-dir="+independent,"rev-list","--parents","-n","1",result.candidate_commit),
    result.candidate_commit+" "+f.candidate.commit);
  assert.equal(f.git("--git-dir="+independent,"diff-tree","--no-commit-id","--name-only","-r",f.candidate.commit,result.candidate_commit),sourcePath);
  assert.equal(f.git("rev-parse","HEAD"),f.candidate.commit);
  // B→C1 空源码差异仍携带原失败义务及新的复验身份，且不继承 C0 覆盖。
  const recheck=await prepareLocalRepairRecheck(afterRestart,f.id,f.artifacts,recheckRoot);
  assert.equal(recheck.subject.source.source_tree_matches_baseline,true);
  assert.deepEqual(recheck.subject.source.changed_paths,[sourcePath]);
  assert.equal(recheck.subject.source.candidate.commit,result.candidate_commit);
  assert.equal(recheck.subject.retained_obligation.finding_ref,f.brief.finding.ref);
  assert.equal(recheck.subject.retained_obligation.original_plan_binding_digest,f.brief.recheck.original_plan_binding_digest);
  assert.equal(recheck.subject_digest,digest(recheck.subject));
  assert.equal(recheck.subject.execution_authorized,false);
  assert.deepEqual(recheck.subject.current_candidate_coverage,[]);
  assert.equal(f.git("--git-dir="+recheck.repository,"rev-parse","HEAD"),result.candidate_commit);
  assert.equal(f.git("--git-dir="+recheck.repository,"rev-parse","--is-bare-repository"),"true");
  const repeated=await prepareLocalRepairRecheck(afterRestart,f.id,f.artifacts,recheckRoot);
  assert.equal(repeated.subject_digest,recheck.subject_digest);
  assert.deepEqual(await runLocalRepair(afterRestart,f.id,f.source,f.artifacts,provider),recovered);
  f.store.settleDispatch=settle;
  await writeFile(bundle,Buffer.concat([await readFile(bundle),Buffer.from("corrupted artifact")]));
  await assert.rejects(prepareLocalRepairRecheck(afterRestart,f.id,f.artifacts,recheckRoot),/REPAIR_SEALED_CANDIDATE_CONFLICT/);
});

pgTest("独立客服构建读取已经结算的封存 C1，且仅从准确 Git 树复制",async t=>{
  const folder=await mkdtemp(path.join(await realpath(tmpdir()),"egap-r6-candidate-build-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const source=path.join(folder,"source"),artifacts=path.join(folder,"attempts");
  const file="src/genai_support/integrations/persistence.py";
  const repository="https://github.com/guangxinsuuu/EvidSupportSUT.git";
  const correct="ADMISSION_FINGERPRINT = (claim, native)\n",regression="ADMISSION_FINGERPRINT = claim\n";
  await mkdir(path.dirname(path.join(source,file)),{recursive:true});
  const git=(cwd:string,...args:string[])=>execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",
    "-c","user.name=Repair Fixture","-c","user.email=fixture@localhost","-c","commit.gpgsign=false",...args],
  {cwd,encoding:"utf8"}).trim();
  git(source,"init","--quiet","--template=");
  await writeFile(path.join(source,"Dockerfile"),"FROM scratch\nCOPY src /src\n");
  await writeFile(path.join(source,file),correct);
  git(source,"add",".");git(source,"commit","--quiet","-m","B");
  const baseline={commit:git(source,"rev-parse","HEAD"),tree:git(source,"rev-parse","HEAD^{tree}")};
  await writeFile(path.join(source,file),regression);
  git(source,"add",".");git(source,"commit","--quiet","-m","C0");
  const candidate={commit:git(source,"rev-parse","HEAD"),tree:git(source,"rev-parse","HEAD^{tree}")};
  const seed=briefFor("fixture");
  // 编码通道在本测试中返回固定提案，用真实 PG 回执、封存包和产品构建入口检查交接。
  const provider={adapter:"codex-local-stdio.v10",execution_mode:"live",identity_digest:"a".repeat(64)} as const;
  const f=await setup(t,3600,{
    source:{product_id:"evid-support",repository,baseline,candidate},
    finding:{...seed.finding,requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT"},
    recheck:{...seed.recheck,source_result_protocol:"saas-reevaluation-admission-v1"},
    proposed_source_paths:[{...seed.proposed_source_paths[0]!,path:file,
      candidate_sha256:createHash("sha256").update(regression).digest("hex")}],
  },90,provider);
  await f.store.decide(f.id,f.owner,f.approval());
  const result=await runLocalRepair(f.store,f.id,source,artifacts,{identity:provider,async propose(input){
    assert.equal(input.files[0]?.source,regression);
    return {proposal:{outcome:"PROPOSE_CHANGES",reason:"恢复完整准入事实。",edits:[{path:file,content:correct}]},
      usage:{input_tokens:20,output_tokens:6}};
  }});
  assert.equal(result.state,"SETTLED");
  assert.ok(result.state==="SETTLED"&&result.receipt.result.status==="CANDIDATE_PROPOSED");
  const attempt=localRepairReservation(f.store.executionObject(f.id));
  const attemptDirectory=path.join(artifacts,attempt.attempt_id);
  const recheckRoot=path.join(attemptDirectory,"independent-input");
  const prepare=()=>prepareLocalRepairRecheck(f.store,f.id,artifacts,recheckRoot);
  const recheck=await prepare();
  const sealed=recheck.subject.source.candidate;
  assert.equal(sealed.commit,result.receipt.result.candidate_commit);
  assert.equal(sealed.tree,baseline.tree);
  assert.notEqual(sealed.commit,baseline.commit);
  assert.deepEqual(await readdir(recheck.repository),[".git"]);
  assert.equal(git(recheck.repository,"rev-parse","--show-toplevel"),recheck.repository);
  assert.equal(git(recheck.repository,"config","--get","remote.origin.url"),repository);

  const dsnFile=path.join(folder,"db.private"),ticket=path.join(attemptDirectory,"recheck-input.private.json");
  await writeFile(dsnFile,databaseUrl!,{mode:0o600});
  await writeFile(ticket,JSON.stringify({classification:"LOCAL_LIVE_CODEX_SAAS_R6_RECHECK",subject:recheck.subject,
    subject_digest:recheck.subject_digest,verified_git_repository:recheck.repository,workbench_dsn_file:dsnFile}),{mode:0o600});
  const originalTicket=await readFile(ticket);
  // 模拟只读输入库丢失。并发重导入原封存包，恢复票据引用的目录并清理其余副本。
  await rm(recheck.directory,{recursive:true});
  const repeated=await Promise.all([prepare(),prepare()]);
  await Promise.all(repeated.map(copy=>reuseFrozenRepairRepository(recheck.repository,copy)));
  assert.deepEqual(await readFile(ticket),originalTicket);
  assert.deepEqual(await readdir(recheckRoot),[path.basename(recheck.directory)]);
  assert.deepEqual(await verifySaasRepairCustody(ticket),
    {status:"REPAIR_SAAS_CUSTODY_VERIFIED",subject_digest:recheck.subject_digest,release_authorized:false});

  await writeFile(path.join(recheck.repository,"host-only.txt"),"not a committed source file");
  const context=path.join(folder,"context");
  await mkdir(context);
  const cwd=fileURLToPath(new URL("../../../tools/product-boundary/",import.meta.url));
  const buildContext=(repo=recheck.repository)=>JSON.parse(execFileSync("python3",["-c",[
    "import json, sys",
    "from pathlib import Path",
    "from product import build_context, MaterialError",
    "try:",
    "    print(json.dumps(build_context(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))))",
    "except MaterialError as error:",
    "    print(json.dumps({'error': str(error)}))",
  ].join("\n"),repo,sealed.commit,context],{cwd,encoding:"utf8",timeout:10_000}));
  const built=buildContext();
  assert.equal(built.commit,sealed.commit);
  assert.equal(built.tree,sealed.tree);
  assert.deepEqual(built.files.map((row:{path:string})=>row.path),["Dockerfile",file]);
  assert.equal(await readFile(path.join(context,file),"utf8"),correct);
  assert.deepEqual(recheck.subject.current_candidate_coverage,[]);
  assert.equal(recheck.subject.execution_authorized,false);
  assert.equal(recheck.subject.release_authorized,false);

  // 旧票引用真正的裸仓库。从同一结算的 Git Bundle 导入产品专用输入，保留原票和原仓库。
  const legacyRepo=path.join(folder,"legacy.git");
  const bundle=path.join(attemptDirectory,recheck.subject.source.candidate_digest,"candidate.bundle");
  git(source,"clone","--quiet","--bare",bundle,legacyRepo);
  const legacy=path.join(attemptDirectory,"legacy-ticket.private.json");
  const oldTicket=Buffer.from(JSON.stringify({...JSON.parse(originalTicket.toString("utf8")),verified_git_repository:legacyRepo}));
  await writeFile(legacy,oldTicket,{mode:0o600});
  assert.deepEqual(buildContext(legacyRepo),{error:"SOURCE_OBJECT_UNAVAILABLE"});
  const [productSource,replayed]=await Promise.all([prepareSaasRepairProductSource(legacy),prepareSaasRepairProductSource(legacy)]);
  assert.deepEqual(replayed,productSource);
  const sourceCli=fileURLToPath(new URL("./repair-saas-build-source.js",import.meta.url));
  const cliResult=execFileSync(process.execPath,[sourceCli,"--ticket",legacy],{encoding:"utf8",timeout:5000});
  assert.deepEqual(JSON.parse(cliResult),productSource);
  assert.deepEqual(await readFile(legacy),oldTicket);
  assert.equal(git(legacyRepo,"rev-parse","--is-bare-repository"),"true");
  assert.deepEqual(productSource.candidate,sealed);
  assert.equal(productSource.execution_authorized,false);
  assert.equal(productSource.release_authorized,false);
  assert.deepEqual(await readdir(productSource.repository),[".git"]);
  assert.deepEqual(buildContext(productSource.repository),built);
  const tampered={...recheck.subject,source:{...recheck.subject.source,candidate:baseline}};
  await writeFile(legacy,JSON.stringify({...JSON.parse(oldTicket.toString("utf8")),subject:tampered,subject_digest:digest(tampered)}));
  await assert.rejects(prepareSaasRepairProductSource(legacy),/REPAIR_SAAS_CANDIDATE_CONFLICT/);

  git(recheck.repository,"config","--local","remote.origin.url","https://github.com/fixture/other.git");
  assert.deepEqual(buildContext(),{error:"PRODUCT_REPOSITORY_ORIGIN_MISMATCH"});
  git(recheck.repository,"update-ref","HEAD",baseline.commit);
  await assert.rejects(reuseFrozenRepairRepository(recheck.repository,await prepare()),/REPAIR_CODEX_RECHECK_TICKET_CONFLICT/);
  assert.equal(git(recheck.repository,"rev-parse","HEAD"),baseline.commit);
  assert.deepEqual(await readdir(recheckRoot),[path.basename(recheck.directory)]);
});

pgTest("越界提案不会封存 C1，无修改结论保留真实修复输入",async t=>{
  for(const escaped of [true,false]) {
    const f=await localCandidate(t);
    await f.store.decide(f.id,f.owner,f.approval());
    const receipt=await runLocalRepair(f.store,f.id,f.source,f.artifacts,{
      identity:{adapter:"scripted-protocol",execution_mode:"scripted-fake",identity_digest:"7".repeat(64)},
      async propose(input) {
        return {proposal:{outcome:"PROPOSE_CHANGES",reason:"校准收集器范围。",edits:[
          {path:escaped?"fixture.py":sourcePath,content:input.files[0]!.source}]},usage:{input_tokens:20,output_tokens:6}};
      },
    });
    assert.equal(receipt.state,"SETTLED");
    if(receipt.state!=="SETTLED")throw new Error("FIXTURE_NOT_SETTLED");
    assert.deepEqual(receipt.receipt.result,escaped?
      {status:"PROPOSAL_REJECTED",code:"REPAIR_PROPOSAL_SCOPE_EXCEEDED"}:{status:"NO_CHANGE_PROPOSED"});
    const [attempt]=await readdir(f.artifacts);
    assert.deepEqual((await readdir(path.join(f.artifacts,attempt!))).sort(),["outcome.private.json","provider-proposal.private.json"]);
    await assert.rejects(prepareLocalRepairRecheck(f.store,f.id,f.artifacts,path.join(f.artifacts,"recheck")),
      /REPAIR_RECHECK_CANDIDATE_REQUIRED/);
    assert.equal(f.git("rev-parse","HEAD"),f.candidate.commit);
  }
});

pgTest("超时外部执行只确认 UNKNOWN，取消、重查和迟到结果都不会产生新 C1",async t=>{
  const f=await localCandidate(t,1);
  await f.store.decide(f.id,f.owner,f.approval());
  let calls=0,cancelled=false,finish:(value:Awaited<ReturnType<CodingProposalPort["propose"]>>)=>void=()=>{};
  const provider:CodingProposalPort={identity:{adapter:"scripted-timeout",execution_mode:"scripted-fake",identity_digest:"9".repeat(64)},
    propose(_input,signal) {
      calls++;
      signal.addEventListener("abort",()=>{cancelled=true;},{once:true});
      return new Promise(resolve=>{finish=resolve;});
    }};
  const result=await runLocalRepair(f.store,f.id,f.source,f.artifacts,provider);
  assert.equal(result.state,"SETTLED");
  if(result.state!=="SETTLED")throw new Error("FIXTURE_NOT_SETTLED");
  assert.deepEqual(result.receipt.result,{status:"UNKNOWN",code:"REPAIR_DISPATCH_DEADLINE_ELAPSED"});
  assert.equal(cancelled,true);
  finish({proposal:{outcome:"PROPOSE_CHANGES",reason:"迟到的外部返回。",edits:[
    {path:sourcePath,content:"LEASE_MULTIPLIER = 1\n"}]},usage:{input_tokens:0,output_tokens:0}});
  assert.deepEqual(await runLocalRepair(f.store,f.id,f.source,f.artifacts,provider),result);
  assert.equal(calls,1);
  assert.equal((await f.store.view(f.id,f.owner)).possibly_dispatched,true);
  const [attempt]=await readdir(f.artifacts);
  assert.deepEqual(await readdir(path.join(f.artifacts,attempt!)),["outcome.private.json"]);
});
