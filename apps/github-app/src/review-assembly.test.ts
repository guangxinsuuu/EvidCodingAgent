import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { digest, installedBusinessPack, ProjectReviewAdmission, Runtime } from "@egap/verify-runtime";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { GitHubAppError } from "./errors.js";
import { advisoryReport } from "./advisory-report.js";
import type { AdvisoryCheck, GitHubPullRequestSnapshot } from "./github.js";
import { localGraphDriver } from "./graph-driver.js";
import { GitHubInbox } from "./inbox.js";
import { refreshNextPullRequest } from "./intake-worker.js";
import {auditLiveAdvisory} from "./live-audit.js";
import { GitHubPublicationStore } from "./publication-store.js";
import { publishNextAdvisory } from "./publication-worker.js";
import { GitHubReleaseAssembler,previewPullRequest,type ReviewAssemblyOptions } from "./review-assembly.js";
import { GitHubReviewStore } from "./review-store.js";
import { cancelSupersededReview, planNextReview } from "./review-worker.js";
import { createGitHubApp } from "./server.js";
import {deliverySignatureDigest} from "./webhook.js";

const python = process.env["EGAP_GITHUB_TEST_ASSEMBLER_PYTHON"];
const databaseUrl = process.env["EGAP_GITHUB_TEST_DATABASE_URL"];
const graphPython = process.env["EGAP_GITHUB_TEST_GRAPH_PYTHON"];

const appProjects=[
  {product:"evid-support",pack:"saas-support",revision:"local-advisory.v5",repo:"33",url:"https://github.com/guangxinsuuu/EvidSupportSUT.git",file:"src/refund_fixture.py"},
  {product:"ml-inference",pack:"ml-inference",repo:"34",url:"https://github.com/example-team/ml-inference-fixture.git",
    file:"src/inference_service/worker/queue.py"},
] as const;

for(const profile of appProjects)test("实际 Git + Python 装配绑定安装仓库和业务包: "+profile.product, { skip: !python }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "egap-github-assembly-test-"));
  const repository = join(directory, "fixture");
  const staging = join(directory, "assembly");
  const {url,file}=profile;
  const git = (path: string, ...args: string[]) => execFileSync("git", args, { cwd: path,
    env: { PATH: process.env["PATH"], GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (title: string) => {
    git(repository, "add", file);
    git(repository, "-c", "user.name=Review Test", "-c", "user.email=review@example.invalid", "commit", "-qm", title);
    return git(repository, "rev-parse", "HEAD");
  };
  try {
    await mkdir(dirname(join(repository,file)), { recursive: true });
    await mkdir(staging);
    git(repository, "init", "--quiet", "--template=", "--object-format=sha1");
    const sourceFile=join(repository,file);
    await writeFile(sourceFile, "def eligible(usage):\n    return usage == 0\n");
    const baseline = commit("base fixture");
    await writeFile(sourceFile, "def eligible(usage):\n    return usage <= 0\n");
    const candidate = commit("candidate fixture");
    git(repository, "switch", "--quiet", "--detach", baseline);
    await writeFile(sourceFile, "def eligible(usage):\n    return not usage\n");
    const target = commit("target advanced independently");
    const candidateTree = git(repository, "rev-parse", `${candidate}^{tree}`);
    const admission = new ProjectReviewAdmission({ tenant_id: "test", project_id: profile.product, product_id: profile.product,
      repository: { kind: "GITHUB_PULL_REQUEST", repository_id: profile.repo, installation_id: "11", allowed_target_refs: ["refs/heads/main"],
        repository_url:url },
      comparison: { basis: "PULL_REQUEST_MERGE_BASE" }, business_pack: installedBusinessPack(profile.pack,"revision" in profile?profile.revision:undefined) });
    let fetchCount = 0;
    const options: ReviewAssemblyOptions = { admission, source: { repositoryUrl: url,
      async fetchCommits(path, commits) {
        assert.equal(commits[0], candidate);
        assert([target, baseline].includes(commits[1]!));
        fetchCount++;
        git(path, "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", repository, ...commits);
        assert.deepEqual(await readdir(path), [".git"]);
      } }, request: { owner_ref: "test-owner", goal: "Compare release behavior", requirements: [], known_gaps: [] },
      phasePlanning: false, python: python!, scratchDirectory: staging };
    const assembler = new GitHubReleaseAssembler(options);
    const frozen = await assembler.prepare({ revision: 2,
      scope_sha256: assembler.scope.scope_sha256, profile_sha256: assembler.scope.profile_sha256,
      snapshot: { installation_id: "11", repository_id: profile.repo, pull_request: 5, state: "open", draft: false,
        candidate_sha: candidate, target_sha: target, target_ref: "refs/heads/main", source_repository_id: profile.repo },
    }, null);
    assert.equal(frozen.task.source.kind, "GITHUB_PULL_REQUEST");
    assert.equal(frozen.task.source.target_commit, target);
    assert.equal(frozen.task.comparison.baseline.commit, baseline);
    assert.equal(frozen.task.comparison.candidate.tree, candidateTree);
    assert.equal(frozen.bundle.changes[0]?.["source_path"],file);
    assert.equal(frozen.bundle.review_request?.revision, 2);
    assert.deepEqual(admission.admit(frozen.bundle, frozen.task), frozen.task);
    const product=frozen.bundle.product_binding;
    assert.ok(product?.schema_version===2);
    assert.equal(product.repository_url,url);
    assert.deepEqual(product.github_repository,{installation_id:"11",repository_id:profile.repo});
    assert.equal(frozen.task.business_pack.pack_id,profile.pack);
    if("revision" in profile)assert.equal(frozen.task.business_pack.revision,profile.revision);
    for(const substitute of [{repository_url:"https://github.com/another-team/duplicate.git"},
      {github_repository:{...product.github_repository,repository_id:"98"}},
      {github_repository:{...product.github_repository,installation_id:"99"}}]) {
      assert.throws(()=>admission.freezeTask({...frozen.bundle,product_binding:{...product,...substitute}},frozen.task.source),
        /REVIEW_PROJECT_GITHUB_PRODUCT_SOURCE_MISMATCH/);
    }
    assert.deepEqual(await readdir(staging), []);

    if (profile.product === "evid-support") await t.test("意图绑定实际 Git 比较，换目标或换 PR 保留缺项", async () => {
      const request: ReviewAssemblyOptions["request"] = { ...options.request,
        requirements: [
          { id: "R1", kind: "PRESERVE", statement: "Retain the requirements for intake.", material_ref: "rule:R1",
            authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "test-owner" },
          { id: "R6", kind: "NEW", statement: "Check the declared reevaluation behavior.", material_ref: "rule:R6",
            authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "test-owner" },
        ] };
      const snapshot: GitHubPullRequestSnapshot = { installation_id: "11", repository_id: profile.repo, pull_request: 5,
        state: "open", draft: false, candidate_sha: candidate, target_sha: target, target_ref: "refs/heads/main",
        source_repository_id: profile.repo };
      const goal = "Verify the declared reevaluation behavior for this change.";
      const entry = { intent_ref: "delivery:591", revision: 1, pull_request: 5, target_ref: snapshot.target_ref, target_sha: target,
        candidate_sha: candidate, baseline_sha: baseline, goal, non_goals: ["Refund execution"], new_requirement_refs: ["R6"] };
      const catalog = { schema_version: 1, installation_id: "11", repository_id: profile.repo, entries: [entry] };
      const install = (changeIntents: unknown) => new GitHubReleaseAssembler({ ...options, request, changeIntents });
      const first = install(catalog);
      const prepare = (instance: GitHubReleaseAssembler, version = snapshot) => {
        const review = { run_id: randomUUID(), pr_key: `11:${profile.repo}:${version.pull_request}`, revision: 1,
          ...instance.scope, snapshot: version };
        return instance.prepare(review, null).then(inputs => ({ review, inputs }));
      };
      const selected = (await prepare(first)).inputs;
      assert.equal(selected.change_intent, "REGISTERED");
      assert.equal(selected.bundle.review_request?.goal, goal);
      assert.deepEqual(selected.bundle.review_request?.non_goals, ["Refund execution"]);
      assert.deepEqual(selected.bundle.review_request?.requirements, request.requirements);
      assert.match(selected.bundle.review_request!.requester_ref, /^github-installation:11:intent:[a-f0-9]{64}$/);
      assert.equal(selected.task.comparison.baseline.commit, baseline);
      assert.deepEqual(selected.bundle.current_candidate_coverage, []);
      const preview=await previewPullRequest(first,{async readPullRequest(){return snapshot;}},snapshot.pull_request);
      assert.deepEqual(preview.comparison,selected.task.comparison);
      assert.equal(preview.change_intent,"REGISTERED");
      assert.equal(preview.business_verification,"NOT_RUN");
      assert.equal(preview.advisory_check_published,false);
      let reads=0;
      await assert.rejects(previewPullRequest(first,{async readPullRequest(){
        return reads++===0?snapshot:{...snapshot,candidate_sha:target};
      }},snapshot.pull_request),/GITHUB_PREVIEW_PULL_REQUEST_CHANGED/);
      assert.equal(reads,2,"装配后必须重读同一 PR，检测此期间的候选变化");
      const revised = install({ ...catalog, entries: [{ ...entry, revision: 2, new_requirement_refs: [] }] });
      assert.equal(first.scope.scope_sha256, revised.scope.scope_sha256);
      assert.notEqual(first.scope.profile_sha256, revised.scope.profile_sha256, "同一 SHA 的意图修订应登记新审查");
      const changed = (await prepare(revised)).inputs;
      assert.deepEqual(changed.bundle.review_request?.requirements, [request.requirements[0]]);
      assert.notEqual(changed.bundle.review_request?.requester_ref, selected.bundle.review_request?.requester_ref);

      for (const version of [{ ...snapshot, target_sha: baseline }, { ...snapshot, pull_request: 6 }]) {
        const { review, inputs } = await prepare(first, version);
        assert.equal(inputs.change_intent, "MISSING_FOR_SNAPSHOT");
        assert.deepEqual(inputs.bundle.review_request?.requirements, [request.requirements[0]]);
        assert(inputs.bundle.review_request?.known_gaps.some(gap => gap.id === "gap:github-change-intent" && !gap.requirement_refs.length));
        const advisory = advisoryReport(review, inputs, { run_id: review.run_id, task_identity: {
          candidate_sha: candidate, registered_review_task_sha256: digest(inputs.task) },
          final_eligibility: { eligible: false }, current_candidate_coverage: [], status: "STOPPED" });
        assert.match(advisory.summary, /Change-specific review intent is missing/);
        assert.match(advisory.summary, /Business verification `NOT_RUN`/);
        assert(!advisory.summary.includes(goal));
      }

      await assert.rejects(prepare(install({ ...catalog, entries: [{ ...entry, baseline_sha: target }] })),
        /GITHUB_CHANGE_INTENT_BASELINE_MISMATCH/);
      for (const invalid of [{ ...catalog, repository_id: "34" },
        { ...catalog, entries: [entry, { ...entry, revision: 2 }] },
        { ...catalog, entries: [{ ...entry, new_requirement_refs: ["R1"] }] },
        { ...catalog, entries: [{ ...entry, requirements: request.requirements }] }])
        assert.throws(() => install(invalid), /GITHUB_CHANGE_INTENT_CATALOG_INVALID/);
      assert.deepEqual(await readdir(staging), []);
    });

    await t.test("签名投递到实际 LangGraph，再以 PostgreSQL 原操作对账 Check", { skip: !databaseUrl || !graphPython }, async () => {
      const callsBefore = fetchCount;
      const pr = randomInt(1000, 2 ** 31 - 1);
      await runLocalReview(assembler, admission, { installation_id: "11", repository_id: profile.repo, pull_request: pr,
        state: "open", draft: false, candidate_sha: candidate, target_sha: target,
        target_ref: "refs/heads/main", source_repository_id: profile.repo }, baseline, () => fetchCount - callsBefore);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function runLocalReview(assembler: GitHubReleaseAssembler, admission: ProjectReviewAdmission,
  original: GitHubPullRequestSnapshot, newTarget: string, assemblies: () => number): Promise<void> {
  const inbox = new GitHubInbox(databaseUrl!);
  const reviews = new GitHubReviewStore(inbox);
  const publications = new GitHubPublicationStore(inbox);
  let snapshot = original;
  let modelRequests = 0, postCount = 0;
  let published: AdvisoryCheck | undefined;
  // GitHub 与模型提供方使用固定替身；HTTP、Git 对象、装配器、数据库与 LangGraph 都是真实执行。
  const model = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "github-test-model", digest: "4".repeat(64) }] }));
      return;
    }
    for await (const _chunk of req) { /* 从真实 Runtime 消费请求，再返回已登记的协议响应。 */ }
    modelRequests++;
    const action = { action_kind: "STOP", payload: { reason: "The release request has no approved verification requirements." },
      expected_information: "Record the missing requirements for a person to review.", rationale: "No rule was supplied.",
      hypothesis_refs: [], hypothesis_updates: [], requirement_refs: [], evidence_refs: [], decision_frame: {
        unresolved_questions: [{ id: "q:scope", question: "Which requirement should the change preserve?",
          why_unresolved: "This review does not contain a requirement.", evidence_refs: [] }], selected_question_id: "q:scope",
        outcome_branches: [{ observation: "Requirements still missing", implication: "Keep the scope unresolved", next_action: "STOP" },
          { observation: "Rule owner confirms scope", implication: "Resume with a new review revision", next_action: "CLARIFY" }],
      } };
    res.end(JSON.stringify({ model: "github-test-model", done: true, message: { content: JSON.stringify(action) },
      prompt_eval_count: 42, eval_count: 23 }));
  });
  await new Promise<void>(ready => model.listen(0, "127.0.0.1", ready));
  const runtime = new Runtime({ databaseUrl: databaseUrl!, plannerPrompt: "Github integration fixture",
    registeredProject: admission.profile, model: { name: "github-test-model", digest: "4".repeat(64), timeoutMs: 5000,
      maxOutputTokens: 800, endpoint: `http://127.0.0.1:${(model.address() as AddressInfo).port}` },
    registeredRunFence: { admit: reviews.admitRuntime.bind(reviews), mayDispatch: reviews.runtimeMayDispatch.bind(reviews),
      leaseCurrent:reviews.runtimeLeaseCurrent.bind(reviews) } });
  const runtimeServer = createVerifyServer(runtime);
  const secret = "local-signed-webhook-for-graph-integration";
  const receiver = createGitHubApp({ inbox, webhookSecret: secret, isInstalledProject: () => true });
  let moveOnCheckLookup=false;
  const github = {
    async readPullRequest(number: number) { assert.equal(number, snapshot.pull_request); return snapshot; },
    async createAdvisoryCheck(check: AdvisoryCheck): Promise<string> {
      postCount++;
      published = check;
      throw new GitHubAppError("GITHUB_REQUEST_UNCONFIRMED", 502);
    },
    async findAdvisoryCheck(check: AdvisoryCheck) {
      assert.deepEqual(check,published);
      if(moveOnCheckLookup)snapshot={...original,target_sha:newTarget};
      return "9001";
    },
  };
  const { scope_sha256: scope, profile_sha256: profile } = assembler.scope;
  const route=`${original.installation_id}:${original.repository_id}`;
  const key = `${route}:${original.pull_request}`;
  const sent: string[] = [];
  const signatures=new Map<string,string>();
  const enqueue = async () => {
    const id = randomUUID();
    sent.push(id);
    const payload = JSON.stringify({ action: "synchronize", number: original.pull_request,
      installation: { id: original.installation_id }, repository: { id: original.repository_id },
      pull_request: { number: original.pull_request, body: "PRIVATE_PR_TEXT" } });
    const signature="sha256="+createHmac("sha256",secret).update(payload).digest("hex");
    signatures.set(id,deliverySignatureDigest(signature));
    const received = await receiver.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": id,
      "x-hub-signature-256":signature,
    } });
    assert.equal(received.statusCode, 202);
    assert(await refreshNextPullRequest(inbox, reviews, new Map([[route, { scope: assembler.scope, github }]])));
    return (await reviews.currentReview(key, scope))!;
  };
  try {
    await inbox.migrate(); await reviews.migrate(); await runtime.store.migrate();
    const local = await runtimeServer.listen({ host: "127.0.0.1", port: 0 });
    const graph = localGraphDriver(graphPython!, local, 30_000);
    let expiredBearer="";
    const interrupted:typeof graph=async(_run,token)=>{
      expiredBearer=token;
      throw new GitHubAppError("GITHUB_GRAPH_INTERRUPTED",503);
    };
    const tokenKey = randomBytes(32), lifetime = new AbortController();
    const plan = (drive: typeof graph) => planNextReview(reviews, new Map([[profile, { assembler, github, runtime, graph: drive,
      limits: { model_calls: 4, reads: 1, no_progress: 2, plan_repairs: 0 } }]]), tokenKey, lifetime.signal);
    const first = await enqueue();
    assert(await plan(interrupted));
    assert.equal((await runtime.reconcileProjection(first.run_id))["status"], "ACTIVE");
    await inbox.pool.query("UPDATE egap_github_app.review_runs SET ready_at=now() WHERE run_id=$1", [first.run_id]);
    assert(await plan(async(runId,bearer,signal)=>{
      assert.equal(runId,first.run_id);
      const [oldToken,oldLease]=expiredBearer.split(".");
      assert.equal(bearer.split(".")[0],oldToken,"Run 主 token 和预算身份保留");
      assert.notEqual(bearer,expiredBearer,"新 Worker 使用新领取凭据");
      const read=await runtimeServer.inject({method:"GET",url:`/runs/${runId}`,headers:{authorization:`Bearer ${expiredBearer}`}});
      assert.equal(read.statusCode,409);assert.deepEqual(read.json(),{error_code:"REGISTERED_EXECUTION_LEASE_LOST"});
      const projection=await runtime.reconcileProjection(runId);
      const command={command_id:String(projection.next_command_id),based_on_decision_revision:Number(projection.decision_basis_revision)};
      // 旧请求已通过前置身份检查的竞态仍由同一派发事务阻止。
      await assert.rejects(runtime.decide(runId,command,oldLease),/REGISTERED_EXECUTION_LEASE_LOST/);
      assert.equal((await runtime.reconcileProjection(runId)).model_calls_used,0);
      assert.equal(modelRequests,0);
      await graph(runId,bearer,signal);
    }));
    assert.equal(assemblies(), 1, "恢复不能再次装配 Git 输入");
    assert.equal(modelRequests, 1);
    const end = await runtime.reconcileProjection(first.run_id);
    assert.equal(end["status"], "STOPPED");
    assert.equal(end["stop_reason"], "The release request has no approved verification requirements.");
    assert.deepEqual(end["current_candidate_coverage"], []);
    const usage = (await runtime.store.pool.query("SELECT applied,usage FROM verify_runtime.calls WHERE run_id=$1", [first.run_id])).rows[0];
    assert.deepEqual([usage.applied, usage.usage.prompt_tokens, usage.usage.output_tokens], [true, 42, 23]);

    const publish = () => publishNextAdvisory(publications, new Map([[profile, github]]), new Map([[scope, github]]));
    assert(await publish());
    assert(published);
    assert.match(published.summary, /Business verification `NOT_RUN`/);
    assert.doesNotMatch(published.summary, /PRIVATE_PR_TEXT|No rule was supplied|no approved verification requirements|eligible\(usage\)/);
    const lookup = "SELECT state,check_id,result_code FROM egap_github_app.advisory_outbox WHERE run_id=$1";
    assert.equal((await inbox.pool.query(lookup, [first.run_id])).rows[0].state, "UNKNOWN");
    await inbox.pool.query("UPDATE egap_github_app.advisory_outbox SET ready_at=now() WHERE run_id=$1", [first.run_id]);
    assert(await publish());
    assert.deepEqual((await inbox.pool.query(lookup, [first.run_id])).rows[0],
      { state: "CONFIRMED", check_id: "9001", result_code: "CHECK_RECONCILED" });
    assert.equal(postCount, 1);
    assert.equal(await publish(), false);
    const proof={delivery_id:sent[0]!,signature_sha256:signatures.get(sent[0]!)!,remote_id:"9000",
      installation_id:original.installation_id,repository_id:original.repository_id,pull_request:original.pull_request,action:"synchronize"};
    const audited=await auditLiveAdvisory(inbox,github,scope,proof);
    assert.equal(audited.status,"GITHUB_LIVE_ADVISORY_VERIFIED");
    assert.equal(audited.run_id,first.run_id);
    assert.equal(audited.release_authorized,false);
    await assert.rejects(auditLiveAdvisory(inbox,github,scope,{...proof,signature_sha256:"0".repeat(64)}),
      /GITHUB_LIVE_AUDIT_SIGNED_INBOX_RECEIPT_MISSING/);
    moveOnCheckLookup=true;
    assert.equal((await auditLiveAdvisory(inbox,github,scope,proof)).status,"GITHUB_REVIEW_SUPERSEDED",
      "分页对账期间的版本变化不能取得当前 PR 审计成功");
    moveOnCheckLookup=false;snapshot=original;
    assert.equal(postCount,1,"运维审计只回读 GitHub");

    // 同一候选位于新的目标提交时也要新身份。第二轮先留在 Graph 启动前，再用第三轮取代。
    snapshot = { ...original, target_sha: newTarget };
    assert.equal((await auditLiveAdvisory(inbox,github,scope,proof)).status,"GITHUB_REVIEW_SUPERSEDED");
    const second = await enqueue();
    assert(await plan(interrupted));
    const running = await runtime.reconcileProjection(second.run_id);
    assert.equal(running["status"], "ACTIVE");
    snapshot = original;
    const third = await enqueue();
    assert.equal(third.revision, 3);
    const denied = await runtime.decide(second.run_id, { command_id: String(running["next_command_id"]),
      based_on_decision_revision: Number(running["decision_basis_revision"]) });
    assert.equal(denied["run_status"], "CANCELLED");
    assert.equal(modelRequests, 1, "被替换的登记审查不能再调用模型");
    assert(await cancelSupersededReview(reviews, new Map([[scope, runtime]])));
    assert(await cancelSupersededReview(reviews, new Map([[scope, runtime]])));
    assert.equal(await cancelSupersededReview(reviews, new Map([[scope, runtime]])), false);

    assert(await plan(graph));
    assert.equal(modelRequests, 2);
    snapshot = { ...original, target_sha: newTarget };
    assert(await publish());
    assert.deepEqual((await inbox.pool.query(lookup, [third.run_id])).rows[0],
      { state: "WITHDRAWN", check_id: null, result_code: "GITHUB_PR_SNAPSHOT_MOVED" });
    assert.equal(postCount, 1, "真实读回的目标版本变化应阻止还未派发的 Check");
    snapshot = original;
    const back = await enqueue();
    assert.equal(back.revision, 4, "版本移走后再回来须分配新身份，不能复用撤下的检查");
  } finally {
    await receiver.close();
    await runtimeServer.close();
    model.closeAllConnections();
    await new Promise<void>(done => model.close(() => done()));
    const rows = (await inbox.pool.query<{ run_id: string }>("SELECT run_id FROM egap_github_app.review_runs WHERE pr_key=$1", [key])).rows;
    const ids = rows.map(row => row.run_id);
    for (const table of ["calls", "operations", "events", "outbox"])
      await runtime.store.pool.query(`DELETE FROM verify_runtime.${table} WHERE run_id=ANY($1::uuid[])`, [ids]);
    await runtime.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])", [ids]);
    await inbox.pool.query("DELETE FROM egap_github_app.advisory_outbox WHERE run_id=ANY($1::uuid[])", [ids]);
    await inbox.pool.query("DELETE FROM egap_github_app.review_runs WHERE pr_key=$1", [key]);
    await inbox.pool.query("DELETE FROM egap_github_app.review_heads WHERE pr_key=$1", [key]);
    await inbox.pool.query("DELETE FROM egap_github_app.deliveries WHERE delivery_id=ANY($1::uuid[])", [sent]);
    await runtime.close(); await inbox.close();
  }
}
