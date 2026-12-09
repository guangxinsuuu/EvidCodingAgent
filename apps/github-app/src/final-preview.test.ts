import assert from "node:assert/strict";
import {createHash,generateKeyPairSync,randomUUID,sign} from "node:crypto";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import pg from "pg";
import {digest,installedBusinessPack,ProjectReviewAdmission} from "@egap/verify-runtime";
import {finalAssertionSigningBytes,ProtectedFinalStore,type FinalAssertionReceipt,
  type FinalCandidateScope,type ProtectedAcceptanceProfile} from "@egap/verify-runtime/protected-final";
import {finalReleaseSigningBytes,ProtectedFinalReleaseApprovals,
  type FinalReleaseAuthorization} from "@egap/verify-runtime/protected-final-release";
import {auditGitHubFinalChecks,auditGitHubFinalReservation,parseFinalPreviewRequest,previewGitHubFinal,qualifyGitHubFinal} from "./final-preview.js";
import {GitHubClient,protectedFinalCheckName} from "./github.js";
import {main} from "./main.js";

const registration={installation_id:"11",repository_id:"33",owner:"example",name:"support"};
const {privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
const pem=privateKey.export({format:"pem",type:"pkcs8"}).toString();

function fixture() {
  const target={kind:"GITHUB_MERGE_GROUP",app_id:"21",final_check_app_id:"31",installation_id:"11",repository_id:"33",
    delivery_id:randomUUID(),target_ref:"refs/heads/main",head_ref:"refs/heads/gh-readonly-queue/main/pr-3-fixture"} as const;
  const scope:FinalCandidateScope={tenant_id:"preview:"+randomUUID(),project_id:"support",run_id:randomUUID(),candidate_epoch:1,
    baseline_commit:"a".repeat(40),candidate_commit:"b".repeat(40),candidate_tree:"c".repeat(40),release_manifest_sha256:"d".repeat(64),
    contract_bundle_sha256:"e".repeat(64),acceptance_profile_sha256:"f".repeat(64),github_target:target};
  const request={schema_version:1,webhook_url:"https://egap.example.invalid/webhooks/github",delivery_number:"1234",
    final_database_url_file:"fixture-dsn.private",decision_ref:"final:"+"1".repeat(64),expected_scope:scope} as const;
  const project=new ProjectReviewAdmission({tenant_id:scope.tenant_id,project_id:scope.project_id,product_id:"evid-support",
    business_pack:installedBusinessPack("saas-support"),comparison:{basis:"PULL_REQUEST_MERGE_BASE"},
    repository:{kind:"GITHUB_PULL_REQUEST",installation_id:target.installation_id,repository_id:target.repository_id,
      allowed_target_refs:[target.target_ref],repository_url:"https://github.com/example/support.git"}});
  const group={base_ref:target.target_ref,base_sha:scope.baseline_commit,head_ref:target.head_ref,head_sha:scope.candidate_commit};
  let actualHead=scope.candidate_commit,actualTree=scope.candidate_tree,reads=0,tokens=0;
  let duringRefRead:()=>Promise<void>=async()=>{};
  const requestGitHub:typeof fetch=async(url,init)=>{
    const path=new URL(String(url));
    assert.equal(path.origin,"https://api.github.com");
    if(path.pathname==="/app/hook/config")return Response.json({url:request.webhook_url,content_type:"json",insecure_ssl:"0",secret:"********"});
    if(path.pathname==="/app/hook/deliveries/1234")return Response.json({id:1234,guid:target.delivery_id,url:request.webhook_url,
      event:"merge_group",action:"checks_requested",status_code:202,installation_id:11,repository_id:33,
      request:{headers:{"X-GitHub-Delivery":target.delivery_id,"X-GitHub-Event":"merge_group","X-Hub-Signature-256":"sha256="+"a".repeat(64)},
        payload:{action:"checks_requested",installation:{id:11},repository:{id:33},merge_group:group}}});
    if(path.pathname==="/app/installations/11/access_tokens"){
      tokens++;assert.equal(init?.method,"POST");
      const body=JSON.parse(String(init?.body));
      assert.deepEqual(body,{repository_ids:[33],permissions:{contents:"read",merge_queues:"read"}});
      return Response.json({token:"preview_only_installation_token",expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:body.permissions,repositories:[{id:33}]});
    }
    assert.equal(init?.method,"GET");
    assert.equal(new Headers(init.headers).get("authorization"),"Bearer preview_only_installation_token");
    if(path.pathname===`/repos/example/support/git/ref/${target.head_ref.slice(5)}`){
      ++reads;await duringRefRead();
      return Response.json({ref:target.head_ref,object:{type:"commit",sha:actualHead}});
    }
    assert.equal(path.pathname,`/repos/example/support/git/commits/${scope.candidate_commit}`);
    return Response.json({sha:scope.candidate_commit,tree:{sha:actualTree}});
  };
  const github=new GitHubClient(target.app_id,pem,registration,requestGitHub);
  return {target,scope,request,project,github,requestGitHub,
    get counts(){return {reads,tokens};},moveHead(value:string){actualHead=value;},changeTree(value:string){actualTree=value;},
    onRefRead(fn:()=>Promise<void>){duringRefRead=fn;}};
}

test("队列预检拒绝普通 PR、其他仓库、不同候选和错 Git 树",async()=>{
  const f=fixture(),final={async receiptFreshness():Promise<never>{assert.fail("错误外部目标必须先退出");}};
  for(const bad of [{head_ref:"refs/heads/ordinary-pr"},{target_ref:"refs/heads/release"}])
    assert.throws(()=>parseFinalPreviewRequest({...f.request,expected_scope:{...f.scope,github_target:{...f.target,...bad}}}),
      /GITHUB_FINAL_PREVIEW_SCOPE_INVALID/);
  assert.throws(()=>parseFinalPreviewRequest({...f.request,expected_scope:{...f.scope,
    github_target:{...f.target,final_check_app_id:f.target.app_id}}}),/GITHUB_FINAL_PREVIEW_SCOPE_INVALID/);
  await assert.rejects(previewGitHubFinal({...f.request,expected_scope:{...f.scope,github_target:{...f.target,repository_id:"34"}}},
    f.project,f.github,final),/GITHUB_FINAL_PREVIEW_PROJECT_MISMATCH/);
  await assert.rejects(previewGitHubFinal({...f.request,expected_scope:{...f.scope,candidate_commit:"0".repeat(40)}},
    f.project,f.github,final),/GITHUB_FINAL_PREVIEW_DELIVERY_SCOPE_MISMATCH/);
  f.changeTree("1".repeat(40));
  await assert.rejects(previewGitHubFinal(f.request,f.project,f.github,final),/GITHUB_FINAL_PREVIEW_TREE_MISMATCH/);
  f.moveHead("2".repeat(40));
  await assert.rejects(previewGitHubFinal(f.request,f.project,f.github,final),/GITHUB_MERGE_GROUP_HEAD_MOVED/);
  assert.deepEqual(f.counts,{reads:2,tokens:1});
});

test("Final 资格诊断要求源收据和正确 App 的生效规则都保持可用",async()=>{
  const good=(appId:number,rulesetId=12)=>[{type:"merge_queue"},
    {type:"required_status_checks",ruleset_id:rulesetId,parameters:{strict_required_status_checks_policy:false,
      required_status_checks:[{context:protectedFinalCheckName,integration_id:appId}]}}];
  for(const scenario of ["current","wrong_app","rules_move","receipt_revoked","ruleset_replaced",
    "receipt_revoked_during_originals","tree_moved_during_originals"] as const) {
    const f=fixture();let pulls=0,originalsRead=false,revoked=false;
    const github=Object.assign(f.github,{async readActiveBranchRules(branch:string){
      assert.equal(branch,f.target.target_ref);pulls++;
      if(scenario==="receipt_revoked")revoked=true;
      if(scenario==="wrong_app"||scenario==="rules_move"&&originalsRead)return good(21);
      if(scenario==="ruleset_replaced"&&originalsRead)return good(31,13);
      return originalsRead?good(31).reverse():good(31);
    }});
    const final={async receiptFreshness(scope:FinalCandidateScope,ref:string){
      return {status:revoked?"REGISTRY_RECEIPT_SUPERSEDED" as const:"REGISTRY_RECEIPT_CURRENT" as const,recorded_status:"ELIGIBLE",
        expected_scope_sha256:digest(scope),recorded_scope_sha256:digest(scope),recorded_at:"2026-12-08T00:00:00Z",
        checked_at:"2026-12-09T00:00:00Z",decision_ref:ref,recorded_revision:"1",current_revision:revoked?"2":"1",release_authorized:false};
    },async verifyPublicationOriginals(scope:FinalCandidateScope,ref:string){
      assert.notEqual(scenario,"wrong_app");assert.notEqual(scenario,"receipt_revoked");
      assert.deepEqual(scope,f.scope);assert.equal(ref,f.request.decision_ref);
      originalsRead=true;
      if(scenario==="receipt_revoked_during_originals")revoked=true;
      if(scenario==="tree_moved_during_originals")f.changeTree("2".repeat(40));
      return {status:"FINAL_ORIGINALS_VERIFIED" as const,receipt_status:"REGISTRY_RECEIPT_CURRENT" as const,
        decision_ref:ref,checked_at:"2026-12-09T00:00:00Z",issue_codes:[]};
    }};
    const verdict=qualifyGitHubFinal(f.request,f.project,github,final);
    if(scenario==="tree_moved_during_originals"){
      await assert.rejects(verdict,/GITHUB_FINAL_PREVIEW_TREE_MISMATCH/);
      continue;
    }
    const result=await verdict;
    assert.equal(result.status,scenario==="current"?"GITHUB_FINAL_QUALIFICATION_OBSERVED":
      scenario==="ruleset_replaced"?"GITHUB_FINAL_QUALIFICATION_RULES_CHANGED":
        revoked?"GITHUB_FINAL_QUALIFICATION_RECEIPT_UNAVAILABLE":"GITHUB_FINAL_QUALIFICATION_RULE_GAPS");
    assert.equal(pulls,scenario==="wrong_app"||scenario==="receipt_revoked"?1:2);
    assert.equal(result.release_authorized,false);assert.equal(result.check_published,false);
  }
});

test("历史同 App 范围可以影子预检，Final 资格要求已绑定独立发布者",async()=>{
  const f=fixture(),{final_check_app_id:_old,...target}=f.target;
  const request={...f.request,expected_scope:{...f.scope,github_target:target}};
  const final={async receiptFreshness(scope:FinalCandidateScope,ref:string){
    return {status:"REGISTRY_RECEIPT_CURRENT" as const,recorded_status:"ELIGIBLE",
      expected_scope_sha256:digest(scope),recorded_scope_sha256:digest(scope),recorded_at:"2026-12-08T00:00:00Z",
      checked_at:"2026-12-09T00:00:00Z",decision_ref:ref,recorded_revision:"1",current_revision:"1",release_authorized:false};
  },async verifyPublicationOriginals():Promise<never>{assert.fail("旧范围只给影子诊断");}};
  const github=Object.assign(f.github,{async readActiveBranchRules():Promise<never>{assert.fail("缺少发布者，无法核对生效规则");}});
  const result=await qualifyGitHubFinal(request,f.project,github,final);
  assert.equal(result.receipt.status,"GITHUB_FINAL_SHADOW_MATCHED");
  assert.equal(result.status,"GITHUB_FINAL_QUALIFICATION_PUBLISHER_UNBOUND");
  assert.equal(result.release_authorized,false);
});

test("任何远端可满足门禁的 Final 都需要发布依据，读取时变更的 Registry 视图失效",async()=>{
  for(const scenario of ["none","unbound","stale","revoked_during_read"] as const){
    const f=fixture();
    let revoked=scenario==="stale";
    const final={async receiptFreshness(scope:FinalCandidateScope,ref:string){
      return {status:revoked?"REGISTRY_RECEIPT_SUPERSEDED":"REGISTRY_RECEIPT_CURRENT",recorded_status:"ELIGIBLE",
        expected_scope_sha256:digest(scope),recorded_scope_sha256:digest(scope),recorded_at:"2026-12-08T00:00:00Z",
        checked_at:"2026-12-09T00:00:00Z",decision_ref:ref,recorded_revision:"1",current_revision:revoked?"2":"1",
        release_authorized:false};
    }};
    const github=Object.assign(f.github,{async readProtectedFinalChecks(commit:string,publisher:string){
      assert.equal(commit,f.scope.candidate_commit);
      assert.equal(publisher,f.target.final_check_app_id);
      if(scenario==="revoked_during_read")revoked=true;
      return [{id:"518",could_satisfy_required_check:scenario!=="none"}];
    }});
    if(scenario==="revoked_during_read"){
      await assert.rejects(auditGitHubFinalChecks(f.request,f.project,github,final),/GITHUB_FINAL_CHECK_AUDIT_SCOPE_CHANGED/);
      continue;
    }
    const observed=await auditGitHubFinalChecks(f.request,f.project,github,final);
    assert.equal(observed.status,scenario==="none"?"GITHUB_FINAL_NO_PASSING_CHECK_OBSERVED":
      scenario==="stale"?"GITHUB_FINAL_PASSING_CHECK_WITHOUT_CURRENT_RECEIPT":"GITHUB_FINAL_PASSING_CHECK_UNBOUND");
    assert.equal(observed.check_published,false);
    assert.equal(observed.release_authorized,false);
  }
});

test("普通受保护 PR 核对 GitHub 测试合并提交和两个父版本，单独的 PR head 不适用",async()=>{
  const f=fixture(),{head_ref:_queueRef,...identity}=f.target;
  const target={...identity,kind:"GITHUB_PULL_REQUEST_TEST_MERGE",pull_request:7,pull_request_head_sha:"7".repeat(40)} as const;
  const scope={...f.scope,github_target:target},request={...f.request,expected_scope:scope};
  const payload={number:target.pull_request,state:"open",draft:false,base:{sha:scope.baseline_commit,ref:"main",repo:{id:33}},
    head:{sha:target.pull_request_head_sha,repo:{id:33}}};
  let mergeable:boolean|null=true,liveBase=payload.base.sha,mergeSha=scope.candidate_commit;
  let parents=[{sha:payload.base.sha},{sha:payload.head.sha}];
  let receiptReads=0;
  const github=new GitHubClient(target.app_id,pem,registration,async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==="/app/installations/11/access_tokens"){
      const body=JSON.parse(String(init?.body));
      assert.deepEqual(body,{repository_ids:[33],permissions:{contents:"read",pull_requests:"read"}});
      return Response.json({permissions:body.permissions,token:"preview_only_installation_token",
        expires_at:new Date(Date.now()+300_000).toISOString()});
    }
    assert.equal(init?.method,"GET");
    if(path==="/app/hook/config")return Response.json({url:request.webhook_url,content_type:"json",insecure_ssl:0,secret:"********"});
    if(path==="/app/hook/deliveries/1234")return Response.json({id:1234,guid:target.delivery_id,url:request.webhook_url,
      event:"pull_request",action:"synchronize",status_code:202,installation_id:11,repository_id:33,
      request:{headers:{"X-GitHub-Delivery":target.delivery_id,"X-GitHub-Event":"pull_request","X-Hub-Signature-256":"sha256="+"9".repeat(64)},
        payload:{action:"synchronize",number:target.pull_request,pull_request:payload,installation:{id:11},repository:{id:33}}}});
    if(path==="/repos/example/support/pulls/7")return Response.json({...payload,base:{...payload.base,sha:liveBase},
      mergeable,merge_commit_sha:mergeSha});
    assert.equal(path,`/repos/example/support/git/commits/${scope.candidate_commit}`);
    return Response.json({sha:scope.candidate_commit,tree:{sha:scope.candidate_tree},parents});
  });
  const final={async receiptFreshness(s:FinalCandidateScope,ref:string){
    assert.deepEqual(s,scope);assert.equal(ref,request.decision_ref);receiptReads++;
    return {status:"REGISTRY_RECEIPT_CURRENT",recorded_status:"ELIGIBLE",release_authorized:false,
      decision_ref:ref,expected_scope_sha256:digest(scope),recorded_scope_sha256:digest(scope),
      recorded_at:"2026-12-09T00:00:00.000Z",checked_at:"2026-12-09T00:01:00.000Z",recorded_revision:"1",current_revision:"1"};
  }};
  const result=await previewGitHubFinal(request,f.project,github,final);
  assert.equal(result.status,"GITHUB_FINAL_SHADOW_MATCHED");
  assert.equal(result.candidate_sha,scope.candidate_commit);
  assert.equal(result.target_kind,"GITHUB_PULL_REQUEST_TEST_MERGE");
  assert.equal(result.check_published,false);
  await assert.rejects(previewGitHubFinal({...request,expected_scope:{...scope,candidate_commit:target.pull_request_head_sha}},
    f.project,github,final),/GITHUB_FINAL_PREVIEW_SCOPE_INVALID/);
  parents=[...parents].reverse();
  await assert.rejects(previewGitHubFinal(request,f.project,github,final),/GITHUB_PR_TEST_MERGE_PARENT_MISMATCH/);
  mergeSha="8".repeat(40);
  await assert.rejects(previewGitHubFinal(request,f.project,github,final),/GITHUB_PR_TEST_MERGE_SHA_MOVED/);
  mergeable=null;
  await assert.rejects(previewGitHubFinal(request,f.project,github,final),/GITHUB_PR_TEST_MERGE_NOT_AVAILABLE/);
  liveBase="9".repeat(40);
  await assert.rejects(previewGitHubFinal(request,f.project,github,final),/GITHUB_PR_TEST_MERGE_INPUT_MOVED/);
  assert.equal(receiptReads,2,"候选发生变化时必须在 Final 收据读取前失败");
});

const database=process.env.EGAP_GITHUB_TEST_DATABASE_URL;
test("GitHub 队列影子预检读取真实 PG 收据并捕获回读期间撤销",{skip:!database,timeout:20_000},async t=>{
  const f=fixture(),db=new pg.Pool({connectionString:database,max:2,connectionTimeoutMillis:3000});
  const store=new ProtectedFinalStore(database!);
  const profile:ProtectedAcceptanceProfile={schema_version:1,profile_ref:"qa:merge-queue",publisher_ref:"qa:independent",
    valid_from:new Date(Date.now()-60_000).toISOString(),expires_at:new Date(Date.now()+600_000).toISOString(),
    authority:"INDEPENDENT_PROTECTED_RELEASE",required:[{obligation_ref:"R6",assertion_ref:"qa:job-transition",oracle_sha256:"a".repeat(64),
      runner_sha256:"b".repeat(64),slots:[{slot_ref:"required:1",seed_ref:"seed:1"}]}]};
  f.scope.acceptance_profile_sha256=digest(profile);
  const scopeHash=digest(f.scope),evidence=Buffer.from("isolated synthetic acceptance original"),evidenceHash=createHash("sha256").update(evidence).digest("hex");
  const assertion:FinalAssertionReceipt={schema_version:1,kind:"SIGNED_FINAL_ASSERTION",scope_sha256:scopeHash,issuer_ref:profile.publisher_ref,
    obligation_ref:"R6",assertion_ref:"qa:job-transition",oracle_sha256:"a".repeat(64),runner_sha256:"b".repeat(64),
    slot_ref:"required:1",seed_ref:"seed:1",observation_at:new Date().toISOString(),operation_ref:"op:1",attempt_ref:"attempt:1",
    environment_generation_ref:"generation:1",evidence_ref:"evidence:1",evidence_sha256:evidenceHash,purpose:"FINAL_MANDATORY",
    execution_status:"COMPLETED",assertion_status:"PASS",attribution:"NONE"};
  const signer=generateKeyPairSync("ed25519");
  const review={subject:f.scope,profile,profile_status:"CURRENT_APPROVED",interruptions:[],receipts:[{receipt:assertion,key_id:"qa-1",
    signature:sign(null,finalAssertionSigningBytes(assertion),signer.privateKey).toString("base64url")}]};
  const snapshot={review,issuer_keys:[{key_id:"qa-1",issuer_ref:profile.publisher_ref,tenant_id:f.scope.tenant_id,project_id:f.scope.project_id,
    profile_sha256:digest(profile),active:true,public_key_pem:signer.publicKey.export({type:"spki",format:"pem"})}]};
  const keys=[f.scope.tenant_id,f.scope.project_id,f.scope.run_id];
  const owner=generateKeyPairSync("ed25519"),approvalId=randomUUID(),ownerRef="release:independent";
  const approvalStore=new ProtectedFinalReleaseApprovals(database!,store,()=>[{key_id:"release-1",reviewer_ref:ownerRef,
    tenant_id:f.scope.tenant_id,project_id:f.scope.project_id,public_key:owner.publicKey}]);
  try {
    // GitHub 接口和 QA 是夹具，签名验收、原件读取和规则撤销走实际 PostgreSQL。
    await store.migrate();
    await db.query("INSERT INTO protected_final.registry(tenant_id,project_id,run_id,revision,snapshot) VALUES($1,$2,$3,1,$4)",
      [...keys,snapshot]);
    await db.query("INSERT INTO protected_final.originals VALUES($1,$2,$3,$4)",[scopeHash,assertion.evidence_ref,evidenceHash,evidence]);
    const result=await store.evaluate(f.scope),request={...f.request,decision_ref:result.decision_ref};
    assert.equal(result.status,"ELIGIBLE");
    const matched=await previewGitHubFinal(request,f.project,f.github,store);
    assert.equal(matched.status,"GITHUB_FINAL_SHADOW_MATCHED");
    assert.equal(matched.check_published,false);
    assert.equal(matched.release_authorized,false);
    const differentPublisher=await previewGitHubFinal({...request,expected_scope:{...f.scope,
      github_target:{...f.target,final_check_app_id:"32"}}},f.project,f.github,store);
    assert.equal(differentPublisher.receipt_status,"REGISTRY_RECEIPT_SUPERSEDED");
    const github=Object.assign(f.github,{async readActiveBranchRules(){return [{type:"merge_queue"},
      {type:"required_status_checks",ruleset_id:5,parameters:{strict_required_status_checks_policy:false,
        required_status_checks:[{context:protectedFinalCheckName,integration_id:Number(f.target.final_check_app_id)}]}}];}});
    assert.equal((await qualifyGitHubFinal(request,f.project,github,store)).status,"GITHUB_FINAL_QUALIFICATION_OBSERVED");
    // 同一真实批准在读取远端保护规则时撤回。即使 Git 树和原始验收均通过，审计也必须停住。
    await approvalStore.migrate();
    const authorization={schema_version:1,purpose:"PUBLISH_PROTECTED_FINAL_CHECK",approval_id:approvalId,decision_ref:result.decision_ref,
      scope_sha256:scopeHash,reviewer_ref:ownerRef,issued_at:new Date(Date.now()-5_000).toISOString()} as const;
    const envelope=(authorization:FinalReleaseAuthorization)=>({authorization,key_id:"release-1",
      signature:sign(null,finalReleaseSigningBytes(authorization),owner.privateKey).toString("base64url")});
    await approvalStore.register(f.scope,envelope({...authorization,action:"APPROVE",expires_at:new Date(Date.now()+300_000).toISOString()}));
    let publisherReads=0;
    const publisher={async verifyFinalPublisherInstallation(id:string){
      publisherReads++;assert.equal(id,f.target.app_id);
      return {status:"GITHUB_FINAL_PUBLISHER_INSTALLATION_VERIFIED",app_id:f.target.final_check_app_id,repository_id:f.target.repository_id,
        installation_id:"51",repository_selection:"selected",check_published:false,release_authorized:false} as const;
    }};
    const auditReservation=(client=publisher)=>auditGitHubFinalReservation(request,approvalId,f.project,github,client,store,approvalStore);
    await assert.rejects(auditReservation(),/FINAL_RELEASE_RESERVATION_REQUIRED/);
    assert.equal(publisherReads,0);
    await approvalStore.reserve(f.scope,approvalId,result.decision_ref);
    const valid=await auditReservation();
    assert.equal(valid.status,"GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT");
    assert.equal(valid.release_authorized,false);
    assert.equal(valid.check_published,false);
    const normalRules=github.readActiveBranchRules.bind(github);
    const scratch=await mkdtemp(join(tmpdir(),"egap-final-preview-"));
    t.after(()=>rm(scratch,{recursive:true,force:true}));
    const appFile=join(scratch,"app.private.json"),requestFile=join(scratch,"request.private.json"),approvalFile=join(scratch,"approval.private.json");
    const writePrivate=(name:string,body:unknown)=>writeFile(join(scratch,name),JSON.stringify(body),{mode:0o600});
    await Promise.all([writePrivate("app.private.json",{app_id:f.target.app_id,app_private_key_file:"test.pem",
      projects:[{tenant_id:f.scope.tenant_id,project_id:f.scope.project_id,product_id:"evid-support",business_pack_id:"saas-support",
        repository:registration,target_refs:[f.target.target_ref],comparison:{basis:"PULL_REQUEST_MERGE_BASE"}}]}),
    writePrivate("request.private.json",request),writeFile(join(scratch,"test.pem"),pem,{mode:0o600}),
    writeFile(join(scratch,request.final_database_url_file),database!,{mode:0o600}),
    writeFile(join(scratch,"release-dsn.private"),database!,{mode:0o600}),
    writePrivate("approval.private.json",{schema_version:1,approval_id:approvalId,publisher_config_file:"publisher.private.json",
      release_database_url_file:"release-dsn.private",keys_file:"release-keys.private.json"}),
    writePrivate("publisher.private.json",{schema_version:1,app_id:f.target.final_check_app_id,installation_id:"51",
      repository_id:f.target.repository_id,app_private_key_file:"publisher.pem"}),
    writeFile(join(scratch,"publisher.pem"),generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600}),
    writePrivate("release-keys.private.json",[{key_id:"release-1",reviewer_ref:ownerRef,tenant_id:f.scope.tenant_id,
      project_id:f.scope.project_id,active:true,public_key_pem:owner.publicKey.export({format:"pem",type:"spki"})}])]);
    const governanceToken="test_only_governance_observer_fixture";
    let checkRows:unknown[]=[],checkCreates=0,governanceReads=0;
    const auditFetch:typeof fetch=async(url,init)=>{
      const {pathname}=new URL(String(url));
      const governance=new Headers(init?.headers).get("authorization")==="Bearer "+governanceToken;
      if(governance){
        assert.equal(init?.method,"GET");
        assert.ok(["/repos/example/support","/repos/example/support/branches/main/protection","/repos/example/support/rulesets/5"].includes(pathname));
        governanceReads++;
      }
      if(pathname==="/repos/example/support/installation")return Response.json({id:51,app_id:Number(f.target.final_check_app_id),
        suspended_at:null,repository_selection:"selected",permissions:{checks:"write",metadata:"read"}});
      if(pathname.endsWith("/access_tokens")){
        const {permissions,repository_ids:ids}=JSON.parse(String(init?.body));
        if(permissions.metadata||permissions.checks||permissions.administration){
          assert.deepEqual(ids,[33]);
          assert.deepEqual(permissions,permissions.administration?{administration:"read"}:permissions.metadata?{metadata:"read"}:
            pathname.includes("/51/")?{checks:"write"}:{checks:"read"});
          return Response.json({token:"fixture_only_approved_purpose",permissions,expires_at:new Date(Date.now()+300_000).toISOString()});
        }
      }
      if(pathname==="/repos/example/support")return Response.json({id:33,full_name:"example/support"});
      if(pathname==="/repos/example/support/branches/main/protection")return Response.json({enforce_admins:{enabled:true},required_status_checks:null});
      if(pathname==="/repos/example/support/rulesets/5"){
        return Response.json({id:5,target:"branch",enforcement:"active",rules:await normalRules(),
          ...(governance?{bypass_actors:[]}:{})});
      }
      if(pathname==="/repos/example/support/check-runs"){
        assert.equal(init?.method,"POST");
        const receipt=remoteReceipt as {external_id:string;output:{title:string;summary:string}};
        assert.deepEqual(JSON.parse(String(init.body)),{head_sha:f.scope.candidate_commit,name:protectedFinalCheckName,
          status:"completed",conclusion:"success",external_id:receipt.external_id,output:receipt.output});
        checkCreates++;
        // GitHub 可能已持久化 Check，而本机未收到响应。后续只允许 GET 对账。
        checkRows=[remoteReceipt];
        return new Response(null,{status:502});
      }
      if(pathname===`/repos/example/support/commits/${f.scope.candidate_commit}/check-runs`){
        assert.equal(init?.method,"GET");
        return Response.json({total_count:checkRows.length,check_runs:checkRows});
      }
      if(pathname==="/repos/example/support/rules/branches/main")return Response.json(await normalRules());
      // 只有已登记的读取/令牌端点可达。意外发 Check 会被 fixture 拒绝。
      return f.requestGitHub(url,init);
    };
    const fake=t.mock.method(globalThis,"fetch",auditFetch);
    const reconcile=["final-publication-reconcile","--config",appFile,"--request",requestFile,"--approval",approvalFile];
    const dispatch=["final-publication-dispatch",...reconcile.slice(1)];
    const preparedPublisher={app_id:f.target.final_check_app_id,installation_id:"51",repository_id:f.target.repository_id};
    let remoteReceipt:unknown;
    try {
      await main(["final-preview","--config",appFile,"--request",requestFile]);
      await main(["final-reservation-audit","--config",appFile,"--request",requestFile,"--approval",approvalFile]);
      const prepared=()=>db.query<{operation_ref:string}>(
        "SELECT operation_ref FROM protected_final_release.prepared_checks WHERE approval_id=$1",[approvalId]);
      assert.equal((await prepared()).rowCount,0);
      const stage=["final-publication-prepare","--config",appFile,"--request",requestFile,"--approval",approvalFile];
      await main(stage);
      const original=(await prepared()).rows;
      assert.equal(original.length,1);assert.match(original[0]!.operation_ref,/^final-check:[a-f0-9]{64}$/);
      await main(stage);
      assert.deepEqual((await prepared()).rows,original);
      remoteReceipt={id:911,app:{id:Number(preparedPublisher.app_id)},head_sha:f.scope.candidate_commit,name:protectedFinalCheckName,
        external_id:original[0]!.operation_ref,status:"completed",conclusion:"success",
        output:{title:protectedFinalCheckName,summary:"Protected Final verification recorded for the exact tested commit."}};
      checkRows=[remoteReceipt];
      await main(reconcile);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal((await approvalStore.inspectPreparedCheck(f.scope,approvalId,request.decision_ref)).dispatch,null);
      await main(dispatch);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal(checkCreates,0);
      assert.equal((await approvalStore.inspectPreparedCheck(f.scope,approvalId,request.decision_ref)).dispatch,null);
      // 缺少治理可见性时使用独立只读入口。两个 App 的权限和原签名批准保持原身份。
      await writeFile(join(scratch,"governance-token.private"),governanceToken,{mode:0o600});
      await writePrivate("approval.private.json",{schema_version:2,approval_id:approvalId,publisher_config_file:"publisher.private.json",
        release_database_url_file:"release-dsn.private",keys_file:"release-keys.private.json",protection_token_file:"governance-token.private"});
      await main(["final-branch-policy","--config",appFile,"--repository-id",f.target.repository_id,"--target-ref",f.target.target_ref,
        "--mode","MERGE_GROUP","--publisher-app-id",preparedPublisher.app_id,"--audit-protection","--observer-token-file",
        join(scratch,"governance-token.private")]);
      assert.equal(process.exitCode,undefined);
      // 已有未登记远端结果同样不能派发。
      await main(dispatch);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal(checkCreates,0);
      checkRows=[];
      await main(dispatch);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal(checkCreates,1);
      assert.equal((await approvalStore.inspectPreparedCheck(f.scope,approvalId,request.decision_ref)).dispatch?.status,"UNKNOWN");
      assert.ok(governanceReads>=6);
      await main(dispatch);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal(checkCreates,1);
    } finally {fake.mock.restore();}
    assert.equal(process.exitCode,undefined);

    github.readActiveBranchRules=async()=>{
      await approvalStore.revoke(f.scope,envelope({...authorization,action:"REVOKE"}));
      return normalRules();
    };
    await assert.rejects(auditReservation(),/FINAL_RELEASE_APPROVAL_INACTIVE/);
    github.readActiveBranchRules=normalRules;
    const reconciliationFetch=t.mock.method(globalThis,"fetch",auditFetch);
    try {
      checkRows=[];
      await main(reconcile);
      assert.equal(process.exitCode,2);
      process.exitCode=undefined;
      assert.equal((await approvalStore.inspectPreparedCheck(f.scope,approvalId,request.decision_ref)).dispatch?.status,"UNKNOWN");
      checkRows=[remoteReceipt];
      await main(reconcile);
      await main(reconcile);
      const observed=await approvalStore.inspectPreparedCheck(f.scope,approvalId,request.decision_ref);
      assert.equal(observed.dispatch?.remote_check_id,"911");
      assert.equal(observed.status,"FINAL_CHECK_PREPARATION_WITHDRAWN");
      assert.ok(observed.dispatch?.uncertain_at);
      assert.equal(observed.release_authorized,false);
      assert.equal(checkCreates,1);
    } finally {reconciliationFetch.mock.restore();}
    // 历史入口只用本地登记和批准账本。移除实时预检所需的原件连接与两个 App 私钥后仍可回读。
    await Promise.all(["test.pem","publisher.pem","publisher.private.json","governance-token.private",request.final_database_url_file]
      .map(name=>rm(join(scratch,name))));
    const offline=t.mock.method(globalThis,"fetch",async()=>assert.fail("本地准备账本回读不能查询 GitHub"));
    try {await main(["final-publication-inspect","--config",appFile,"--request",requestFile,"--approval",approvalFile]);}
    finally {offline.mock.restore();}
    assert.equal(offline.mock.callCount(),0);
    // 故障注入只修改本测试的原件正文，保留 scope、ref、期望摘要与签名。
    await db.query("UPDATE protected_final.originals SET bytes=$4 WHERE scope_sha256=$1 AND evidence_ref=$2 AND evidence_sha256=$3",
      [scopeHash,assertion.evidence_ref,evidenceHash,Buffer.from("different evidence bytes")]);
    assert.equal((await store.receiptFreshness(f.scope,result.decision_ref)).status,"REGISTRY_RECEIPT_CURRENT");
    const corrupt=await qualifyGitHubFinal(request,f.project,github,store);
    assert.equal(corrupt.status,"GITHUB_FINAL_QUALIFICATION_ORIGINALS_UNAVAILABLE");
    assert.deepEqual(corrupt.originals?.issue_codes,["FINAL_ORIGINAL_DIGEST_MISMATCH"]);
    assert.equal(corrupt.check_published,false);assert.equal(corrupt.release_authorized,false);
    await db.query("UPDATE protected_final.originals SET bytes=$4 WHERE scope_sha256=$1 AND evidence_ref=$2 AND evidence_sha256=$3",
      [scopeHash,assertion.evidence_ref,evidenceHash,evidence]);
    const expectedSecondRead=f.counts.reads+2;
    f.onRefRead(async()=>{
      if(f.counts.reads===expectedSecondRead)await db.query("UPDATE protected_final.registry SET revision=2,snapshot=$4 WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",
        [...keys,{...snapshot,review:{...review,profile_status:"REVOKED"}}]);
    });
    const stale=await previewGitHubFinal(request,f.project,f.github,store);
    assert.equal(stale.status,"GITHUB_FINAL_PREVIEW_REGISTRY_NOT_CURRENT");
    assert.equal(stale.receipt_status,"REGISTRY_RECEIPT_SUPERSEDED");
    assert.equal(stale.candidate_sha,matched.candidate_sha);
    assert.equal(stale.registry_revision,"2");
    assert.equal((await db.query("SELECT 1 FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",keys)).rowCount,1);
  } finally {
    await approvalStore.close();
    await store.close();
    try {
      await db.query(`DELETE FROM protected_final_release.check_dispatch_observations o USING protected_final_release.check_dispatches d,
        protected_final_release.prepared_checks p WHERE o.dispatch_id=d.dispatch_id AND d.operation_ref=p.operation_ref AND p.approval_id=$1`,[approvalId]);
      await db.query(`DELETE FROM protected_final_release.check_dispatches d USING protected_final_release.prepared_checks p
        WHERE d.operation_ref=p.operation_ref AND p.approval_id=$1`,[approvalId]);
      await db.query("DELETE FROM protected_final_release.prepared_checks WHERE approval_id=$1",[approvalId]);
      await db.query("DELETE FROM protected_final_release.approvals WHERE approval_id=$1",[approvalId]);
      await db.query("DELETE FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",keys);
      await db.query("DELETE FROM protected_final.registry WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",keys);
      await db.query("DELETE FROM protected_final.originals WHERE scope_sha256=$1",[scopeHash]);
    } finally {await db.end();}
  }
});
