import assert from "node:assert/strict";
import {generateKeyPairSync,randomUUID,sign} from "node:crypto";
import {setTimeout} from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import {evaluateProtectedFinal,type FinalAssertionReceipt,type FinalCandidateScope,type FinalEvidenceKey,
  type FinalEvidenceReader,type FinalReadSnapshot,type ProtectedAcceptanceProfile} from "./protected-final.js";
import {ProtectedFinalAuthorityWriter,ProtectedFinalStore} from "./protected-final-store.js";
import {finalReleaseSigningBytes,ProtectedFinalReleaseApprovals,type FinalReleaseAuthorization} from "./protected-final-release.js";
import {canonical,digest,sha} from "./types.js";

const now=new Date("2026-12-09T01:02:00.000Z");
const raw=(ref:string)=>Buffer.from("independent observer retained fixture "+ref);
function fixture(instant=now,runId="run-a") {
  const profile:ProtectedAcceptanceProfile={schema_version:1,profile_ref:"qa:release",publisher_ref:"qa:separate-runner",
    valid_from:new Date(instant.getTime()-120_000).toISOString(),expires_at:new Date(instant.getTime()+3600_000).toISOString(),
    authority:"INDEPENDENT_PROTECTED_RELEASE",
    required:[{obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT",assertion_ref:"qa:transition",oracle_sha256:"3".repeat(64),
      runner_sha256:"4".repeat(64),slots:[{slot_ref:"qa:repeat-1",seed_ref:"seed:1"},{slot_ref:"qa:repeat-2",seed_ref:"seed:2"}]}]};
  const scope:FinalCandidateScope={tenant_id:"tenant-a",project_id:"service-a",run_id:runId,candidate_epoch:1,
    baseline_commit:"1".repeat(40),candidate_commit:"2".repeat(40),candidate_tree:"3".repeat(40),
    release_manifest_sha256:"1".repeat(64),contract_bundle_sha256:"2".repeat(64),acceptance_profile_sha256:digest(profile)};
  const key=generateKeyPairSync("ed25519");
  const signer:FinalEvidenceKey={key_id:"qa-key",issuer_ref:profile.publisher_ref,tenant_id:scope.tenant_id,project_id:scope.project_id,
    active:true,profile_sha256:digest(profile),public_key:key.publicKey};
  function receipt(slot:number,fields:Partial<FinalAssertionReceipt>={}) {
    const requirement=profile.required[0]!;
    const data:FinalAssertionReceipt={schema_version:1,kind:"SIGNED_FINAL_ASSERTION",scope_sha256:digest(scope),
      issuer_ref:signer.issuer_ref,obligation_ref:requirement.obligation_ref,assertion_ref:requirement.assertion_ref,
      oracle_sha256:requirement.oracle_sha256,runner_sha256:requirement.runner_sha256,slot_ref:"qa:repeat-"+slot,seed_ref:"seed:"+slot,
      observation_at:new Date(instant.getTime()-60_000).toISOString(),operation_ref:"op:"+slot,attempt_ref:"attempt:"+slot,
      environment_generation_ref:"env:"+slot,evidence_ref:"observation:"+slot,evidence_sha256:sha(raw("observation:"+slot).toString()),
      purpose:"FINAL_MANDATORY",execution_status:"COMPLETED",assertion_status:"PASS",attribution:"NONE",...fields};
    return {receipt:data,key_id:signer.key_id,signature:sign(null,Buffer.from(canonical(data)),key.privateKey).toString("base64url")};
  }
  const snapshot:FinalReadSnapshot={subject:scope,profile,profile_status:"CURRENT_APPROVED",receipts:[receipt(1),receipt(2)],interruptions:[]};
  const reads:string[]=[];
  const store:FinalEvidenceReader={async read(subject,ref) {
    assert.deepEqual(subject,scope);reads.push(ref);
    return raw(ref);
  }};
  return {snapshot,receipt,profile,scope,signer,store,reads};
}

test("当前候选的强制槽都有签名与原件才符合 Final，再单独判断发布",async()=>{
  const f=fixture(),result=await evaluateProtectedFinal(f.snapshot,[f.signer],f.store,now);
  assert.equal(result.status,"ELIGIBLE");
  assert.equal(result.final_eligible,true);
  assert.equal(result.release_authorized,false);
  assert.deepEqual(f.reads,["observation:1","observation:2"]);
  assert.deepEqual(result.verified.map(item=>item.slot_ref),["qa:repeat-1","qa:repeat-2"]);
  const absent=await evaluateProtectedFinal({...f.snapshot,receipts:[f.receipt(1)]},[f.signer],f.store,now);
  assert.equal(absent.status,"INCOMPLETE");
  assert.deepEqual(absent.issues.map(issue=>issue.code),["FINAL_ASSERTION_MISSING"]);
});

test("执行未知优先于断言，候选失败和归因缺失各有出口",async()=>{
  const f=fixture();
  const unsettled=await evaluateProtectedFinal({...f.snapshot,receipts:[
    f.receipt(1,{execution_status:"UNKNOWN"}),f.receipt(2,{attribution:"UNKNOWN"})]},[f.signer],f.store,now);
  assert.equal(unsettled.status,"INCOMPLETE");
  assert.deepEqual(unsettled.issues.map(issue=>issue.code),["FINAL_EXECUTION_UNSETTLED","FINAL_ASSERTION_UNRESOLVED"]);
  assert.deepEqual(f.reads,["observation:2"]);
  const failed=await evaluateProtectedFinal({...f.snapshot,receipts:[
    f.receipt(1,{assertion_status:"FAIL",attribution:"CANDIDATE_DEFECT"}),f.receipt(2)]},[f.signer],f.store,now);
  assert.equal(failed.status,"BLOCKED");
  assert.equal(failed.issues[0]?.code,"FINAL_CANDIDATE_ASSERTION_FAILED");
});

test("过期、撤销或本地校准策略无法让门禁读取原件",async()=>{
  const f=fixture();
  const calibration={...f.profile,authority:"LOCAL_CALIBRATION"} as const;
  const states:Array<[FinalReadSnapshot,Date]>=[
    [{...f.snapshot,profile_status:"REVOKED"},now],
    [{...f.snapshot,profile:calibration,subject:{...f.scope,acceptance_profile_sha256:digest(calibration)}},now],
    [f.snapshot,new Date(f.profile.expires_at)],
  ];
  for(const [input,time] of states){
    const result=await evaluateProtectedFinal(input,[f.signer],f.store,time);
    assert.equal(result.status,"BLOCKED");
    assert.equal(result.issues[0]?.code,"FINAL_PROTECTED_PROFILE_UNAVAILABLE");
  }
  assert.deepEqual(f.reads,[]);
});

test("当前候选、规则端签名、重复运行身份分别核验",async()=>{
  const f=fixture(),signed=f.receipt(1);
  const changedEpoch=await evaluateProtectedFinal({...f.snapshot,subject:{...f.scope,candidate_epoch:2}},[f.signer],f.store,now);
  assert.equal(changedEpoch.status,"BLOCKED");
  assert.ok(changedEpoch.issues.every(issue=>issue.code==="FINAL_ASSERTION_SCOPE_MISMATCH"));
  signed.receipt.assertion_status="FAIL";
  const tampered=await evaluateProtectedFinal({...f.snapshot,receipts:[signed,f.receipt(2)]},[f.signer],f.store,now);
  assert.equal(tampered.issues[0]?.code,"FINAL_ASSERTION_SIGNATURE_INVALID");
  const wrongProject=await evaluateProtectedFinal(f.snapshot,[{...f.signer,project_id:"other-project"}],f.store,now);
  assert.ok(wrongProject.issues.every(issue=>issue.code==="FINAL_ASSERTION_SIGNATURE_INVALID"));
  for(const repeated of [{operation_ref:"op:1"},{attempt_ref:"attempt:1"},{environment_generation_ref:"env:1"},
    {evidence_sha256:signed.receipt.evidence_sha256}]){
    const evaluated=await evaluateProtectedFinal({...f.snapshot,receipts:[f.receipt(1),f.receipt(2,repeated)]},[f.signer],f.store,now);
    assert.equal(evaluated.issues[0]?.code,"FINAL_REPETITION_REUSED");
  }
  const ambiguous=await evaluateProtectedFinal({...f.snapshot,receipts:[f.receipt(1),f.receipt(1),f.receipt(2)]},[f.signer],f.store,now);
  assert.equal(ambiguous.issues[0]?.code,"FINAL_ASSERTION_AMBIGUOUS");
});

test("原件暂不可读可重查，哈希不符和阻断 Finding 则需要解决",async()=>{
  const f=fixture();
  const missing=await evaluateProtectedFinal(f.snapshot,[f.signer],{async read(){throw new Error("not available");}},now);
  assert.equal(missing.status,"INCOMPLETE");
  assert.ok(missing.issues.every(issue=>issue.code==="FINAL_ORIGINAL_UNAVAILABLE"));
  const tampered=await evaluateProtectedFinal(f.snapshot,[f.signer],{async read(){return Buffer.from("different");}},now);
  assert.equal(tampered.status,"BLOCKED");
  assert.ok(tampered.issues.every(issue=>issue.code==="FINAL_ORIGINAL_DIGEST_MISMATCH"));
  const finding=await evaluateProtectedFinal({...f.snapshot,interruptions:[
    {subject_ref:"finding:a",kind:"BLOCKING_FINDING"},{subject_ref:"source:a",kind:"UNKNOWN_EFFECT"},
    {subject_ref:"env:a",kind:"CLEANUP_PENDING"}]},[f.signer],f.store,now);
  assert.equal(finding.status,"BLOCKED");
  assert.deepEqual(finding.issues.map(issue=>issue.code),["BLOCKING_FINDING","UNKNOWN_EFFECT","CLEANUP_PENDING"]);
});

const authorityDatabase=process.env.EGAP_FINAL_ROLE_TEST_DATABASE_URL;
test("实际 PostgreSQL 权限允许独立写入与裁决，拒绝跨角色篡改",{
  skip:!authorityDatabase,timeout:20000,
},async()=>{
  const admin=new pg.Pool({connectionString:authorityDatabase,max:2,connectionTimeoutMillis:3000});
  const adminStore=new ProtectedFinalStore(authorityDatabase!);
  const suffix=randomUUID().replaceAll("-",""),password=randomUUID().replaceAll("-","");
  const roles={registry_writer:"test_reg_"+suffix,qa_original_writer:"test_qa_"+suffix,evaluator:"test_eval_"+suffix};
  const names=Object.values(roles);
  const login=(name:string)=>{
    const url=new URL(authorityDatabase!);
    url.username=name;
    url.password=password;
    return url.toString();
  };
  const registry=new pg.Pool({connectionString:login(roles.registry_writer),max:1,connectionTimeoutMillis:3000});
  const qa=new pg.Pool({connectionString:login(roles.qa_original_writer),max:1,connectionTimeoutMillis:3000});
  const registryWriter=new ProtectedFinalAuthorityWriter(login(roles.registry_writer));
  const qaWriter=new ProtectedFinalAuthorityWriter(login(roles.qa_original_writer));
  const evalStore=new ProtectedFinalStore(login(roles.evaluator));
  const evalSql=new pg.Pool({connectionString:login(roles.evaluator),max:1,connectionTimeoutMillis:3000});
  const f=fixture(new Date(),"isolated-"+suffix);
  const key={tenant_id:f.scope.tenant_id,project_id:f.scope.project_id,run_id:f.scope.run_id};
  const selector=[key.tenant_id,key.project_id,key.run_id],scopeHash=digest(f.scope);
  const {public_key:publicKey,...issuer}=f.signer;
  const snapshot={review:f.snapshot,issuer_keys:[{...issuer,public_key_pem:publicKey.export({type:"spki",format:"pem"})}]};
  const created:string[]=[];
  try{
    for(const name of names){
      // 所有角色及密码由本次测试生成。使用单独登录连接，验证真实有效权限。
      await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
      created.push(name);
    }
    await assert.rejects(adminStore.migrate({...roles,evaluator:roles.registry_writer}),/FINAL_DATABASE_ROLES_INVALID/);
    await adminStore.migrate(roles);
    await adminStore.migrate(roles);
    const published=await Promise.all([registryWriter.registerSnapshot(snapshot,"0"),registryWriter.registerSnapshot(snapshot,"0")]);
    assert.deepEqual(published.map(result=>result.status).sort(),["FINAL_REGISTRY_ALREADY_REGISTERED","FINAL_REGISTRY_REGISTERED"]);
    assert.ok(published.every(row=>row.revision==="1"&&row.snapshot_sha256===digest(snapshot)));
    await assert.rejects(qaWriter.registerSnapshot(snapshot,"0"),{code:"42501"});
    for(const {receipt} of f.snapshot.receipts){
      const original=raw(receipt.evidence_ref);
      await assert.rejects(qaWriter.addOriginal(f.scope,receipt.evidence_ref,receipt.evidence_sha256,Buffer.from("different")),
        /FINAL_ORIGINAL_DIGEST_MISMATCH/);
      await assert.rejects(registryWriter.addOriginal(f.scope,receipt.evidence_ref,receipt.evidence_sha256,original),{code:"42501"});
      assert.equal((await qaWriter.addOriginal(f.scope,receipt.evidence_ref,receipt.evidence_sha256,original)).status,"FINAL_ORIGINAL_RECORDED");
      assert.equal((await qaWriter.addOriginal(f.scope,receipt.evidence_ref,receipt.evidence_sha256,original)).status,"FINAL_ORIGINAL_ALREADY_INDEXED");
    }
    await evalStore.assertEvaluatorRole(roles.evaluator);
    await assert.rejects(adminStore.assertEvaluatorRole(roles.evaluator),/FINAL_DATABASE_EVALUATOR_ROLE_UNSAFE/);
    const eligible=await evalStore.evaluate(key);
    assert.equal(eligible.status,"ELIGIBLE");
    const inspected=await evalStore.receiptFreshness(f.scope,eligible.decision_ref);
    assert.equal(inspected.status,"REGISTRY_RECEIPT_CURRENT");
    assert.equal(inspected.release_authorized,false);
    assert.equal((await evalStore.verifyPublicationOriginals(f.scope,eligible.decision_ref)).status,"FINAL_ORIGINALS_VERIFIED");
    assert.equal((await evalStore.receiptFreshness({...f.scope,candidate_epoch:2},eligible.decision_ref)).status,
      "REGISTRY_RECEIPT_SUPERSEDED");
    const priorVersion="protected-final.v1",snapshotHash=digest(snapshot);
    const {decision}=(await admin.query<{decision:unknown}>("SELECT decision FROM protected_final.decisions WHERE decision_ref=$1",
      [eligible.decision_ref])).rows[0]!;
    const priorRef="final:"+digest({key:selector,revision:"1",snapshotHash,version:priorVersion,decision});
    await admin.query("INSERT INTO protected_final.decisions(decision_ref,tenant_id,project_id,run_id,registry_revision,snapshot_sha256,gate_version,decision) "+
      "VALUES($1,$2,$3,$4,1,$5,$6,$7)",[priorRef,...selector,snapshotHash,priorVersion,decision]);
    const historical=await evalStore.receiptFreshness(f.scope,priorRef);
    assert.equal(historical.status,"REGISTRY_GATE_SUPERSEDED");
    assert.equal(historical.recorded_status,"ELIGIBLE");
    // 原件保留期由独立 QA 管理。已有 ELIGIBLE 仍是历史事实，来源缺失时不可用于当前发布预检。
    const removed=f.snapshot.receipts[0]!.receipt;
    await admin.query("DELETE FROM protected_final.originals WHERE scope_sha256=$1 AND evidence_ref=$2 AND evidence_sha256=$3",
      [scopeHash,removed.evidence_ref,removed.evidence_sha256]);
    assert.equal((await evalStore.receiptFreshness(f.scope,eligible.decision_ref)).status,"REGISTRY_ORIGINALS_UNAVAILABLE");
    assert.equal((await evalStore.verifyPublicationOriginals(f.scope,eligible.decision_ref)).status,
      "FINAL_ORIGINALS_RECEIPT_NOT_CURRENT");
    await qa.query("INSERT INTO protected_final.originals VALUES($1,$2,$3,$4)",
      [scopeHash,removed.evidence_ref,removed.evidence_sha256,raw(removed.evidence_ref)]);
    assert.equal((await evalStore.receiptFreshness(f.scope,eligible.decision_ref)).status,"REGISTRY_RECEIPT_CURRENT");
    for(const [client,query] of [
      [qa,"SELECT snapshot FROM protected_final.registry"],
      [registry,"SELECT bytes FROM protected_final.originals"],
      [evalSql,"UPDATE protected_final.registry SET snapshot='{}'"],
      [evalSql,"UPDATE protected_final.originals SET bytes=''"],
      [qa,"UPDATE protected_final.originals SET bytes=''"],
      [evalSql,"UPDATE protected_final.decisions SET decision='{}'"],
      [evalSql,"DELETE FROM protected_final.decisions"],
      [evalSql,"INSERT INTO protected_final.decisions (recorded_at) VALUES (now())"],
    ] as const)await assert.rejects(client.query(query),{code:"42501"});
    // 即使角色配置名准确，继承的越权仍使 evaluate v2 的连接自检失败。
    await admin.query(`GRANT ${roles.registry_writer} TO ${roles.evaluator}`);
    await assert.rejects(evalStore.assertEvaluatorRole(roles.evaluator),/FINAL_DATABASE_EVALUATOR_ROLE_UNSAFE/);
    await assert.rejects(adminStore.migrate(roles),/FINAL_DATABASE_ROLES_NOT_INDEPENDENT/);
    await admin.query(`REVOKE ${roles.registry_writer} FROM ${roles.evaluator}`);
    await evalStore.assertEvaluatorRole(roles.evaluator);
    const revoked={...snapshot,review:{...f.snapshot,profile_status:"REVOKED" as const}};
    await assert.rejects(registry.query("UPDATE protected_final.registry SET snapshot=$4 WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",
      [...selector,revoked]),/FINAL_REGISTRY_REVISION_MUST_ADVANCE/);
    await assert.rejects(registryWriter.registerSnapshot(revoked,"0"),/FINAL_REGISTRY_REVISION_CONFLICT/);
    assert.equal((await registryWriter.registerSnapshot(revoked,"1")).revision,"2");
    assert.equal((await registryWriter.registerSnapshot(revoked,"1")).status,"FINAL_REGISTRY_ALREADY_REGISTERED");
    await assert.rejects(registry.query("UPDATE protected_final.registry SET revision=1,snapshot=$4 WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",
      [...selector,snapshot]),/FINAL_REGISTRY_REVISION_MUST_ADVANCE/);
    assert.equal((await evalStore.receiptFreshness(f.scope,eligible.decision_ref)).status,"REGISTRY_RECEIPT_SUPERSEDED");
    assert.equal((await evalStore.verifyPublicationOriginals(f.scope,eligible.decision_ref)).receipt_status,
      "REGISTRY_RECEIPT_SUPERSEDED");
    assert.equal((await evalStore.evaluate(key)).status,"BLOCKED");
  }finally{
    await Promise.all([registry.end(),qa.end(),evalSql.end(),evalStore.close(),adminStore.close(),registryWriter.close(),qaWriter.close()]);
    try{
      const installed=(await admin.query("SELECT to_regclass('protected_final.registry') IS NOT NULL AS present")).rows[0]!.present;
      if(installed){
        await admin.query("DELETE FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",selector);
        await admin.query("DELETE FROM protected_final.registry WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",selector);
        await admin.query("DELETE FROM protected_final.originals WHERE scope_sha256=$1",[scopeHash]);
      }
      if(created.length){
        await admin.query(`DROP OWNED BY ${created.join(",")}`);
        await admin.query(`DROP ROLE ${created.join(",")}`);
      }
    }finally{await admin.end();}
  }
});

const database=process.env.EGAP_VERIFY_TEST_DATABASE_URL;
test("签名 Final 授权锁定候选和原裁决，预约后撤回立即阻断，等锁期间到期时拒绝",
  {skip:!database,timeout:18_000},async t=>{
    const sql=new pg.Pool({connectionString:database,max:5,connectionTimeoutMillis:3000});
    const final=new ProtectedFinalStore(database!);
    const f=fixture(new Date(),"release-"+randomUUID());
    f.scope.github_target={kind:"GITHUB_MERGE_GROUP",app_id:"21",final_check_app_id:"31",installation_id:"11",repository_id:"22",
      delivery_id:randomUUID(),target_ref:"refs/heads/main",head_ref:"refs/heads/gh-readonly-queue/main/pr-1-fixture"};
    const scope=f.scope,scopeSha=digest(scope),subject=[scope.tenant_id,scope.project_id,scope.run_id];
    const {public_key,...issuer}=f.signer;
    const key=generateKeyPairSync("ed25519");
    const review={...f.snapshot,receipts:[f.receipt(1),f.receipt(2)]};
    const snapshot={review,issuer_keys:[{...issuer,public_key_pem:public_key.export({type:"spki",format:"pem"})}]};
    let active=true;
    const release=new ProtectedFinalReleaseApprovals(database!,final,()=>active?[
      {key_id:"release-owner",reviewer_ref:"owner:release",tenant_id:scope.tenant_id,project_id:scope.project_id,public_key:key.publicKey}]:[]);
    const ids=[randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID()];
    t.after(async()=>{
      await release.close();await final.close();
      try {
        await sql.query(`DELETE FROM protected_final_release.check_dispatch_observations o USING protected_final_release.check_dispatches d,
          protected_final_release.prepared_checks p WHERE o.dispatch_id=d.dispatch_id AND d.operation_ref=p.operation_ref AND p.approval_id=ANY($1::uuid[])`,[ids]);
        await sql.query(`DELETE FROM protected_final_release.check_dispatches d USING protected_final_release.prepared_checks p
          WHERE d.operation_ref=p.operation_ref AND p.approval_id=ANY($1::uuid[])`,[ids]);
        await sql.query("DELETE FROM protected_final_release.prepared_checks WHERE approval_id=ANY($1::uuid[])",[ids]);
        await sql.query("DELETE FROM protected_final_release.approvals WHERE approval_id=ANY($1::uuid[])",[ids]);
        await sql.query("DELETE FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",subject);
        await sql.query("DELETE FROM protected_final.registry WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",subject);
        await sql.query("DELETE FROM protected_final.originals WHERE scope_sha256=$1",[scopeSha]);
      } finally {await sql.end();}
    });
    await final.migrate();await release.migrate();
    await sql.query("INSERT INTO protected_final.registry(tenant_id,project_id,run_id,revision,snapshot) VALUES($1,$2,$3,1,$4)",
      [...subject,snapshot]);
    for(const {receipt} of review.receipts)
      await sql.query("INSERT INTO protected_final.originals VALUES($1,$2,$3,$4)",
        [scopeSha,receipt.evidence_ref,receipt.evidence_sha256,raw(receipt.evidence_ref)]);
    const decision=await final.evaluate(scope);
    assert.equal(decision.status,"ELIGIBLE");
    const signed=(authorization:FinalReleaseAuthorization)=>({authorization,key_id:"release-owner",
      signature:sign(null,finalReleaseSigningBytes(authorization),key.privateKey).toString("base64url")});
    const identity={schema_version:1,purpose:"PUBLISH_PROTECTED_FINAL_CHECK",scope_sha256:scopeSha,reviewer_ref:"owner:release",
      decision_ref:decision.decision_ref} as const;
    const current=(await sql.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0]!.now.getTime();
    const authorization=signed({...identity,approval_id:ids[0]!,action:"APPROVE",issued_at:new Date(current-1000).toISOString(),
      expires_at:new Date(current+30_000).toISOString()});
    const conflicting={...authorization,authorization:{...authorization.authorization,decision_ref:"final:"+"3".repeat(64)}};
    await assert.rejects(release.register(scope,conflicting),/FINAL_RELEASE_APPROVAL_SIGNATURE_INVALID/);
    await assert.rejects(release.register({...scope,candidate_epoch:2},authorization),/FINAL_RELEASE_APPROVAL_SCOPE_INVALID/);
    const registered=await release.register(scope,authorization);
    assert.deepEqual(await release.register(scope,authorization),registered);
    const publisher={app_id:"31",installation_id:"51",repository_id:"22"};
    const prepare=()=>release.prepareCheck(scope,ids[0]!,decision.decision_ref,publisher);
    const inspect=()=>release.inspectPreparedCheck(scope,ids[0]!,decision.decision_ref);
    await assert.rejects(prepare(),/FINAL_RELEASE_RESERVATION_REQUIRED/);
    await assert.rejects(inspect(),/FINAL_RELEASE_PUBLICATION_PREPARATION_NOT_FOUND/);
    const [left,right]=await Promise.all(ids.slice(0,2).map(()=>release.reserve(scope,ids[0]!,decision.decision_ref)));
    assert.deepEqual(left,right);
    assert.equal(left!.status,"FINAL_CHECK_RESERVED_FOR_REVALIDATION");
    assert.equal(left!.release_authorized,false);
    const preparations=await Promise.all([prepare(),prepare()]);
    assert.deepEqual(preparations.map(record=>record.replayed).sort(),[false,true]);
    assert.equal(preparations[0].operation_ref,preparations[1].operation_ref);
    assert.equal(preparations[0].prepared_at,preparations[1].prepared_at);
    assert.equal(preparations[0].check_published,false);
    const staged=await inspect();
    assert.equal(staged.status,"FINAL_CHECK_PREPARED_FOR_REVALIDATION");
    assert.equal(staged.operation_ref,preparations[0].operation_ref);
    assert.equal(staged.prepared_at,preparations[0].prepared_at);
    await assert.rejects(release.inspectPreparedCheck({...scope,candidate_epoch:2},ids[0]!,decision.decision_ref),
      /FINAL_RELEASE_APPROVAL_MISMATCH/);
    await assert.rejects(release.inspectPreparedCheck(scope,ids[0]!,"final:"+"3".repeat(64)),
      /FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT/);
    await assert.rejects(release.prepareCheck(scope,ids[0]!,decision.decision_ref,{...publisher,installation_id:"52"}),
      /FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT/);

    const revocation=signed({...identity,approval_id:ids[0]!,action:"REVOKE",issued_at:new Date(current-500).toISOString()});
    const revoked=await release.revoke(scope,revocation);
    assert.equal(revoked.previously_reserved,true);
    assert.deepEqual(revoked,await release.revoke(scope,revocation));
    await assert.rejects(release.reserve(scope,ids[0]!,decision.decision_ref),/FINAL_RELEASE_APPROVAL_INACTIVE/);
    await assert.rejects(prepare(),/FINAL_RELEASE_APPROVAL_INACTIVE/);
    const withdrawn=(await sql.query(`SELECT p.operation_ref FROM protected_final_release.prepared_checks p
      JOIN protected_final_release.approvals a USING(approval_id) WHERE p.approval_id=$1 AND a.revoked_at IS NOT NULL`,
      [ids[0]])).rows;
    assert.deepEqual(withdrawn,[{operation_ref:preparations[0].operation_ref}]);
    assert.equal((await sql.query("SELECT reserved_at, revoked_at FROM protected_final_release.approvals WHERE approval_id=$1",[ids[0]])).rowCount,1);
    const history=await inspect();
    assert.equal(history.status,"FINAL_CHECK_PREPARATION_WITHDRAWN");
    assert.equal(history.operation_ref,staged.operation_ref);
    assert.equal(history.revoked_at,revoked.revoked_at);
    assert.equal(history.check_published,false);
    assert.equal(history.release_authorized,false);
    assert.equal(history.dispatch,null);
    await assert.rejects(release.beginPreparedCheck(scope,ids[0]!,decision.decision_ref,publisher,history.operation_ref),
      /FINAL_RELEASE_APPROVAL_INACTIVE/);

    const later=(await sql.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0]!.now.getTime();
    const expires=new Date(later+1_500);
    const short=signed({...identity,approval_id:ids[1]!,action:"APPROVE",issued_at:new Date(later-500).toISOString(),expires_at:expires.toISOString()});
    await release.register(scope,short);
    // 一个批准在同一窗口内完成准备，另一个等锁到过期，用同一次时钟推进核验两种状态。
    const expiresPrepared=signed({...short.authorization,approval_id:ids[3]!});
    await release.register(scope,expiresPrepared);
    await release.reserve(scope,ids[3]!,decision.decision_ref);
    const shortPreparation=await release.prepareCheck(scope,ids[3]!,decision.decision_ref,publisher);
    const blocker=await sql.connect();
    let pending:Promise<unknown>|undefined;
    try{
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM protected_final_release.approvals WHERE approval_id=$1 FOR UPDATE",[ids[1]]);
      pending=assert.rejects(release.reserve(scope,ids[1]!,decision.decision_ref),/FINAL_RELEASE_APPROVAL_INACTIVE/);
      await setTimeout(1_550);
      await blocker.query("COMMIT");
      await pending;
    } finally {await blocker.query("ROLLBACK");blocker.release();await pending;}
    const expired=await release.inspectPreparedCheck(scope,ids[3]!,decision.decision_ref);
    assert.equal(expired.status,"FINAL_CHECK_PREPARATION_EXPIRED");
    assert.equal(expired.operation_ref,shortPreparation.operation_ref);
    assert.equal(expired.release_authorized,false);
    await assert.rejects(release.beginPreparedCheck(scope,ids[3]!,decision.decision_ref,publisher,expired.operation_ref),
      /FINAL_RELEASE_APPROVAL_INACTIVE/);

    // 另一个批准在撤回前进入派发，两个并发请求也只能获得一次发送资格。撤回后依然可对原动作记账。
    const startedId=ids[4]!;
    await release.register(scope,signed({...authorization.authorization,approval_id:startedId}));
    await release.reserve(scope,startedId,decision.decision_ref);
    const pendingCheck=await release.prepareCheck(scope,startedId,decision.decision_ref,publisher);
    const start=()=>release.beginPreparedCheck(scope,startedId,decision.decision_ref,publisher,pendingCheck.operation_ref);
    await assert.rejects(release.beginPreparedCheck(scope,startedId,decision.decision_ref,publisher,
      "final-check:"+"d".repeat(64)),/FINAL_RELEASE_PUBLICATION_PREPARATION_CONFLICT/);
    const dispatches=await Promise.all([start(),start()]);
    assert.equal(dispatches.filter(item=>item.status==="FINAL_CHECK_DISPATCH_STARTED").length,1);
    assert.equal(dispatches[0]!.dispatch_id,dispatches[1]!.dispatch_id);
    await release.revoke(scope,signed({...revocation.authorization,approval_id:startedId}));
    await assert.rejects(start(),/FINAL_RELEASE_APPROVAL_INACTIVE/);
    const afterDispatch=()=>release.inspectPreparedCheck(scope,startedId,decision.decision_ref);
    assert.equal((await afterDispatch()).dispatch?.status,"STARTED");
    const observe=(kind:"OUTCOME_UNCONFIRMED"|"REMOTE_CHECK_VERIFIED",remoteId?:string,dispatchId=dispatches[0]!.dispatch_id)=>
      release.recordPreparedCheckObservation(scope,startedId,decision.decision_ref,publisher,pendingCheck.operation_ref,dispatchId,
        kind==="OUTCOME_UNCONFIRMED"?{kind,remote_check_id:null}:{kind,remote_check_id:remoteId!});
    await assert.rejects(observe("OUTCOME_UNCONFIRMED",undefined,randomUUID()),/FINAL_RELEASE_DISPATCH_MISMATCH/);
    const unknown=await observe("OUTCOME_UNCONFIRMED");
    assert.equal(unknown.status,"FINAL_CHECK_OUTCOME_UNKNOWN");
    assert.equal((await afterDispatch()).dispatch?.status,"UNKNOWN");
    const settled=await observe("REMOTE_CHECK_VERIFIED","911");
    assert.deepEqual(await observe("REMOTE_CHECK_VERIFIED","911"),settled);
    assert.deepEqual(await observe("OUTCOME_UNCONFIRMED"),settled);
    await assert.rejects(observe("REMOTE_CHECK_VERIFIED","912"),/FINAL_RELEASE_REMOTE_CHECK_ID_CONFLICT/);
    const confirmed=await afterDispatch();
    assert.equal(confirmed.status,"FINAL_CHECK_PREPARATION_WITHDRAWN");
    assert.equal(confirmed.dispatch?.status,"REMOTE_RECEIPT_RECORDED");
    assert.ok(confirmed.dispatch?.uncertain_at);
    assert.equal(confirmed.dispatch?.remote_check_id,"911");
    assert.equal(confirmed.check_published,true);
    assert.equal(confirmed.release_authorized,false);

    const extra=signed({...identity,approval_id:ids[2]!,action:"APPROVE",issued_at:new Date(current-1000).toISOString(),
      expires_at:new Date(current+30_000).toISOString()});
    await release.register(scope,extra);
    active=false;
    await assert.rejects(release.reserve(scope,ids[2]!,decision.decision_ref),/FINAL_RELEASE_APPROVAL_SIGNATURE_INVALID/);
    active=true;
    await release.reserve(scope,ids[2]!,decision.decision_ref);
    const secondApproval=await release.prepareCheck(scope,ids[2]!,decision.decision_ref,publisher);
    await assert.rejects(release.beginPreparedCheck(scope,ids[2]!,decision.decision_ref,publisher,secondApproval.operation_ref),
      /FINAL_RELEASE_SCOPE_DISPATCH_ALREADY_EXISTS/);
    await sql.query("UPDATE protected_final.originals SET bytes=$2 WHERE scope_sha256=$1",[scopeSha,Buffer.from("wrong original")]);
    await assert.rejects(release.reserve(scope,ids[2]!,decision.decision_ref),/FINAL_RELEASE_CURRENT_ORIGINALS_REQUIRED/);
  });
test("受保护决定原子追加，登记期间撤销会丢弃旧结果",{skip:!database,timeout:15000},async()=>{
  const sql=new pg.Pool({connectionString:database,max:3,connectionTimeoutMillis:3000});
  const service=new ProtectedFinalStore(database!);
  const runId="test-final-"+randomUUID();
  const f=fixture(new Date(),runId),scope=f.scope;
  const key={tenant_id:scope.tenant_id,project_id:scope.project_id,run_id:runId};
  const selector=[key.tenant_id,key.project_id,key.run_id],scopeHash=digest(scope);
  const {public_key:publicKey,...issuer}=f.signer;
  const snapshot={review:f.snapshot,issuer_keys:[{...issuer,public_key_pem:publicKey.export({type:"spki",format:"pem"})}]};
  let pending:Promise<unknown>|undefined;
  try{
    await service.migrate();
    await sql.query("INSERT INTO protected_final.registry(tenant_id,project_id,run_id,revision,snapshot) VALUES($1,$2,$3,1,$4)",
      [...selector,snapshot]);
    for(const signed of f.snapshot.receipts){
      const receipt=signed.receipt;
      await sql.query("INSERT INTO protected_final.originals VALUES($1,$2,$3,$4)",
        [scopeHash,receipt.evidence_ref,receipt.evidence_sha256,raw(receipt.evidence_ref)]);
    }
    const [left,right]=await Promise.all([service.evaluate(key),service.evaluate(key)]);
    assert.equal(left.status,"ELIGIBLE");
    assert.deepEqual(left,right);
    await assert.rejects(service.evaluate({...key,tenant_id:"other-tenant"}),/FINAL_SUBJECT_NOT_REGISTERED/);

    // 确定性屏障使旧评价先读取 Registry，再等待原件。此时撤销赢得提交，
    // 原件读取恢复后，旧评价要在最终登记时失败，不能追加一个旧版本的 PASS。
    const blocker=await sql.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE protected_final.originals IN ACCESS EXCLUSIVE MODE");
      pending=assert.rejects(service.evaluate(key),/FINAL_SNAPSHOT_CHANGED/);
      void pending.catch(()=>{});
      let waiting=false;
      for(let i=0;i<100&&!waiting;i++){
        waiting=(await sql.query<{waiting:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type='Lock' AND query LIKE 'SELECT bytes FROM protected_final.originals WHERE scope_sha256=%') AS waiting`)).rows[0]!.waiting;
        if(!waiting)await setTimeout(25);
      }
      assert.equal(waiting,true);
      await sql.query("UPDATE protected_final.registry SET revision=2,snapshot=$4 WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",
        [...selector,{...snapshot,review:{...f.snapshot,profile_status:"REVOKED"}}]);
    } finally {await blocker.query("ROLLBACK");blocker.release();}
    await pending;
    const revoked=await service.evaluate(key);
    assert.equal(revoked.status,"BLOCKED");
    assert.equal(revoked.registry_revision,"2");
    assert.equal(revoked.release_authorized,false);
    const history=(await sql.query<{registry_revision:string;status:string}>(`SELECT registry_revision::text, decision->>'status' AS status
      FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3 ORDER BY registry_revision`,selector)).rows;
    assert.deepEqual(history,[{registry_revision:"1",status:"ELIGIBLE"},{registry_revision:"2",status:"BLOCKED"}]);
  }finally{
    await pending?.catch(()=>{});
    await service.close();
    try {
      await sql.query("DELETE FROM protected_final.decisions WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",selector);
      await sql.query("DELETE FROM protected_final.registry WHERE tenant_id=$1 AND project_id=$2 AND run_id=$3",selector);
      await sql.query("DELETE FROM protected_final.originals WHERE scope_sha256=$1",[scopeHash]);
    }finally{await sql.end();}
  }
});
