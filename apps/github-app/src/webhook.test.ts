import assert from "node:assert/strict";
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { GitHubInbox } from "./inbox.js";
import { createGitHubApp } from "./server.js";
import { refreshNextPullRequest } from "./intake-worker.js";
import { GitHubReviewStore } from "./review-store.js";
import type { GitHubPullRequestSnapshot } from "./github.js";
import type { PullRequestDelivery } from "./webhook.js";

const secret = "synthetic-github-webhook-secret-for-protocol-test";
const payload = (action = "synchronize") => JSON.stringify({
  action, number: 7, installation: { id: 19 }, repository: { id: 31 },
  pull_request: { number: 7, body: "private-source-not-in-the-inbox" },
});
const headers = (id: string, body: string) => ({
  "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": id,
  "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
});

test("签名 ping 返回原签名指纹，只核对入口传输", async t=>{
  let queued=0;
  const api=createGitHubApp({webhookSecret:secret,inbox:{async recordDelivery(){queued++;return "RECORDED";}},
    isInstalledProject:()=>{throw new Error("ping must not consult tenant repositories");}});
  t.after(()=>api.close());
  const id=randomUUID(),body=JSON.stringify({hook_id:42,zen:"private-ping-text"});
  const signed={...headers(id,body),"x-github-event":"ping","x-github-hook-id":"42"};
  const send=(eventHeaders:typeof signed,received=body)=>api.inject({method:"POST",url:"/webhooks/github",headers:eventHeaders,payload:received});
  assert.equal((await send(signed,body+" ")).statusCode,401);
  assert.equal((await send({...signed,"x-github-hook-id":"43"})).statusCode,400);
  const received=await send(signed);
  assert.equal(received.statusCode,202);
  const fingerprint=createHash("sha256").update(signed["x-hub-signature-256"]).digest("hex");
  assert.deepEqual(received.json(),{receipt:"SIGNED_WEBHOOK_PING",delivery_id:id,hook_id:"42",
    signature_sha256:fingerprint,receipt_mac:createHmac("sha256",secret).update(JSON.stringify([
      "egap-github-ping-receipt.v1",id,"42",fingerprint])).digest("hex")});
  assert.equal(queued,0);
});

test("Webhook 先验证原字节，再仅登记受信安装范围的路由身份", async () => {
  const recorded: PullRequestDelivery[] = [];
  const api = createGitHubApp({ webhookSecret: secret,
    inbox: { async recordDelivery(delivery) { recorded.push(delivery); return "RECORDED"; } },
    isInstalledProject: (installation, repo) => installation === "19" && repo === "31",
  });
  try {
    const id = randomUUID(), body = payload();
    const rejected = await api.inject({ method: "POST", url: "/webhooks/github", headers: headers(id, body), payload: body + " " });
    assert.equal(rejected.statusCode, 401);
    assert.equal(recorded.length, 0, "不能先解析再重新序列化签名正文");
    const unknown = body.replace('"id":31', '"id":32');
    const ignored = await api.inject({ method: "POST", url: "/webhooks/github", headers: headers(id, unknown), payload: unknown });
    assert.deepEqual(ignored.json(), { receipt: "IGNORED" });
    const delivered = await api.inject({ method: "POST", url: "/webhooks/github", headers: headers(id, body), payload: body });
    assert.equal(delivered.statusCode, 202);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.delivery_id, id);
    assert.equal(recorded[0]!.pull_request, 7);
    assert.doesNotMatch(JSON.stringify(recorded[0]), /private-source/);
  } finally {
    await api.close();
  }
});

const databaseUrl = process.env["EGAP_GITHUB_TEST_DATABASE_URL"];
test("PG+HTTP：安装撤销阻断旧模型与在途 PR 快照，恢复需同仓库的新 GitHub 核验",{skip:!databaseUrl},async()=>{
  const store=new GitHubInbox(databaseUrl!),reviews=new GitHubReviewStore(store);
  const installation=String(randomInt(10_000,2**29)),repo=String(randomInt(10_000,2**29)),other=String(randomInt(2**29,2**30));
  const route=installation+":"+repo,pr=7,prKey=route+":"+pr,deliveryIds:string[]=[];
  const scope={scope_sha256:"a".repeat(64),profile_sha256:"b".repeat(64),target_refs:["refs/heads/main"]};
  const api=createGitHubApp({webhookSecret:secret,inbox:store,isInstalledProject:(id,repository)=>id===installation&&repository===repo,
    lifecycle:{registeredRepositories:id=>id===installation?[repo,other]:[],
      recordRemoval:(delivery,repositories)=>reviews.recordInstallationRemoval(delivery,repositories)}});
  const send=(kind:string,body:string,id:string,received=body)=>api.inject({method:"POST",url:"/webhooks/github",
    headers:{...headers(id,body),"x-github-event":kind},payload:received});
  const enqueue=async()=>{
    const id=randomUUID();deliveryIds.push(id);
    const body=JSON.stringify({action:"synchronize",number:pr,installation:{id:installation},repository:{id:repo},pull_request:{number:pr}});
    assert.deepEqual((await send("pull_request",body,id)).json(),{receipt:"RECORDED"});
    return id;
  };
  const snapshot:GitHubPullRequestSnapshot={installation_id:installation,repository_id:repo,pull_request:pr,source_repository_id:repo,
    state:"open",draft:false,candidate_sha:"1".repeat(40),target_sha:"2".repeat(40),target_ref:"refs/heads/main"};
  const removalId=randomUUID(),suspension=randomUUID();
  const remove=JSON.stringify({action:"removed",installation:{id:installation},repository_selection:"selected",repositories_removed:[{id:repo}]});
  const block=JSON.stringify({action:"suspend",installation:{id:installation}});
  try{
    await store.migrate();await reviews.migrate();
    await enqueue();
    const first=await reviews.applyPullRequest((await store.claim(30_000,[route]))!,snapshot,scope);
    assert.equal(first.code,"REVIEW_REGISTERED");
    await store.pool.query("UPDATE egap_github_app.review_runs SET runtime_admitted=true WHERE run_id=$1",[first.run_id]);
    assert.equal(await store.transaction(c=>reviews.runtimeMayDispatch(c,first.run_id!,scope.scope_sha256)),true);
    const staleId=await enqueue(),stale=(await store.claim(30_000,[route]))!;
    assert.equal(stale.delivery_id,staleId);
    assert.equal((await send("installation_repositories",remove,removalId,remove+" ")).statusCode,401);
    assert.deepEqual((await send("installation_repositories",remove,removalId)).json(),{receipt:"RECORDED"});
    assert.deepEqual(await reviews.installationAccess(installation,repo),{generation:"1",blocked:true});
    assert.deepEqual(await reviews.installationAccess(installation,other),{generation:"0",blocked:false});
    assert.equal(await reviews.currentReview(prKey,scope.scope_sha256),null);
    assert.equal(await store.transaction(c=>reviews.runtimeMayDispatch(c,first.run_id!,scope.scope_sha256)),false);
    assert.equal((await reviews.nextCancellation([scope.scope_sha256]))?.run_id,first.run_id);
    assert.equal((await reviews.applyPullRequest(stale,snapshot,scope)).code,"INSTALLATION_ACCESS_CHANGED");
    const recovered=JSON.stringify({action:"unsuspend",installation:{id:installation}});
    assert.deepEqual((await send("installation",recovered,randomUUID())).json(),{receipt:"IGNORED"});
    assert.equal((await reviews.installationAccess(installation,repo)).blocked,true);
    let authReads=0;
    const sources={scope,github:{async verifyInstallation(){
      authReads++;
      return {installation_id:installation,repository_id:repo};
    },async readPullRequest(){assert.equal(authReads,1);return snapshot;}}};
    await enqueue();await refreshNextPullRequest(store,reviews,new Map([[route,sources]]));
    const second=await reviews.currentReview(prKey,scope.scope_sha256);
    assert.equal(second?.revision,2);
    assert.notEqual(second?.run_id,first.run_id);
    assert.deepEqual((await send("installation_repositories",remove,removalId)).json(),{receipt:"DUPLICATE"});
    assert.deepEqual(await reviews.installationAccess(installation,repo),{generation:"1",blocked:false});
    assert.deepEqual((await send("installation",block,suspension)).json(),{receipt:"RECORDED"});
    assert.deepEqual(await reviews.installationAccess(installation,repo),{generation:"2",blocked:true});
    assert.deepEqual(await reviews.installationAccess(installation,other),{generation:"1",blocked:true});
  }finally{
    await api.close();
    await store.pool.query("DELETE FROM egap_github_app.review_runs WHERE pr_key=$1",[prKey]);
    await store.pool.query("DELETE FROM egap_github_app.review_heads WHERE pr_key=$1",[prKey]);
    await store.pool.query("DELETE FROM egap_github_app.deliveries WHERE delivery_id=ANY($1::uuid[])",[deliveryIds]);
    await store.pool.query("DELETE FROM egap_github_app.repository_access WHERE installation_id=$1",[installation]);
    await store.pool.query("DELETE FROM egap_github_app.installation_removals WHERE installation_id=$1",[installation]);
    await store.close();
  }
});

test("PG+HTTP：并发收件幂等、原正文不可替换、过期租约不能结算", { skip: !databaseUrl }, async () => {
  const store = new GitHubInbox(databaseUrl!);
  const api = createGitHubApp({ webhookSecret: secret, inbox: store, isInstalledProject: () => true });
  const id = randomUUID();
  const post = (body: string) => api.inject({ method: "POST", url: "/webhooks/github", headers: headers(id, body), payload: body });
  try {
    await store.migrate();
    const requests = await Promise.all([post(payload()), post(payload())]);
    assert.deepEqual(requests.map(result => result.json().receipt).sort(), ["DUPLICATE", "RECORDED"]);
    assert.equal((await post(payload("reopened"))).statusCode, 409);
    const claims = await Promise.all([store.claim(30_000, ["19:31"]), store.claim(30_000, ["19:31"])]);
    const own = claims.filter(claim => claim?.delivery_id === id);
    assert.equal(own.length, 1);
    const first = own[0]!;
    await store.pool.query("UPDATE egap_github_app.deliveries SET lease_until=now() - interval '1 second' WHERE delivery_id=$1", [id]);
    const next = await store.claim(30_000, ["19:31"]);
    assert.equal(next?.delivery_id, id);
    assert.notEqual(first.lease_id, next!.lease_id);
    assert.equal(await store.settle(first, "DONE"), false);
    assert.equal(await store.settle(next!, "DONE"), true);
    assert.equal((await post(payload())).json().receipt, "DUPLICATE");
    const row = (await store.pool.query("SELECT * FROM egap_github_app.deliveries WHERE delivery_id=$1", [id])).rows[0];
    assert.equal(row.state, "DONE");
    assert.equal(row.attempts, 2);
    assert.doesNotMatch(JSON.stringify(row), /private-source/);
  } finally {
    await api.close();
    await store.pool.query("DELETE FROM egap_github_app.deliveries WHERE delivery_id=$1", [id]);
    await store.close();
  }
});

test("PG+HTTP：收件原子登记审查，旧 GET 不能覆盖，换规则或重新打开建立新修订", { skip: !databaseUrl }, async () => {
  const store = new GitHubInbox(databaseUrl!);
  const reviews = new GitHubReviewStore(store);
  const api = createGitHubApp({ webhookSecret: secret, inbox: store, isInstalledProject: () => true });
  const number = randomInt(1000, 2 ** 31 - 1);
  const key = `19:31:${number}`;
  const sent: string[] = [];
  const enqueue = async (action = "synchronize") => {
    // Webhook 附带的伪 head 不能成为审查对象。Worker 必须使用实际 GET 读取结果。
    const body = JSON.stringify({ action, number, installation: { id: 19 }, repository: { id: 31 },
      pull_request: { number, head: { sha: "f".repeat(40) } } });
    const id = randomUUID();
    sent.push(id);
    const response = await api.inject({ method: "POST", url: "/webhooks/github", headers: headers(id, body), payload: body });
    assert.deepEqual(response.json(), { receipt: "RECORDED" });
    return id;
  };
  const testScope = { scope_sha256: "1".repeat(64), profile_sha256: "2".repeat(64), target_refs: ["refs/heads/main"] };
  let scope = testScope;
  let snapshot: GitHubPullRequestSnapshot = { installation_id: "19", repository_id: "31", pull_request: number,
    source_repository_id: "31", state: "open", draft: false, candidate_sha: "a".repeat(40), target_sha: "b".repeat(40),
    target_ref: "refs/heads/main" };
  const refresh = async () => assert(await refreshNextPullRequest(store, reviews, new Map([["19:31",
    { scope, github: { async readPullRequest(pr: number) { assert.equal(pr, number); return snapshot; } } }]])));
  const current = () => reviews.currentReview(key, testScope.scope_sha256);
  try {
    await store.migrate();
    await reviews.migrate();
    const firstDelivery = await enqueue("opened");
    await refresh();
    const initial = await current();
    assert.equal(initial?.revision, 1);
    assert.equal(initial.snapshot.candidate_sha, "a".repeat(40));
    const firstReceipt = (await store.pool.query("SELECT state,result_code,review_id FROM egap_github_app.deliveries WHERE delivery_id=$1", [firstDelivery])).rows[0];
    assert.deepEqual(firstReceipt, { state: "DONE", result_code: "REVIEW_REGISTERED", review_id: initial.run_id });
    await enqueue();
    await refresh();
    assert.equal((await current())?.run_id, initial.run_id);
    assert.equal(await reviews.currentReview(key, "3".repeat(64)), null);

    await enqueue();
    const oldClaim = (await store.claim(30_000, ["19:31"]))!;
    await enqueue();
    const freshClaim = (await store.claim(30_000, ["19:31"]))!;
    const earlier = snapshot;
    snapshot = { ...snapshot, candidate_sha: "c".repeat(40) };
    const next = await reviews.applyPullRequest(freshClaim, snapshot, scope);
    assert.equal(next.code, "REVIEW_REGISTERED");
    assert.equal((await reviews.applyPullRequest(oldClaim, earlier, scope)).code, "OLDER_REFRESH");
    assert.equal((await current())?.run_id, next.run_id);
    assert.equal((await current())?.revision, 2);

    scope = { ...scope, profile_sha256: "4".repeat(64) };
    await enqueue("edited");
    await refresh();
    assert.equal((await current())?.revision, 3);
    assert.equal((await current())?.profile_sha256, scope.profile_sha256);
    snapshot = { ...snapshot, draft: true };
    await enqueue("converted_to_draft");
    await refresh();
    assert.equal(await current(), null);
    snapshot = { ...snapshot, draft: false };
    await enqueue("ready_for_review");
    await refresh();
    assert.equal((await current())?.revision, 4);
    const history = (await store.pool.query(`
      SELECT revision,superseded_at IS NOT NULL AS superseded FROM egap_github_app.review_runs WHERE pr_key=$1 ORDER BY revision
    `, [key])).rows;
    assert.deepEqual(history, [1, 2, 3, 4].map(revision => ({ revision, superseded: revision < 4 })));
  } finally {
    await api.close();
    await store.pool.query("DELETE FROM egap_github_app.review_runs WHERE pr_key=$1", [key]);
    await store.pool.query("DELETE FROM egap_github_app.review_heads WHERE pr_key=$1", [key]);
    await store.pool.query("DELETE FROM egap_github_app.deliveries WHERE delivery_id=ANY($1::uuid[])", [sent]);
    await store.close();
  }
});
