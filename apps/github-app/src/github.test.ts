import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHubClient, advisoryCheckName, protectedFinalCheckName, type AdvisoryCheck } from "./github.js";
import {deliverySignatureDigest,webhookPingReceiptMac} from "./webhook.js";
import {main} from "./main.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const registration = { installation_id: "123", repository_id: "456", owner: "example", name: "support" };
const candidate = "b".repeat(40), target = "a".repeat(40);
const report: AdvisoryCheck = { external_id: "egap-advisory:" + "a".repeat(64), candidate_sha: candidate,
  title: "审查计划已登记", summary: "业务验证尚未执行。" };
const tokenSource = "test_source_installation_token";
const tokenChecks = "test_checks_installation_token";

test("安装预检核对 App、仓库、权限和 webhook；真实投递证明只保留原签名指纹",async()=>{
  let allowed=true,webhookConfigured=true,minted=0;
  const webhook="https://egap.example.invalid/webhooks/github",guid="bb07a6f0-54a2-4c97-a083-dadbdaa892ae";
  const signature="sha256="+"9".repeat(64);
  const stub:typeof fetch=async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==="/repos/example/support/installation"){
      assert.equal(init?.method,"GET");
      return Response.json({id:123,app_id:100,suspended_at:allowed?null:"2026-12-08T00:00:00Z",repository_selection:"selected",
        events:["pull_request"],permissions:{metadata:"read",contents:"read",pull_requests:"read",checks:"write"}});
    }
    if(path==="/app/hook/config"){
      assert.equal(init?.method,"GET");
      return Response.json({url:webhook,content_type:"json",insecure_ssl:"0",...(webhookConfigured?{secret:"********"}:{})});
    }
    if(path==="/app/hook/deliveries/900"){
      assert.equal(init?.method,"GET");
      return Response.json({id:900,guid,url:webhook,event:"pull_request",action:"opened",status_code:202,
        installation_id:123,repository_id:456,request:{headers:{"X-GitHub-Delivery":guid,"X-GitHub-Event":"pull_request",
          "X-Hub-Signature-256":signature},payload:{action:"opened",number:7,repository:{id:456},installation:{id:123},
          pull_request:{number:7,body:"private payload"}}}});
    }
    if(path==="/app/installations/123/access_tokens"){
      minted++;assert.equal(init?.method,"POST");
      const body=JSON.parse(String(init?.body)),checks=!!body.permissions.checks;
      assert.deepEqual(body.repository_ids,[456]);
      return Response.json({token:checks?tokenChecks:tokenSource,
        expires_at:new Date(Date.now()+300_000).toISOString(),permissions:{...body.permissions,metadata:"read"},repositories:[{id:456}]});
    }
    assert.equal(path,"/repos/example/support");
    assert.equal(new Headers(init?.headers).get("authorization"),"Bearer "+tokenSource);
    return Response.json({id:456,full_name:"Example/Support"});
  };
  const {installation_id:_installation,...repository}=registration;
  const discovery=await GitHubClient.discoverInstallation("100",pem,repository,stub);
  assert.deepEqual(discovery.repository,registration);
  assert.equal(discovery.permissions,"SCOPED_SOURCE_AND_CHECKS_ISSUED");
  assert.equal(discovery.webhook_delivery_verified,false);
  assert.doesNotMatch(JSON.stringify(discovery),/test_source_installation_token|test_checks_installation_token/);
  assert.equal(minted,2);
  await assert.rejects(GitHubClient.discoverInstallation("999",pem,repository,stub),/GITHUB_PREFLIGHT_INSTALLATION_MISMATCH/);
  assert.equal(minted,2,"错误 App 身份不能签发令牌");
  const client=new GitHubClient("100",pem,registration,stub);
  assert.deepEqual(await client.verifyWebhookConfiguration(webhook),{configuration:"EXPECTED_HTTPS_JSON",delivery_verified:false});
  const proof=await client.readDeliveryProof("900",webhook);
  assert.deepEqual(proof,{remote_id:"900",delivery_id:guid,signature_sha256:deliverySignatureDigest(signature),
    installation_id:"123",repository_id:"456",pull_request:7,action:"opened"});
  assert.doesNotMatch(JSON.stringify(proof),/private payload|sha256=/);
  await assert.rejects(client.readDeliveryProof("900",webhook+"/wrong"),/GITHUB_DELIVERY_PROOF_MISMATCH/);
  await assert.rejects(client.verifyWebhookConfiguration(webhook+"/wrong"),/GITHUB_PREFLIGHT_WEBHOOK_CONFIG_MISMATCH/);
  await assert.rejects(client.verifyWebhookConfiguration("http://example.invalid/hooks"),/GITHUB_WEBHOOK_URL_INVALID/);
  webhookConfigured=false;
  assert.deepEqual(await client.inspectWebhookConfiguration(webhook+"/wrong"),{
    configuration:"CONFIGURATION_GAPS",issues:["WEBHOOK_URL_MISMATCH","WEBHOOK_SECRET_NOT_CONFIGURED"],delivery_verified:false});
  await assert.rejects(client.verifyWebhookConfiguration(webhook),/GITHUB_PREFLIGHT_WEBHOOK_SECRET_REQUIRED/);
  allowed=false;
  await assert.rejects(client.verifyInstallation(),/GITHUB_PREFLIGHT_INSTALLATION_MISMATCH/);
  assert.equal(minted,2);
});

test("仓库权限取证区分有效账户安装、仓库不可见和身份不一致，仅执行两个准确 GET",async()=>{
  const calls:string[]=[];
  let repositoryStatus=404,repositoryId=123,accountConfiguration:Record<string,unknown>={};
  const stub:typeof fetch=async(url,init)=>{
    const address=new URL(String(url));
    assert.equal(address.origin,"https://api.github.com");
    assert.equal(init?.method,"GET");
    assert.match(new Headers(init?.headers).get("authorization")??"",/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    calls.push(address.pathname);
    if(address.pathname==="/app/installations/123")return Response.json({id:123,app_id:100,suspended_at:null,...accountConfiguration});
    assert.equal(address.pathname,"/repos/example/support/installation");
    if(repositoryStatus===404)return Response.json({message:"Untrusted original response"},{status:404});
    return Response.json({id:repositoryId,app_id:100,suspended_at:null,repository_selection:"selected",
      events:["pull_request"],permissions:{contents:"read",pull_requests:"read",checks:"read"}});
  };
  const client=new GitHubClient("100",pem,registration,stub);
  assert.deepEqual(await client.inspectInstallationScope(),{registered_installation:"ACTIVE",
    repository_installation:"GITHUB_SOURCE_UNAVAILABLE",
    advisory_grants:{source:"ACCOUNT_INSTALLATION",missing_permissions:null,missing_events:null}});
  assert.deepEqual(calls.splice(0),["/app/installations/123","/repos/example/support/installation"]);
  accountConfiguration={permissions:{},events:[]};
  assert.deepEqual((await client.inspectInstallationScope()).advisory_grants,{
    source:"ACCOUNT_INSTALLATION",missing_permissions:[{name:"contents",required:"read",observed:"ABSENT"},
      {name:"pull_requests",required:"read",observed:"ABSENT"},{name:"checks",required:"write",observed:"ABSENT"}],
    missing_events:["pull_request"]});
  repositoryStatus=200;
  const repo=await client.inspectInstallationScope();
  assert.equal(repo.repository_installation,"ACTIVE");
  assert.deepEqual(repo.advisory_grants,{source:"REPOSITORY_INSTALLATION",missing_events:[],
    missing_permissions:[{name:"checks",required:"write",observed:"read"}]});
  await assert.rejects(client.verifyInstallation(),/GITHUB_PREFLIGHT_APP_CAPABILITY_MISSING/);
  repositoryId=124;
  assert.equal((await client.inspectInstallationScope()).repository_installation,"GITHUB_PREFLIGHT_INSTALLATION_MISMATCH");
});

test("App 只凭原 ping 和对应的验签响应核对连接，拒绝普通 202 或不同签名",async()=>{
  const url="https://proofgate.example/webhooks/github",id="345",guid="217a1023-6ef6-459f-a90e-0786b56d1035";
  const secret="fixture-receiver-secret-used-for-test",signature="sha256="+"a".repeat(64);
  const fingerprint=deliverySignatureDigest(signature);
  const receipt={receipt:"SIGNED_WEBHOOK_PING",delivery_id:guid,hook_id:"42",
    signature_sha256:fingerprint,receipt_mac:webhookPingReceiptMac(secret,guid,"42",fingerprint)};
  const delivery={id:Number(id),guid,url,event:"ping",status_code:202,delivered_at:"2026-12-10T20:00:00Z",
    request:{headers:{"X-GitHub-Event":"ping","X-GitHub-Hook-ID":"42","X-GitHub-Delivery":guid,"X-Hub-Signature-256":signature},
      payload:{hook_id:42,zen:"private-ping-text"}},response:{payload:JSON.stringify(receipt)}};
  const calls:string[]=[];
  const github=new GitHubClient("100",pem,registration,async(value,init)=>{
    const path=new URL(String(value)).pathname;
    assert.equal(init?.method,"GET");
    calls.push(path);
    return Response.json(delivery);
  });
  const proof=await github.readWebhookPing(id,url,secret);
  assert.equal(proof.status,"GITHUB_SIGNED_WEBHOOK_PING_VERIFIED");
  assert.equal(proof.repository_installation_verified,false);
  assert.equal(proof.check_published,false);
  assert.doesNotMatch(JSON.stringify(proof),/private-ping-text|sha256=/);
  assert.deepEqual(calls,["/app/hook/deliveries/345"]);
  await assert.rejects(github.readWebhookPing(id,url,"different-receiver-secret-for-rotation"),/GITHUB_PING_RECEIPT_MISMATCH/);
  delivery.response.payload=JSON.stringify({receipt:"IGNORED"});
  await assert.rejects(github.readWebhookPing(id,url,secret),/GITHUB_PING_RECEIPT_MISMATCH/);
  delivery.response.payload=JSON.stringify({...receipt,signature_sha256:"0".repeat(64)});
  await assert.rejects(github.readWebhookPing(id,url,secret),/GITHUB_PING_RECEIPT_MISMATCH/);
  delivery.response.payload=JSON.stringify(receipt);
  delivery.status_code=502;
  await assert.rejects(github.readWebhookPing(id,url,secret),/GITHUB_PING_DELIVERY_MISMATCH/);
});

test("GitHub App 按准确仓库拆分源码、Check 发布和对账令牌，回执绑定原操作", async () => {
  const minted:string[]=[];
  const readOnly="fixture-check-reconcile-read";
  let checkRequests = 0;
  const receipt = { id: 789, app: { id: 100 }, head_sha: candidate,
    name: advisoryCheckName, external_id: report.external_id, status: "completed", conclusion: "neutral",
    output: { title: report.title, summary: report.summary } };
  const stub: typeof fetch = async (url, init) => {
    const path = new URL(String(url));
    assert.equal(path.origin, "https://api.github.com");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    const token = headers.get("authorization")!.slice(7);
    if (path.pathname === "/app/installations/123/access_tokens") {
      const [header, claims, signature] = token.split(".");
      assert.equal(JSON.parse(Buffer.from(header!, "base64url").toString()).alg, "RS256");
      assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss, "100");
      assert(verify("RSA-SHA256", Buffer.from(header + "." + claims), publicKey, Buffer.from(signature!, "base64url")));
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.repository_ids, [456]);
      const checks = body.permissions.checks;
      assert.ok(checks===undefined||checks==="write"||checks==="read");
      assert.deepEqual(body.permissions, checks ? { checks } : { contents: "read", pull_requests: "read" });
      minted.push(checks??"source");
      return Response.json({ token: checks==="read"?readOnly:checks==="write"?tokenChecks:tokenSource,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        permissions: { ...body.permissions, metadata: "read" }, repositories: [{ id: 456 }] });
    }
    if (path.pathname === "/repos/example/support/pulls/7") {
      assert.equal(token, tokenSource);
      return Response.json({ number: 7, state: "open", draft: false,
        base: { sha: target, ref: "main", repo: { id: 456 } }, head: { sha: candidate, repo: { id: 456 } },
        title: "untrusted-private-input-excluded" });
    }
    if (path.pathname === "/repos/example/support/check-runs") {
      assert.equal(token, tokenChecks);
      checkRequests++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.name, advisoryCheckName);
      assert.equal(body.conclusion, "neutral");
      assert.equal(body.external_id, report.external_id);
      assert.equal(body.head_sha, candidate);
      // 第一次模拟服务已写入但连接断开。调用方只查原操作。
      if (checkRequests === 1) throw new Error("private-github-error");
      return Response.json({ ...receipt, head_sha: target }, { status: 201 });
    }
    assert.equal(token,readOnly);
    assert.equal(path.pathname, `/repos/example/support/commits/${candidate}/check-runs`);
    assert.equal(path.searchParams.get("app_id"), "100");
    assert.equal(path.searchParams.get("filter"), "all");
    return Response.json({ total_count: 1, check_runs: [receipt] });
  };
  const client = new GitHubClient("100", pem, registration, stub);
  const current = await client.readPullRequest(7);
  assert.equal(current.candidate_sha, candidate);
  assert.equal(current.target_ref, "refs/heads/main");
  assert.doesNotMatch(JSON.stringify(current), /untrusted-private/);
  await assert.rejects(client.createAdvisoryCheck(report), /^Error: GITHUB_REQUEST_UNCONFIRMED$/);
  assert.equal(await client.findAdvisoryCheck(report), "789");
  assert.equal(checkRequests, 1);
  await assert.rejects(client.createAdvisoryCheck(report), /GITHUB_CHECK_RECEIPT_MISMATCH/);
  assert.deepEqual(minted,["source","write","read"]);
});

test("分页只读对账定位原 Check，重复、移动和过大列表保留未知",async()=>{
  const receipt={id:801,app:{id:100},head_sha:candidate,name:advisoryCheckName,external_id:report.external_id,
    status:"completed",conclusion:"neutral",output:{title:report.title,summary:report.summary}};
  const earlier=Array.from({length:100},(_,index)=>({id:index+1,external_id:"other:"+index}));
  let scenario="late";
  const pages:number[]=[];
  const stub:typeof fetch=async(url,init)=>{
    const path=new URL(String(url));
    if(path.pathname==="/app/installations/123/access_tokens") {
      assert.deepEqual(JSON.parse(String(init?.body)),{repository_ids:[456],permissions:{checks:"read"}});
      return Response.json({token:tokenChecks,expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:{checks:"read",metadata:"read"},repositories:[{id:456}]});
    }
    assert.equal(path.origin,"https://api.github.com");
    assert.equal(path.pathname,`/repos/example/support/commits/${candidate}/check-runs`);
    assert.equal(init?.method,"GET");
    assert.equal(path.searchParams.get("check_name"),advisoryCheckName);
    assert.equal(path.searchParams.get("app_id"),"100");
    const page=Number(path.searchParams.get("page"));pages.push(page);
    if(scenario==="large")return Response.json({total_count:401,check_runs:earlier});
    const first=scenario==="ambiguous"?[{...receipt,id:800},...earlier.slice(1)]:earlier;
    if(page===1)return Response.json({total_count:101,check_runs:first});
    assert.equal(page,2);
    if(scenario==="count moved")return Response.json({total_count:102,check_runs:[receipt]});
    if(scenario==="overlap")return Response.json({total_count:101,check_runs:[earlier[99]]});
    return Response.json({total_count:101,check_runs:[scenario==="none"?{...receipt,external_id:"other"}:receipt]});
  };
  const client=new GitHubClient("100",pem,registration,stub);
  assert.equal(await client.findAdvisoryCheck(report),"801");
  assert.deepEqual(pages.splice(0),[1,2]);
  scenario="none";
  assert.equal(await client.findAdvisoryCheck(report),null);
  assert.deepEqual(pages.splice(0),[1,2]);
  for(const [next,error] of [
    ["ambiguous",/GITHUB_CHECK_LOOKUP_AMBIGUOUS/],["count moved",/GITHUB_CHECK_LOOKUP_INCOMPLETE/],
    ["overlap",/GITHUB_CHECK_LOOKUP_INCOMPLETE/],["large",/GITHUB_CHECK_LOOKUP_PAGE_LIMIT/],
  ] as const){
    scenario=next;
    await assert.rejects(client.findAdvisoryCheck(report),error);
    assert.deepEqual(pages.splice(0),next==="large"?[1]:[1,2]);
  }
});

test("Final inventory 使用只读权限，识别 GitHub 接受的 conclusion 并拒绝不同 App",async()=>{
  let appId=200;
  const client=new GitHubClient("100",pem,registration,async(url,init)=>{
    const address=new URL(String(url));
    if(address.pathname==="/app/installations/123/access_tokens"){
      assert.deepEqual(JSON.parse(String(init?.body)),{repository_ids:[456],permissions:{checks:"read"}});
      return Response.json({token:"test_final_check_read_only",expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:{checks:"read"},repositories:[{id:456}]});
    }
    assert.equal(init?.method,"GET");
    assert.equal(new Headers(init?.headers).get("authorization"),"Bearer test_final_check_read_only");
    assert.equal(address.pathname,`/repos/example/support/commits/${candidate}/check-runs`);
    assert.equal(address.searchParams.get("check_name"),protectedFinalCheckName);
    assert.equal(address.searchParams.get("app_id"),"200");
    const check_runs=["success","neutral","skipped","failure",null].map((conclusion,i)=>({id:801+i,app:{id:appId},
      head_sha:candidate,name:protectedFinalCheckName,status:conclusion===null?"queued":"completed",conclusion,
      output:{summary:"private QA note"}}));
    return Response.json({total_count:check_runs.length,check_runs});
  });
  assert.deepEqual(await client.readProtectedFinalChecks(candidate,"200"),[801,802,803,804,805].map((id,index)=>
    ({id:String(id),could_satisfy_required_check:index<3})));
  appId=100;
  await assert.rejects(client.readProtectedFinalChecks(candidate,"200"),/GITHUB_FINAL_CHECK_INVENTORY_MISMATCH/);
});

test("Final 对账只认准确操作、独立 App 和成功回执，歧义或内容冲突无法结算",async()=>{
  const operationRef="final-check:"+"e".repeat(64);
  const expected={id:981,app:{id:200},head_sha:candidate,name:protectedFinalCheckName,external_id:operationRef,
    status:"completed",conclusion:"success",output:{title:protectedFinalCheckName,summary:"Protected Final verification recorded for the exact tested commit."}};
  let rows:unknown[]=[expected];
  const client=new GitHubClient("100",pem,registration,async(url,init)=>{
    const address=new URL(String(url));
    if(address.pathname==="/app/installations/123/access_tokens"){
      assert.deepEqual(JSON.parse(String(init?.body)),{repository_ids:[456],permissions:{checks:"read"}});
      return Response.json({token:"test_reconcile_read_only",expires_at:new Date(Date.now()+300_000).toISOString(),permissions:{checks:"read"}});
    }
    assert.equal(init?.method,"GET");
    assert.equal(address.pathname,`/repos/example/support/commits/${candidate}/check-runs`);
    assert.equal(address.searchParams.get("app_id"),"200");
    assert.equal(address.searchParams.get("filter"),"all");
    return Response.json({total_count:rows.length,check_runs:rows});
  });
  const find=()=>client.findProtectedFinalCheck(candidate,"200",operationRef);
  assert.equal(await find(),"981");
  rows=[{...expected,external_id:"other"}];
  assert.equal(await find(),null);
  rows=[expected,{...expected,id:982}];
  await assert.rejects(find(),/GITHUB_FINAL_CHECK_LOOKUP_AMBIGUOUS/);
  for(const wrong of [{app:{id:100}},{conclusion:"neutral"},{head_sha:"c".repeat(40)},{output:{title:protectedFinalCheckName}}]){
    rows=[{...expected,...wrong}];
    await assert.rejects(find(),/GITHUB_FINAL_CHECK_RECEIPT_MISMATCH/);
  }
  await assert.rejects(client.findProtectedFinalCheck(candidate,"100",operationRef),/GITHUB_FINAL_CHECK_LOOKUP_SCOPE_INVALID/);
});

test("独立发布 App 只发送本机已获准的准确 Final Check，并核验回执",async()=>{
  const operationRef="final-check:"+"f".repeat(64);
  const dispatch={status:"FINAL_CHECK_DISPATCH_STARTED",dispatch_id:"11111111-1111-4111-8111-111111111111",
    operation_ref:operationRef,candidate_sha:candidate,source_app_id:"100",
    publisher:{app_id:"200",installation_id:registration.installation_id,repository_id:registration.repository_id}} as const;
  let posts=0;
  const publisher=new GitHubClient("200",pem,registration,async(url,init)=>{
    const address=new URL(String(url)),payload=JSON.parse(String(init?.body));
    assert.equal(init?.method,"POST");
    if(address.pathname==="/app/installations/123/access_tokens"){
      assert.deepEqual(payload,{repository_ids:[456],permissions:{checks:"write"}});
      return Response.json({token:"test_final_check_write_only",expires_at:new Date(Date.now()+300_000).toISOString(),permissions:{checks:"write"}});
    }
    posts++;
    assert.equal(address.pathname,"/repos/example/support/check-runs");
    assert.deepEqual(payload,{name:protectedFinalCheckName,head_sha:candidate,external_id:operationRef,status:"completed",conclusion:"success",
      output:{title:protectedFinalCheckName,summary:"Protected Final verification recorded for the exact tested commit."}});
    return Response.json({...payload,app:{id:200},id:881});
  });
  await assert.rejects(publisher.createProtectedFinalCheck({...dispatch,source_app_id:"200"}),/GITHUB_FINAL_DISPATCH_SCOPE_INVALID/);
  await assert.rejects(publisher.createProtectedFinalCheck({...dispatch,publisher:{...dispatch.publisher,repository_id:"999"}}),/GITHUB_FINAL_DISPATCH_SCOPE_INVALID/);
  assert.equal(await publisher.createProtectedFinalCheck(dispatch),"881");
  assert.equal(posts,1);
});

test("独立 Final 发布者预检使用自己的 App 私钥，核对精确仓库与最小权限",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"egap-final-publisher-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const advisory=join(dir,"advisory.private.json"),publisher=join(dir,"publisher.private.json");
  const put=(file:string,value:unknown)=>writeFile(file,JSON.stringify(value),{mode:0o600});
  await put(advisory,{app_id:"100",app_private_key_file:"advisory-key-intentionally-absent.pem",projects:[{repository:registration}]});
  await writeFile(join(dir,"fixture-publisher.pem"),pem,{mode:0o600});
  const privateConfig={schema_version:1,app_id:"200",installation_id:"321",repository_id:"456",app_private_key_file:"fixture-publisher.pem"};
  const calls:string[]=[];
  let effective:Record<string,string>={checks:"write",metadata:"read"},actualRepository=456;
  t.mock.method(globalThis,"fetch",async(url:URL,init:RequestInit)=>{
    const path=new URL(String(url)).pathname,header=new Headers(init.headers).get("authorization")!;
    calls.push(String(init.method)+" "+path);
    if(path==="/repos/example/support/installation"||path==="/app/installations/321/access_tokens"){
      assert.equal(JSON.parse(Buffer.from(header.split(".")[1]!,"base64url").toString()).iss,"200");
      if(path.endsWith("/installation"))return Response.json({id:321,app_id:200,suspended_at:null,repository_selection:"selected",permissions:effective});
      const body=JSON.parse(String(init.body));
      assert.deepEqual(body.repository_ids,[456]);
      assert.ok(JSON.stringify(body.permissions)==='{"metadata":"read"}'||JSON.stringify(body.permissions)==='{"checks":"write"}');
      return Response.json({token:"exact_publisher_check_token",expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:body.permissions,repositories:[{id:456}]});
    }
    assert.equal(path,"/repos/example/support");
    assert.equal(init.method,"GET");
    assert.equal(header,"Bearer exact_publisher_check_token");
    return Response.json({id:actualRepository,full_name:"example/support"});
  });
  const run=()=>main(["final-publisher-preflight","--config",advisory,"--publisher",publisher]);
  await put(publisher,{...privateConfig,app_id:"100"});
  await assert.rejects(run(),/GITHUB_FINAL_PUBLISHER_NOT_INDEPENDENT/);
  assert.deepEqual(calls,[]);
  await put(publisher,privateConfig);
  await run();
  assert.deepEqual(calls.splice(0),["GET /repos/example/support/installation","POST /app/installations/321/access_tokens",
    "GET /repos/example/support","POST /app/installations/321/access_tokens"]);
  effective={checks:"write",contents:"write"};
  await assert.rejects(run(),/GITHUB_FINAL_PUBLISHER_PERMISSION_TOO_BROAD/);
  assert.deepEqual(calls.splice(0),["GET /repos/example/support/installation"]);
  effective={checks:"read"};
  await assert.rejects(run(),/GITHUB_FINAL_PUBLISHER_CHECKS_WRITE_REQUIRED/);
  assert.deepEqual(calls.splice(0),["GET /repos/example/support/installation"]);
  effective={checks:"write"};actualRepository=777;
  await assert.rejects(run(),/GITHUB_PREFLIGHT_REPOSITORY_MISMATCH/);
  assert.deepEqual(calls,["GET /repos/example/support/installation","POST /app/installations/321/access_tokens","GET /repos/example/support"]);
});
