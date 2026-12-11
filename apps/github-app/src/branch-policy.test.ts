import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {test} from "node:test";
import {assessActiveFinalBranchRules,auditFinalBranchProtection} from "./branch-policy.js";
import {advisoryCheckName,GitHubClient,protectedFinalCheckName,r6EvidenceCheckName} from "./github.js";

function required(context:string,source:number|null,strict:boolean,rulesetId=42) {
  return {type:"required_status_checks",ruleset_id:rulesetId,parameters:{strict_required_status_checks_policy:strict,
    required_status_checks:[{context,integration_id:source}]}};
}

test("策略预检要求准确的 Final 名称与发布者，识别误选 advisory、冲突 App 与宽松旧版本检查",()=>{
  const eligible=required(protectedFinalCheckName,100,true);
  const mode="PULL_REQUEST_TEST_MERGE";
  const result=assessActiveFinalBranchRules([eligible,{type:"pull_request"}],"100",mode);
  assert.equal(result.status,"GITHUB_FINAL_REQUIRED_CHECK_OBSERVED");
  assert.equal(result.check_published,false);assert.equal(result.release_authorized,false);
  assert.equal(result.bypass_actors,"NOT_AUDITED");assert.equal(result.classic_branch_protection,"NOT_AUDITED");
  assert.deepEqual(assessActiveFinalBranchRules([],"100",mode).issues,["FINAL_REQUIRED_CHECK_NOT_OBSERVED"]);
  for(const advisory of [advisoryCheckName,r6EvidenceCheckName])
    assert.deepEqual(assessActiveFinalBranchRules([eligible,required(advisory,100,true)],"100",mode).issues,
      ["ADVISORY_SELECTED_AS_REQUIRED"]);
  for(const unexpected of [null,-1,101])assert.deepEqual(assessActiveFinalBranchRules([
    eligible,required(protectedFinalCheckName,unexpected,true,43)],"100",mode).issues,["FINAL_CHECK_APP_SOURCE_MISMATCH"]);
  assert.deepEqual(assessActiveFinalBranchRules([required(protectedFinalCheckName,100,false)],"100",mode).issues,
    ["FINAL_STATUS_CHECK_NOT_STRICT"]);
  assert.throws(()=>assessActiveFinalBranchRules([{type:"required_status_checks",parameters:{}}],"100",mode),/GITHUB_BRANCH_REQUIRED_CHECKS_INVALID/);
});

test("保护审计区分被隐藏、真实可见和跨规则集漂移，只使用已有只读授权",async()=>{
  const key=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
  const registration={installation_id:"123",repository_id:"456",owner:"example",name:"support"};
  const final=required(protectedFinalCheckName,200,true),target="refs/heads/release/next";
  let actors:unknown=undefined,classic=true,moved=false,scans=0;
  let detailRule=final;
  const rights:unknown[]=[];
  const client=new GitHubClient("100",key,registration,async(url,init)=>{
    const resource=new URL(String(url));
    assert.equal(resource.origin,"https://api.github.com");
    if(resource.pathname==="/app/installations/123/access_tokens"){
      const request=JSON.parse(String(init?.body));
      assert.deepEqual(request.repository_ids,[456]);
      rights.push(request.permissions);
      const access=request.permissions.administration==="read"?"classic":"rules";
      return Response.json({token:"test_only_read_scope_"+access,expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:request.permissions,repositories:[{id:456}]});
    }
    assert.equal(init?.method,"GET");
    const headers=new Headers(init?.headers);
    if(resource.pathname==="/repos/example/support/branches/release%2Fnext/protection"){
      assert.equal(headers.get("authorization"),"Bearer test_only_read_scope_classic");
      return classic?Response.json({enforce_admins:{enabled:true},required_status_checks:null}):new Response(null,{status:404});
    }
    assert.equal(headers.get("authorization"),"Bearer test_only_read_scope_rules");
    if(resource.pathname==="/repos/example/support")return Response.json({id:456});
    if(resource.pathname==="/repos/example/support/rulesets/42"){
      assert.equal(resource.searchParams.get("includes_parents"),"true");
      return Response.json({id:42,target:"branch",enforcement:"active",rules:[detailRule],...(actors===undefined?{}:{bypass_actors:actors})});
    }
    assert.equal(resource.pathname,"/repos/example/support/rules/branches/release%2Fnext");
    scans++;
    return Response.json([moved&&scans%2===0?{...final,ruleset_id:43}:final,{type:"pull_request"}]);
  });
  const audit=()=>auditFinalBranchProtection(client,target,"200","PULL_REQUEST_TEST_MERGE");
  assert.deepEqual((await audit()).issues,["BYPASS_ACTORS_NOT_VISIBLE"]);
  assert.deepEqual(rights,[{metadata:"read"},{administration:"read"}]);
  actors=[];
  assert.equal((await audit()).status,"GITHUB_FINAL_PROTECTION_OBSERVED");
  actors=[{actor_id:1199,actor_type:"Team",bypass_mode:"pull_request"}];
  classic=false;
  const gaps=await audit();
  assert.deepEqual(gaps.issues,["BYPASS_ACTORS_PRESENT","CLASSIC_PROTECTION_NOT_VISIBLE"]);
  assert.doesNotMatch(JSON.stringify(gaps),/1199/);
  assert.equal(gaps.release_authorized,false);
  detailRule=required(protectedFinalCheckName,201,true);
  assert.ok((await audit()).issues.includes("RULESET_DETAILS_MISMATCH"));
  moved=true;
  await assert.rejects(audit(),/GITHUB_FINAL_BRANCH_PROTECTION_MOVED/);
});

test("队列规则绑定 MERGE_GROUP，普通 PR 测试合并门禁识别当前分支选用队列",()=>{
  const rules=[required(protectedFinalCheckName,100,false),{type:"merge_queue"}];
  assert.deepEqual(assessActiveFinalBranchRules(rules,"100","MERGE_GROUP").issues,[]);
  assert.deepEqual(assessActiveFinalBranchRules(rules.slice(0,1),"100","MERGE_GROUP").issues,
    ["FINAL_TARGET_MODE_DIFFERS_FROM_ACTIVE_RULES"]);
  assert.deepEqual(assessActiveFinalBranchRules(rules,"100","PULL_REQUEST_TEST_MERGE").issues,
    ["FINAL_TARGET_MODE_DIFFERS_FROM_ACTIVE_RULES","FINAL_STATUS_CHECK_NOT_STRICT"]);
});

test("按精确仓库的 Metadata 权限翻页读取，拒绝越界仓库、重复页和临时队列分支",async()=>{
  const pem=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
  const clientRegistration={installation_id:"123",repository_id:"456",owner:"example",name:"support"};
  const firstPage=Array.from({length:100},(_,index)=>({type:"creation",ruleset_id:index+1}));
  const final=required(protectedFinalCheckName,100,true,101);
  let wrongRepo=false,repeatFirstPage=false;
  const paths:string[]=[];
  const request:typeof fetch=async(url,init)=>{
    const resource=new URL(String(url));paths.push(resource.pathname);
    if(resource.pathname==="/app/installations/123/access_tokens"){
      assert.equal(init?.method,"POST");
      assert.deepEqual(JSON.parse(String(init?.body)),{repository_ids:[456],permissions:{metadata:"read"}});
      return Response.json({token:"test_metadata_only_token",expires_at:new Date(Date.now()+300_000).toISOString(),
        permissions:{metadata:"read"},repositories:[{id:456}]});
    }
    assert.equal(init?.method,"GET");
    assert.equal(new Headers(init?.headers).get("authorization"),"Bearer test_metadata_only_token");
    if(resource.pathname==="/repos/example/support")return Response.json({id:wrongRepo?999:456});
    assert.equal(resource.pathname,"/repos/example/support/rules/branches/release%2Fnext");
    assert.equal(resource.searchParams.get("per_page"),"100");
    return Response.json(resource.searchParams.get("page")==="1"||repeatFirstPage?firstPage:[final]);
  };
  const client=new GitHubClient("100",pem,clientRegistration,request);
  const rules=await client.readActiveBranchRules("refs/heads/release/next");
  assert.equal(rules.length,101);assert.deepEqual(assessActiveFinalBranchRules(rules,"100","PULL_REQUEST_TEST_MERGE").issues,[]);
  repeatFirstPage=true;await assert.rejects(client.readActiveBranchRules("refs/heads/release/next"),/GITHUB_BRANCH_RULES_PAGINATION_INCOMPLETE/);
  wrongRepo=true;await assert.rejects(client.readActiveBranchRules("refs/heads/release/next"),/GITHUB_BRANCH_POLICY_REPOSITORY_MISMATCH/);
  const requestCount=paths.length;
  await assert.rejects(client.readActiveBranchRules("refs/heads/gh-readonly-queue/main/invalid"),/GITHUB_FINAL_TARGET_REF_INVALID/);
  assert.equal(paths.length,requestCount);
});
