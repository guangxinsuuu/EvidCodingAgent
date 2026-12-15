import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { digest, installedBusinessPack, ProjectReviewAdmission, Runtime } from "@egap/verify-runtime";
import { createVerifyServer } from "@egap/verify-runtime/server";
import type { Json } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import { advisoryReport } from "./advisory-report.js";
import type { AdvisoryCheck, GitHubPullRequestSnapshot } from "./github.js";
import { localGraphDriver } from "./graph-driver.js";
import { GitHubInbox } from "./inbox.js";
import { refreshNextPullRequest } from "./intake-worker.js";
import {auditLiveAdvisory} from "./live-audit.js";
import { previewNativeR6Evidence } from "./native-evidence-preview.js";
import { previewGitHubNativePhaseResult } from "./native-phase-result.js";
import { previewGitHubReplayResult } from "./native-replay-preview.js";
import { previewGitHubReplayFinding, previewGitHubReplayRepairBrief } from "./native-replay-finding.js";
import { parseGitHubReplayRepairBrief } from "../../review-workbench/dist/github-replay-repair-source.js";
import { parseGitHubRepairBrief } from "../../review-workbench/dist/github-repair-source.js";
import type { NativeReplayReviewHandoff } from "../../review-workbench/src/native-replay-workbench.js";
import { GitHubPhaseResultReviewStore } from "./phase-result-review-store.js";
import { previewCurrentPhasePlan, readCurrentPhasePlanForQA } from "./phase-preview.js";
import { createPhaseQAReader } from "./phase-qa-reader.js";
import type { GitHubPhaseFindingReader } from "./phase-result-finding.js";
import { GitHubPublicationStore } from "./publication-store.js";
import { publishNextAdvisory } from "./publication-worker.js";
import { GitHubReleaseAssembler,previewPullRequest,type FrozenReviewInputs,type ReviewAssemblyOptions } from "./review-assembly.js";
import { GitHubReviewStore, type ReviewScope } from "./review-store.js";
import { cancelSupersededReview, planNextReview } from "./review-worker.js";
import { createGitHubApp } from "./server.js";
import {deliverySignatureDigest} from "./webhook.js";

const python = process.env["EGAP_GITHUB_TEST_ASSEMBLER_PYTHON"];
const databaseUrl = process.env["EGAP_GITHUB_TEST_DATABASE_URL"];
const graphPython = process.env["EGAP_GITHUB_TEST_GRAPH_PYTHON"];

test("单 PR 修复端口独立验证凭据和请求路径", async t => {
  const qaToken = randomBytes(32).toString("hex"), repairToken = randomBytes(32).toString("hex");
  let reads = 0;
  const grant = { token: qaToken, async readDraft(): Promise<never> { throw new Error("unexpected QA read"); },
    async readAccess() { return { installation_id: "12", repository_id: "32", pull_request: 4 }; },
    repair: { token: repairToken, async readBrief(): Promise<never> {
      reads++;
      throw new GitHubAppError("GITHUB_REPAIR_DRAFT_FINDING_NOT_CURRENT", 409);
    } } };
  assert.throws(() => createPhaseQAReader([{ ...grant, repair: { ...grant.repair, token: qaToken } }]), /TOKEN_INVALID/);
  const api = createPhaseQAReader([grant]);
  t.after(() => api.close());
  const url = "/v1/scoped-phase-plan/repair";
  const read = (path: string, token: string) => api.inject({ url: path, headers: { authorization: `Bearer ${token}` } });
  assert.equal((await read(url, qaToken)).statusCode, 403);
  assert.equal((await read("/v1/scoped-phase-plan/access", repairToken)).statusCode, 403);
  assert.equal((await read(`${url}?pull_request=5`, repairToken)).statusCode, 400);
  assert.equal(reads, 0);
  const stale = await read(url, repairToken);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.headers["cache-control"], "no-store");
  assert.deepEqual(stale.json(), { error_code: "GITHUB_REPAIR_DRAFT_FINDING_NOT_CURRENT" });
  assert.equal(reads, 1);
});

const appProjects=[
  {product:"evid-support",pack:"saas-support",revision:"local-advisory.v5",repo:"33",url:"https://github.com/guangxinsuuu/EvidSupportSUT.git",
    file:"src/genai_support/integrations/persistence.py"},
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
      const evidence = "b".repeat(64), permit = randomUUID(), verdict = "SCOPED_REEVALUATION_ADMISSION_PRESERVED";
      const rule = selected.bundle.materials.find(material => material.material_ref === "rule:R6")!;
      const audit = { status: "HISTORICAL_REPAIR_RECHECK_AUDITED", run_status: "STOPPED", pending_reconciliation: false,
        final_eligible: false, release_authorized: false, business_executed: false, model_decisions: ["raw private response"],
        qa_observations: { rows: [{}, {}] },
        scope: { status: verdict, verdict, read_status: "REPAIR_RECHECK_READ_COMPLETE", remaining_materials: 0, full_coverage: false,
          final_eligible: false, release_authorized: false, review_run_id: randomUUID(), evidence_digest: evidence, permit_id: permit,
          requirement_ref: "R6", obligation_ref: "R6:NEW_FACTS_NEW_ASSESSMENT", baseline: selected.task.comparison.baseline,
          current_candidate: selected.task.comparison.candidate,
          closure: { business_verdict: verdict, candidate_sha: candidate, permit_id: permit, evidence_digest: evidence, release_authorized: false } },
        native_qa_subject: { schema_version: 1, kind: "LOCAL_NATIVE_QA_READBACK", tenant_id: selected.task.tenant_id,
          project_id: selected.task.project_id, product_id: profile.product, repository_url: url, business_pack: selected.task.business_pack,
          observation_field: "new_job_created", rule_material_ref: rule.material_ref, rule_sha256: rule.sha256 } };
      const match = (original: Record<string, unknown> = audit, reader = { async readPullRequest() { return snapshot; } }) =>
        previewNativeR6Evidence(first, reader, snapshot.pull_request, async () => original);
      const observed = await match();
      assert.equal(observed.status,"GITHUB_CURRENT_R6_OBSERVATION_MATCHED");
      assert.equal(observed.scoped_verdict,verdict);
      assert.equal(observed.evidence_digest,evidence);
      assert.equal(observed.evidence_origin,"INDEPENDENT_LOCAL_NATIVE_QA");
      assert.equal(observed.repair_origin,"LOCAL_REPAIR_RECHECK");
      assert.equal(observed.current_candidate_coverage_updated,false);
      assert.equal(observed.check_published,false);
      assert.equal(observed.final_eligible,false);
      assert.doesNotMatch(JSON.stringify(observed), /raw private response/);
      const approvedRef = "c".repeat(64), replayDigest = "6".repeat(64);
      const githubAudit = { ...audit, status: "GITHUB_NATIVE_REPAIR_FOLLOWUP_AUDITED", execution_permission_now: "REVOKED",
        scope: { ...audit.scope, read_status: "NATIVE_RECHECK_ORIGINALS_VERIFIED" },
        native_qa_subject: { ...audit.native_qa_subject, schema_version: 2, kind: "GITHUB_R6_NATIVE_QA_READBACK",
          original_pr: selected.task.source, profile_sha256: first.projectProfileSha256 },
        repair_dispatch: { reviewed_object_digest: approvedRef } };
      const attachment = { approval_id: approvedRef, candidate_sha: candidate, candidate_tree: candidateTree,
        trial_id: "r6-replay-" + "e".repeat(24), evidence_sha256: replayDigest };
      let replayReads = 0, currentHead = snapshot;
      const replay = { attachment, async read() {
        replayReads++;
        return { ...attachment, status: "SCOPED_COUNTEREXAMPLE", requirement_ref: "R6",
          profile: "R6_ORIGINAL_REQUEST_AFTER_REEVALUATION_V1",
          observations: (["late_usage", "post_claim_usage"] as const).map((name,index) => ({
            case: name, observed_job_role: "J2" as const, original_snapshot_unchanged: true, original_claim_unchanged: true,
            no_new_jobs_deliveries_or_model_calls: true, failed_checks: ["ordinary_retries_reuse_original_job"],
            operation_ref: String(index).repeat(64), replay_receipt_sha256: replayDigest, observation_sha256: replayDigest,
          })),
          current_candidate_coverage_updated: false, final_eligible: false, release_authorized: false } as const;
      } };
      const reader = { async readPullRequest() { return currentHead; } };
      const pair = await previewNativeR6Evidence(first, reader, 5, async () => githubAudit, replay);
      assert.equal(pair.repair_origin, "GITHUB_PULL_REQUEST_REPAIR");
      assert.equal(pair.scoped_verdict, verdict);
      assert.deepEqual(pair.post_reevaluation_replay?.cases.map(row => row.returned_job), ["J2","J2"]);
      assert.equal(pair.post_reevaluation_replay?.status, "SCOPED_COUNTEREXAMPLE");
      assert.equal(pair.check_published, false);
      assert.equal(pair.release_authorized, false);
      const mismatched = { ...replay, attachment: { ...attachment, candidate_tree: target } };
      await assert.rejects(previewNativeR6Evidence(first, reader, 5, async () => githubAudit, mismatched),
        /GITHUB_NATIVE_R6_POST_REPLAY_SCOPE_MISMATCH/);
      await assert.rejects(previewNativeR6Evidence(first, reader, 5, async () => audit, replay),
        /GITHUB_NATIVE_R6_POST_REPLAY_SCOPE_MISMATCH/);
      assert.equal(replayReads, 1);
      const localAudit = { ...audit, repair_dispatch: githubAudit.repair_dispatch };
      const localPair = await previewNativeR6Evidence(first, reader, 5, async () => localAudit, replay);
      assert.equal(localPair.repair_origin, "LOCAL_REPAIR_RECHECK");
      assert.equal(localPair.post_reevaluation_replay?.evidence_sha256, replayDigest);
      assert.equal(localPair.check_published, false);
      await assert.rejects(previewNativeR6Evidence(first, reader, 5, async () => localAudit,
        { ...replay, attachment: { ...attachment, approval_id: "1".repeat(64) } }),
        /GITHUB_NATIVE_R6_POST_REPLAY_SCOPE_MISMATCH/);
      assert.equal(replayReads, 2);
      await assert.rejects(previewNativeR6Evidence(first, reader, 5, async () => githubAudit, {
        attachment, async read() {
          const result = await replay.read();
          currentHead = { ...snapshot, candidate_sha: target };
          return result;
        },
      }), /GITHUB_PR_SNAPSHOT_MOVED/);
      const draft = { ...snapshot, draft: true };
      await assert.rejects(prepare(first, draft), /GITHUB_REVIEW_SNAPSHOT_NOT_ADMISSIBLE/);
      const draftAdvisory=new GitHubReleaseAssembler({...options, request, changeIntents:catalog, allowDraftAdvisory:true});
      assert.equal(draftAdvisory.scope.scope_sha256,first.scope.scope_sha256);
      assert.notEqual(draftAdvisory.scope.profile_sha256,first.scope.profile_sha256);
      const prerequisite=new GitHubReleaseAssembler({...options,request,changeIntents:catalog,planningPrerequisiteReads:"SINGLE_WINDOW_V1"});
      assert.equal(prerequisite.scope.scope_sha256,first.scope.scope_sha256);
      assert.notEqual(prerequisite.scope.profile_sha256,first.scope.profile_sha256);
      assert.equal((await prepare(draftAdvisory,draft)).inputs.task.comparison.candidate.commit,candidate);
      const draftEvidence = await match(audit, { async readPullRequest() { return draft; } });
      assert.equal(draftEvidence.evidence_digest, evidence);
      assert.notEqual(draftEvidence.snapshot_sha256, observed.snapshot_sha256);
      await assert.rejects(match({ ...audit, native_qa_subject: { ...audit.native_qa_subject, tenant_id: "different-tenant" } }),
        /GITHUB_NATIVE_R6_SUBJECT_MISMATCH/);
      await assert.rejects(match({ ...audit, scope: { ...audit.scope,
        current_candidate: { ...audit.scope.current_candidate, tree: "a".repeat(40) } } }), /GITHUB_NATIVE_R6_SUBJECT_MISMATCH/);
      await assert.rejects(match({ ...audit, native_qa_subject: { ...audit.native_qa_subject, rule_sha256: "0".repeat(64) } }),
        /GITHUB_NATIVE_R6_REQUIREMENT_MISMATCH/);
      await assert.rejects(match({ ...audit, pending_reconciliation: true }), /GITHUB_NATIVE_R6_ORIGINALS_UNSETTLED/);
      // 原生修复结果可读回自己的 PR，仍须核对关闭许可、原 PR 和注册项目的独立指纹。
      assert.equal((await match(githubAudit)).repair_review_ref, githubAudit.repair_dispatch.reviewed_object_digest);
      await assert.rejects(match({ ...githubAudit, execution_permission_now: "ACTIVE" }),
        /GITHUB_NATIVE_R6_ORIGINALS_UNSETTLED/);
      await assert.rejects(match({ ...githubAudit, native_qa_subject: { ...githubAudit.native_qa_subject,
        original_pr: { ...selected.task.source, pull_request: 6 } } }), /GITHUB_NATIVE_R6_SUBJECT_MISMATCH/);
      await assert.rejects(match({ ...githubAudit, native_qa_subject: { ...githubAudit.native_qa_subject,
        profile_sha256: first.scope.profile_sha256 } }), /GITHUB_NATIVE_R6_SUBJECT_MISMATCH/);
      await assert.rejects(match({ ...githubAudit, scope: { ...githubAudit.scope,
        closure: { ...githubAudit.scope.closure, candidate_sha: target } } }), /GITHUB_NATIVE_R6_CLOSURE_MISMATCH/);
      let nativeReads=0;
      await assert.rejects(match(audit,{ async readPullRequest() {
        return nativeReads++===0?snapshot:{ ...snapshot, target_sha: baseline };
      } }), /GITHUB_PR_SNAPSHOT_MOVED/);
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
      // 恢复到相同 Git 树仍有新提交身份。证据预览保留两侧身份，普通规划入口继续拒绝空差异。
      git(repository, "switch", "--quiet", "--detach", baseline);
      git(repository, "-c", "user.name=Review Test", "-c", "user.email=review@example.invalid",
        "commit", "--allow-empty", "-qm", "restore baseline contents");
      const restored = git(repository, "rev-parse", "HEAD");
      const readback = new GitHubReleaseAssembler({ ...options, request, source:{ repositoryUrl: url,
        async fetchCommits(path, commits) {
          git(path, "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", repository, ...commits);
        } } });
      const equalTrees = { revision: 1, ...readback.scope,
        snapshot: { ...snapshot, target_sha: baseline, candidate_sha: restored } };
      await assert.rejects(readback.prepare(equalTrees,null),/INVALID_RELEASE_BUNDLE/);
      const restoredInputs=await readback.prepare(equalTrees,null,"GITHUB_NATIVE_EVIDENCE_PREVIEW");
      assert.notEqual(restoredInputs.task.comparison.baseline.commit,restoredInputs.task.comparison.candidate.commit);
      assert.equal(restoredInputs.task.comparison.baseline.tree,restoredInputs.task.comparison.candidate.tree);
      assert.deepEqual(restoredInputs.bundle.changes,[]);
      assert.deepEqual(await readdir(staging), []);
    });

    await t.test("签名投递到实际 LangGraph，再以 PostgreSQL 原操作对账 Check", { skip: !databaseUrl || !graphPython }, async () => {
      const callsBefore = fetchCount;
      const pr = randomInt(1000, 2 ** 31 - 1);
      await runLocalReview(assembler, admission, { installation_id: "11", repository_id: profile.repo, pull_request: pr,
        state: "open", draft: false, candidate_sha: candidate, target_sha: target,
        target_ref: "refs/heads/main", source_repository_id: profile.repo }, baseline, () => fetchCount - callsBefore);
    });
    if (profile.product === "evid-support") for(const draft of [false,true]) await t.test(
      draft ? "显式启用 Draft 咨询 Check，阶段计划仍等待 PR 就绪" : "原 PR 阶段计划通过只读 QA 预览，版本和安装变化失效",
      { skip: !databaseUrl || !graphPython }, async () => {
      const installation = String(randomInt(1000, 2 ** 31 - 1));
      const installed = new ProjectReviewAdmission({ ...admission.profile, repository: { kind: "GITHUB_PULL_REQUEST",
        installation_id: installation, repository_id: profile.repo, repository_url: url, allowed_target_refs: ["refs/heads/main"] } });
      const planned = new GitHubReleaseAssembler({ ...options, admission: installed, phasePlanning: true, allowDraftAdvisory:draft,
        ...(draft?{planningPrerequisiteReads:"SINGLE_WINDOW_V1"} as const:{}), request: { ...options.request,
        requirements: [{ id: "R6", kind: "PRESERVE", statement: "Preserve explicit reassessment when facts change.",
          material_ref: "rule:R6", authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "test-owner" }] } });
      const callsBefore = fetchCount;
      await runLocalReview(planned, installed, { installation_id: installation, repository_id: profile.repo,
        pull_request: randomInt(1000, 2 ** 31 - 1), source_repository_id: profile.repo, state: "open", draft,
        candidate_sha: candidate, target_sha: target, target_ref: "refs/heads/main" }, baseline, () => fetchCount - callsBefore, true);
    });
    if (profile.product === "evid-support") await t.test("登记的 PR 能规划重评后重放，原受理义务仍待核对", async t => {
      const install = String(randomInt(1000, 2 ** 31 - 1));
      const installed = new ProjectReviewAdmission({ ...admission.profile, repository: { kind: "GITHUB_PULL_REQUEST",
        installation_id: install, repository_id: profile.repo, repository_url: url, allowed_target_refs: ["refs/heads/main"] } });
      // 新工况只改变原键查询的返回关系，生成真正独立的基线/候选 Git 对象。
      git(repository, "switch", "--quiet", "--detach", baseline);
      const oldOperation = `class IntegrationStore:
    def operation(self, key):
        with self.connect() as conn:
            row = conn.execute('SELECT job_id FROM operation_keys WHERE key=%s', (key,)).fetchone()
            return dict(row) if row else None
`;
      await writeFile(sourceFile, oldOperation);
      const replayBase = commit("Keep the job recorded for an operation key");
      const replayTarget = target;
      await writeFile(sourceFile, oldOperation.replace("            return dict(row) if row else None", `            if row:
                current = conn.execute('SELECT latest.job_id FROM support_jobs original JOIN support_jobs latest ON latest.ticket_id = original.ticket_id WHERE original.job_id=%s ORDER BY latest.ticket_revision DESC LIMIT 1', (row['job_id'],)).fetchone()
                if current:
                    row['job_id'] = current['job_id']
            return dict(row) if row else None`));
      const replayCandidate = commit("Read latest assessment when replaying an operation");
      let assemblies = 0;
      const launch: ReviewAssemblyOptions = { ...options, admission: installed, source: { repositoryUrl: url,
        async fetchCommits(path, commits) {
          assemblies++;
          git(path, "-c", "protocol.file.allow=always", "fetch", "--quiet", "--no-tags", repository, ...commits);
        } }, phasePlanning: true, request: { ...options.request,
        requirements: [{ id: "R6", kind: "PRESERVE", statement: "The original key continues to return its original Job after J2.",
          material_ref: "rule:R6", authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "test-owner" }] } };
      const defaultApp = new GitHubReleaseAssembler(launch);
      const offApp = new GitHubReleaseAssembler({ ...launch, postReevaluationPlanning: false });
      const replayApp = new GitHubReleaseAssembler({ ...launch, postReevaluationPlanning: true });
      assert.deepEqual(defaultApp.scope, offApp.scope);
      assert.notEqual(defaultApp.scope.profile_sha256, replayApp.scope.profile_sha256);
      assert.throws(() => new GitHubReleaseAssembler({ ...launch, phasePlanning: false, postReevaluationPlanning: true }),
        /GITHUB_ASSEMBLY_PROJECT_INVALID/);
      const snapshot: GitHubPullRequestSnapshot = { installation_id: install, repository_id: profile.repo,
        pull_request: randomInt(1000, 2 ** 31 - 1), source_repository_id: profile.repo, state: "open", draft: false,
        candidate_sha: replayCandidate, target_sha: replayBase, target_ref: "refs/heads/main" };
      for (const [instance, enabled] of [[defaultApp, false], [replayApp, true]] as const) {
        const inputs = await instance.prepare({ snapshot, revision: 1, ...instance.scope }, null);
        const replay = inputs.bundle.planning_contracts?.find(row => row.capability_ref === "experiment.post_reevaluation_replay");
        assert.equal(Boolean(replay), enabled);
        if (replay) assert.equal(replay.dispatch_enabled, false);
        assert.equal(inputs.task.comparison.baseline.commit, replayBase);
        assert.equal(inputs.task.comparison.candidate.commit, replayCandidate);
      }
      await t.test("签名 PR → Graph 选择 R6 重放 → QA 读取与人员交接", { skip: !databaseUrl || !graphPython }, async () => {
        const before = assemblies;
        await runLocalReview(replayApp, installed, snapshot, replayTarget, () => assemblies - before, "post-replay");
      });
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function runLocalReview(assembler: GitHubReleaseAssembler, admission: ProjectReviewAdmission,
  original: GitHubPullRequestSnapshot, newTarget: string, assemblies: () => number,
  planPhase: boolean | "post-replay" = false): Promise<void> {
  const inbox = new GitHubInbox(databaseUrl!);
  const reviews = new GitHubReviewStore(inbox);
  const publications = new GitHubPublicationStore(inbox);
  let snapshot = original;
  let modelRequests = 0, postCount = 0;
  let beforeModelResponse:(()=>Promise<void>)|undefined;
  let beforeModelIdentity:(()=>Promise<void>)|undefined;
  const prerequisitePolicy=assembler.planningPrerequisiteReads;
  // 夹具源码结构只有一页。Draft 路径自动取证，已就绪的对照路径保留原模型 READ。
  const plannedCalls=prerequisitePolicy ? 5 : 6;
  let published: AdvisoryCheck | undefined;
  // GitHub 与模型提供方使用固定替身；HTTP、Git 对象、装配器、数据库与 LangGraph 都是真实执行。
  const model = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/tags") {
      if(beforeModelIdentity)await beforeModelIdentity();
      res.end(JSON.stringify({ models: [{ name: "github-test-model", digest: "4".repeat(64) }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    modelRequests++;
    if(beforeModelResponse)await beforeModelResponse();
    const wire = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const context = JSON.parse(wire.messages[1].content).context_view as Json;
    const phaseStep=modelRequests+(prerequisitePolicy&&modelRequests>=3 ? 1 : 0);
    const action = planPhase ? phaseDecision(context, phaseStep, planPhase === "post-replay") : { action_kind: "STOP", payload: { reason: "The release request has no approved verification requirements." },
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
    ...(prerequisitePolicy?{planningPrerequisiteReads:prerequisitePolicy}:{}),
    registeredProject: admission.profile, model: { name: "github-test-model", digest: "4".repeat(64), timeoutMs: 5000,
      maxOutputTokens: 800, endpoint: `http://127.0.0.1:${(model.address() as AddressInfo).port}` },
    registeredRunFence: { admit: reviews.admitRuntime.bind(reviews), mayDispatch: reviews.runtimeMayDispatch.bind(reviews),
      leaseCurrent:reviews.runtimeLeaseCurrent.bind(reviews) } });
  const runtimeServer = createVerifyServer(runtime);
  const secret = "local-signed-webhook-for-graph-integration";
  const receiver = createGitHubApp({ inbox, webhookSecret: secret, isInstalledProject: () => true,
    lifecycle: { registeredRepositories: installation => installation === original.installation_id ? [original.repository_id] : [],
      recordRemoval: (delivery, repos) => reviews.recordInstallationRemoval(delivery, repos) } });
  const removalId = randomUUID();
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
  const enqueue = async (action:"synchronize"|"ready_for_review"="synchronize") => {
    const id = randomUUID();
    sent.push(id);
    const payload = JSON.stringify({ action, number: original.pull_request,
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
      limits: { model_calls: planPhase ? 7 : 4, reads: planPhase ? 3 : 1, no_progress: 2, plan_repairs: 0 } }]]), tokenKey, lifetime.signal);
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
    const end = await runtime.reconcileProjection(first.run_id);
    assert.equal(end["status"], planPhase ? "PLANNED" : "STOPPED", JSON.stringify(end.latest_feedback));
    assert.equal(modelRequests, planPhase ? plannedCalls : 1);
    const prerequisiteReads=(end.read_receipts as Json[]).filter(row=>row.read_origin==="PLANNING_PREREQUISITE");
    assert.equal(prerequisiteReads.length,prerequisitePolicy ? 1 : 0);
    if(prerequisiteReads.length)assert.match(String(prerequisiteReads[0]!.material_ref),/^structure:/);
    assert.equal(end["stop_reason"], planPhase ? "SCOPED_PLAN_ACCEPTED" : "The release request has no approved verification requirements.");
    assert.deepEqual(end["current_candidate_coverage"], []);
    const usage = (await runtime.store.pool.query("SELECT applied,usage FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id", [first.run_id])).rows[0];
    assert.deepEqual([usage.applied, usage.usage.prompt_tokens, usage.usage.output_tokens], [true, 42, 23]);

    const publish = () => publishNextAdvisory(publications, new Map([[profile, github]]), new Map([[scope, github]]));
    assert(await publish());
    assert(published);
    assert.match(published.summary, /Business verification `NOT_RUN`/);
    if(original.draft)assert.match(published.summary,/Draft pull request advisory/);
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

    const preview = (reader = github, reviewScope = assembler.scope) =>
      previewCurrentPhasePlan(inbox, reader, admission, reviewScope, original.pull_request);
    if (planPhase === "post-replay") {
      const result = await readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request);
      const phase = result.summary;
      assert.equal(phase.review_run_id, first.run_id);
      assert.equal(phase.observation_field, "original_job_reused");
      assert.equal(phase.main_case, "after_reevaluation");
      assert.equal(phase.control_case, "before_reevaluation");
      assert.equal(phase.execution_authorized, false);
      assert.equal(phase.business_verification, "NOT_RUN");
      assert.ok((result.draft.binding.scope.sibling_obligations_without_a_plan as Json[])
        .some(row => row.obligation_ref === "R6:NEW_FACTS_NEW_ASSESSMENT"));
      await exerciseWorkbenchQA(inbox, phase, admission.profile,
        async () => (await readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request)).draft,
        moved => { snapshot = moved ? { ...original, target_sha: newTarget } : original; });
      const subject = result.draft.native_source.plan_basis.task.comparison;
      const side = (label: "baseline" | "candidate", marker: string, preserved: boolean) => ({ ...subject[label],
        trial_id: "r6-replay-" + marker.repeat(24), originals_sha256: marker.repeat(64),
        scenario_specs_sha256: "4".repeat(64), recorded_executor_sha256: "5".repeat(64),
        observations: ["late_usage", "post_claim_usage"].map(label =>
          ({ case: label, before_reevaluation: true, after_reevaluation: preserved,
            early_operation_ref: digest([marker, label, "early"]), early_receipt_sha256: "6".repeat(64),
            late_operation_ref: digest([marker, label, "late"]), late_receipt_sha256: "7".repeat(64) })) });
      const packet = { schema_version: 1, status: "POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS", run_id: phase.review_run_id,
        baseline_sha: phase.baseline_sha, candidate_sha: phase.candidate_sha, scope: "GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN",
        executed_by_this_plan: true, final_eligible: false, release_authorized: false, current_candidate_coverage: [],
        execution_permit_id: randomUUID(), execution_permit_binding_sha256: "1".repeat(64),
        accepted_plan_binding_sha256: "2".repeat(64),
        github_approval: { approval_binding_sha256: "3".repeat(64), source: result.draft.binding.source },
        sides: { baseline: side("baseline","a",true), candidate: side("candidate","b",false) },
        before_reevaluation_control_preserved: true, scoped_counterexample: true, forecast_matched: { baseline: true, candidate: false } };
      const witness = (value: Json) => ({ result: { ...value, readback_sha256: digest(value) },
        parent_bundle_sha256: result.draft.native_source.plan_basis.bundle_digest });
      const readCurrent = () => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request);
      const returned = await previewGitHubReplayResult(readCurrent, async () => witness(packet));
      assert.equal(returned.scoped_counterexample,true);
      assert.equal(returned.production_check_published,false);
      const finding = await previewGitHubReplayFinding(inbox, readCurrent, async () => witness(packet));
      assert.equal(finding.status, "GITHUB_R6_REPLAY_FINDING_READY_FOR_REVIEW");
      assert.equal(finding.finding.root_cause, "NOT_ESTABLISHED");
      assert.deepEqual(finding.finding.regression_cases, ["late_usage", "post_claim_usage"]);
      assert.equal(finding.finding.proposed_source_paths.length, 1);
      assert.equal(finding.finding.repair_authorized, false);
      const readReview = async (): Promise<NativeReplayReviewHandoff> => ({
        ...witness(packet), review_bundle_sha256: digest("child replay evidence input"),
        review: { run_id: randomUUID(), readback_sha256: returned.readback_sha256, parent_run_id: returned.review_run_id,
          requirement_ref: "R6", plan_binding_sha256: packet.accepted_plan_binding_sha256,
          execution: { origin: "THIS_PLAN" as const, permit_id: returned.execution_permit_id,
            permit_binding_sha256: returned.execution_permit_binding_sha256 },
          baseline: returned.baseline, candidate: returned.candidate, cases: [], forecast_matched: returned.forecast_matched,
          scoped_counterexample: true, final_eligible: false as const, release_authorized: false as const,
          graph: { status: "PROPOSED" as const, qa_acceptance: "NOT_EVALUATED" as const, disposition: "PROVIDED" as const,
            response_sha256: digest("child response"), mcp_read_ref: `read:${randomUUID()}` } },
      });
      const brief = parseGitHubReplayRepairBrief(await previewGitHubReplayRepairBrief(inbox, admission.profileDigest,
        finding.finding.ref, readCurrent, readReview));
      assert.equal(brief.recheck.source_result_protocol, "saas-post-reevaluation-replay-v1");
      assert.equal(brief.repair_authorized, false);
      assert.throws(() => parseGitHubRepairBrief(brief), /GITHUB_REPAIR_SOURCE_BINDING_MISMATCH/);
      await assert.rejects(previewGitHubReplayRepairBrief(inbox, admission.profileDigest, finding.finding.ref, readCurrent, async () => {
        const handoff = await readReview();
        return { ...handoff, review: { ...handoff.review, parent_run_id: randomUUID() } };
      }), /GITHUB_R6_REPLAY_REPAIR_GRAPH_MISMATCH/);
      const noRegression = { ...packet, scoped_counterexample: false,
        sides: { ...packet.sides, candidate: side("candidate", "b", true) },
        forecast_matched: { baseline: false, candidate: false } };
      assert.equal((await previewGitHubReplayFinding(inbox, readCurrent, async () => witness(noRegression))).status,
        "GITHUB_R6_REPLAY_NO_SCOPED_FINDING", "模型预测失配不能当成业务反例");
      const reusedOperation = { ...packet, sides: { ...packet.sides, candidate: { ...packet.sides.candidate,
        observations: packet.sides.candidate.observations.map(row =>
          ({ ...row, early_operation_ref: packet.sides.baseline.observations[0]!.early_operation_ref })) } } };
      await assert.rejects(previewGitHubReplayFinding(inbox, readCurrent, async () => witness(reusedOperation)),
        /GITHUB_R6_REPLAY_FINDING_EVIDENCE_MISMATCH/);
      await assert.rejects(previewGitHubReplayResult(readCurrent, async () => witness({ ...packet,
        github_approval: { ...packet.github_approval, source: { ...packet.github_approval.source, pull_request: original.pull_request+1 } } })),
      /GITHUB_R6_REPLAY_RESULT_SCOPE_MISMATCH/);
      await assert.rejects(previewGitHubReplayResult(readCurrent, async () => {
        snapshot = { ...original, target_sha: newTarget };
        return witness(packet);
      }), /GITHUB_PHASE_PREVIEW_PR_CHANGED/);
      snapshot = original;
      assert.equal(modelRequests, plannedCalls);
      assert.equal(postCount, 1);
      return;
    }
    if (planPhase) {
      if(original.draft) {
        await assert.rejects(preview(),/GITHUB_PHASE_PREVIEW_SNAPSHOT_MISMATCH/);
        snapshot={...original,draft:false};
        const ready=await enqueue("ready_for_review");
        assert.equal(ready.revision,first.revision+1);
        assert.notEqual(ready.run_id,first.run_id,"就绪之后使用新审查身份，不能继承草稿计划");
        assert.equal((await auditLiveAdvisory(inbox,github,scope,proof)).status,"GITHUB_REVIEW_SUPERSEDED");
        assert.equal(modelRequests,plannedCalls);
        assert.equal(postCount,1);
        return;
      }
      const frozen=(await reviews.currentReview(key,scope))!;
      const saved=await inbox.pool.query<{inputs:FrozenReviewInputs}>(
        "SELECT inputs FROM egap_github_app.review_runs WHERE run_id=$1",[frozen.run_id]);
      const inputs=saved.rows[0]!.inputs;
      const contract=inputs.bundle.planning_contracts!.find(row=>row.capability_ref==="experiment.usage_reassessment")!;
      // 使用这次真实装配的身份，模拟受信 Runtime 的阶段缺口回执；不发起第二次远端发布。
      const binding={kind:"STAGE_MISSING",requirement_ref:"R6",baseline_sha:inputs.bundle.baseline_sha,
        candidate_sha:inputs.bundle.candidate_sha,diff_ref:inputs.bundle.changes[0]!.diff_material_ref,
        contract_ref:contract.id,contract_digest:digest(contract),capability_ref:contract.capability_ref,
        stage_scope:{stage_ref:"retry",after_stage_ref:"observe.j2",registered_stage_order:contract.stages}};
      const reportGap=(details:Json)=>advisoryReport(frozen,inputs,{...end,status:"BLOCKED",stop_reason:"CAPABILITY_GAP",
        operations:[{status:"COMPLETED",action_kind:"NOVEL_CHECK",result:{status:"PROPOSED_ONLY",trusted_capability_gap:false,
          proposal:{objective:"private-test-model-detail"},
          capability_gap_assessment:{status:"INTERFACE_LIMIT_IDENTIFIED",execution_authorized:false,binding:details}}}]});
      const scoped=reportGap(binding);
      assert.match(scoped.summary,/R6.*retry.*observe\.j2/);
      assert.match(scoped.summary,/Business verification `NOT_RUN`/);
      assert.doesNotMatch(scoped.summary,/private-test-model-detail/);
      for(const drift of [{candidate_sha:"f".repeat(40)},
        {stage_scope:{...binding.stage_scope,stage_ref:"private-stage-name"}},
        {stage_scope:{...binding.stage_scope,after_stage_ref:"seal"}},
        {stage_scope:{stage_ref:"retry",after_stage_ref:"observe.j2"}}]){
        const rejected=reportGap({...binding,...drift});
        assert.match(rejected.summary,/could not complete under the registered scope/);
        assert.doesNotMatch(rejected.summary,/requires|private-stage-name|private-test-model-detail/);
      }
      const structure=inputs.bundle.materials.find(m=>m.material_ref===inputs.bundle.changes[0]!.source_structure_material_ref)!;
      const registeredGap={requirement_ref:"R6",baseline_sha:inputs.bundle.baseline_sha,candidate_sha:inputs.bundle.candidate_sha,
        business_outcome_observed:false,diff_ref:inputs.bundle.changes[0]!.diff_material_ref,required_contrast:"private-input-example",
        registered_interface_limits:[{kind:"INPUT_VALUE_UNSUPPORTED",capability_ref:contract.capability_ref,contract_digest:digest(contract),
          material_ref:structure.material_ref,source_sha256:structure.sha256,requirement_ref:"R6",required_contrast:"private-input-example",
          proof:"private-source-expression",required_value:"private-case",input_name:"case"}]};
      const timeoutReport=(gap:Json)=>advisoryReport(frozen,inputs,{...end,status:"BLOCKED",stop_reason:"MODEL_EXECUTION_UNCERTAIN",
        registered_contrast_limitations:[gap]});
      const limited=timeoutReport(registeredGap);
      assert.match(limited.summary,/decision could not be confirmed/);
      assert.match(limited.summary,/experiment\.usage_reassessment.*required comparison.*R6/);
      assert.match(limited.summary,/Business verification `NOT_RUN`/);
      assert.doesNotMatch(limited.summary,/private-input-example|private-source-expression|private-case/);
      for(const invalid of [{...registeredGap,business_outcome_observed:true},{...registeredGap,baseline_sha:"a".repeat(40)},
        {...registeredGap,registered_interface_limits:[{...registeredGap.registered_interface_limits[0],source_sha256:"0".repeat(64)}]},
        {...registeredGap,registered_interface_limits:[{...registeredGap.registered_interface_limits[0],contract_digest:"0".repeat(64)}]}]){
        assert.match(timeoutReport(invalid).summary,/could not complete under the registered scope/);
        assert.doesNotMatch(timeoutReport(invalid).summary,/required comparison/);
      }
      const phase = await preview();
      assert.equal(phase.status, "GITHUB_PHASE_PLAN_READY_FOR_QA_PREVIEW");
      assert.equal(phase.review_run_id, first.run_id);
      assert.equal(phase.candidate_sha, original.candidate_sha);
      assert.equal(phase.obligation_ref, "R6:NEW_FACTS_NEW_ASSESSMENT");
      assert.equal(phase.business_verification, "NOT_RUN");
      assert.equal(phase.execution_authorized, false);
      assert.equal(phase.release_authorized, false);
      assert.doesNotMatch(JSON.stringify(phase), /PRIVATE_PR_TEXT|private-test-model-detail/);
      await exerciseWorkbenchQA(inbox, phase, admission.profile,
        async () => (await readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request)).draft,
        moved => { snapshot = moved ? { ...original, target_sha: newTarget } : original; });
      await exerciseNativePhasePreview(() => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request),
        moved => { snapshot = moved ? { ...original, target_sha: newTarget } : original; });
      await exerciseNativeResultFence(inbox, assembler.scope,
        await readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, original.pull_request));
      await assert.rejects(preview(github, { ...assembler.scope, profile_sha256: "0".repeat(64) }), /NO_CURRENT_PLAN/);
      // 内容相同的候选移动到另一个目标提交时，旧计划也不能进入当前 QA 视图。
      let reads = 0;
      const moved = { ...github, async readPullRequest() { return reads++ === 0 ? original : { ...original, target_sha: newTarget }; } };
      await assert.rejects(preview(moved), /GITHUB_PHASE_PREVIEW_PR_CHANGED/);
      assert.equal(reads, 2);
      const originalDraft = (await inbox.pool.query<{ id: string; raw_response: string }>(
        "SELECT id,raw_response FROM verify_runtime.calls WHERE run_id=$1 AND proposal->>'action_kind'='PLAN_DRAFT'",
        [first.run_id])).rows[0]!;
      try {
        await inbox.pool.query("UPDATE verify_runtime.calls SET raw_response=$2 WHERE id=$1",
          [originalDraft.id, '{"model":"unrelated","done":true,"message":{"content":"{}"}}']);
        await assert.rejects(preview(), /GITHUB_PHASE_PREVIEW_MODEL_RESPONSE_MISMATCH/);
      } finally {
        await inbox.pool.query("UPDATE verify_runtime.calls SET raw_response=$2 WHERE id=$1", [originalDraft.id, originalDraft.raw_response]);
      }
      const revoke = { ...github, async readPullRequest() {
        if (reads++ === 3) {
          const payload = JSON.stringify({ action: "removed", installation: { id: Number(original.installation_id) },
            repository_selection: "selected", repositories_removed: [{ id: Number(original.repository_id) }] });
          const removed = await receiver.inject({ method: "POST", url: "/webhooks/github", payload, headers: {
            "content-type": "application/json", "x-github-event": "installation_repositories", "x-github-delivery": removalId,
            "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(payload).digest("hex"),
          } });
          assert.deepEqual(removed.json(), { receipt: "RECORDED" });
        }
        return original;
      } };
      await assert.rejects(preview(revoke), /GITHUB_PHASE_PREVIEW_REVIEW_CHANGED/);
      assert.equal(modelRequests, 6, "读取以及失败均不发起新的模型调用");
      assert.equal(postCount, 1);
      return;
    }
    await assert.rejects(preview(), /GITHUB_PHASE_PREVIEW_NO_CURRENT_PLAN/);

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
    // 模型已经收到请求，再由新的签名投递更换目标。只有原 Run 能保存这次消耗。
    // 完成响应不能在旧 Graph 产生可执行提案，也不能推进新 PR 的覆盖。
    let newerRun="",late:Json|undefined;
    beforeModelResponse=async()=>{
      beforeModelResponse=undefined;snapshot={...original,target_sha:newTarget};
      newerRun=(await enqueue()).run_id;
    };
    assert(await plan(async(id,bearer)=>{
      const s=await runtime.reconcileProjection(id);
      late=await runtime.decide(id,{command_id:String(s.next_command_id),based_on_decision_revision:Number(s.decision_basis_revision)},bearer.split(".")[1]);
    }));
    assert.notEqual(newerRun,"");assert.notEqual(newerRun,back.run_id);
    assert.equal(late?.status,"COMPLETED");assert.equal(late.run_status,"CANCELLED");assert(!Object.hasOwn(late,"proposal"));
    const discarded=await runtime.reconcileProjection(back.run_id);
    assert.equal(discarded.stop_reason,"REGISTERED_REVIEW_SUPERSEDED");assert.equal(discarded.model_calls_used,1);
    assert.equal(discarded.pending_decision,null);assert.deepEqual(discarded.current_candidate_coverage,[]);
    const costs=await inbox.pool.query("SELECT status,applied,raw_response IS NOT NULL AS captured,usage->>'prompt_tokens' AS input,usage->>'output_tokens' AS output FROM verify_runtime.calls WHERE run_id=$1",[back.run_id]);
    assert.deepEqual(costs.rows,[{status:"COMPLETED",applied:false,captured:true,input:"42",output:"23"}]);
    assert.equal(modelRequests,3);assert.equal(postCount,1);
    // 已预留，还在只读查询模型身份：新的签名 PR 投递到达后，旧提示词一次也不能发出。
    let preflight:Json|undefined,replaced="";
    assert(await plan(async(id,bearer)=>{
      assert.equal(id,newerRun);
      const s=await runtime.reconcileProjection(id);
      beforeModelIdentity=async()=>{
        beforeModelIdentity=undefined;snapshot=original;replaced=(await enqueue()).run_id;
      };
      preflight=await runtime.decide(id,{command_id:String(s.next_command_id),based_on_decision_revision:Number(s.decision_basis_revision)},bearer.split(".")[1]);
    }));
    assert.notEqual(replaced,"");assert.notEqual(replaced,newerRun);
    assert.equal(preflight?.status,"CANCELLED");assert.equal(preflight.run_status,"CANCELLED");assert.equal(modelRequests,3);
    const outstanding=(await inbox.pool.query("SELECT c.status,c.preparations,c.raw_response,c.usage,o.status outbox FROM verify_runtime.calls c JOIN verify_runtime.outbox o USING(id) WHERE c.run_id=$1",[newerRun])).rows;
    assert.deepEqual(outstanding,[{status:"CANCELLED",preparations:1,raw_response:null,usage:null,outbox:"CANCELLED"}]);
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
    if (planPhase) {
      await inbox.pool.query("DELETE FROM egap_github_app.repository_access WHERE installation_id=$1 AND repository_id=$2",
        [original.installation_id, original.repository_id]);
      await inbox.pool.query("DELETE FROM egap_github_app.installation_removals WHERE delivery_id=$1", [removalId]);
    }
    await runtime.close(); await inbox.close();
  }
}

/** 当前 PR 父记录真实锁定。子结果只允许同一绑定领取，撤销后即使父指针还未消费新投递也停止派发。 */
async function exerciseNativeResultFence(inbox: GitHubInbox, scope: ReviewScope,
  plan: Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>) {
  const store = new GitHubPhaseResultReviewStore(inbox);
  await store.migrate();
  const basis = plan.draft.native_source.plan_basis;
  const registration = { run_id: randomUUID(), parent_run_id: plan.summary.review_run_id, permit_id: randomUUID(),
    scope_sha256: scope.scope_sha256, profile_sha256: scope.profile_sha256, snapshot_sha256: plan.draft.binding.snapshot_sha256,
    parent_bundle_digest: basis.bundle_digest, native_evidence_digest: "7".repeat(64), task: basis.task };
  const first = await store.claim(registration);
  try {
    const { run_id: id, task } = registration, scopeId = scope.scope_sha256;
    const old = store.fence(first);
    await assert.rejects(store.claim(registration), /GITHUB_RESULT_REVIEW_LEASE_UNAVAILABLE/);
    await inbox.transaction(async client => {
      assert.equal(await old.admit(client, id, scopeId, task, randomUUID()), false);
      assert.equal(await old.admit(client, id, scopeId, task, first.lease_id), true);
      assert.equal(await old.mayDispatch(client, id, scopeId), true);
    });
    await store.release(first);
    await assert.rejects(store.claim({ ...registration, run_id: randomUUID() }), /GITHUB_RESULT_REVIEW_LEASE_UNAVAILABLE/);
    const recovery = { previous_run_id: registration.run_id, model_call_id: randomUUID(), reason: "MODEL_EXECUTION_UNCERTAIN" } as const;
    await assert.rejects(store.claim({ ...registration, run_id: randomUUID(), recovery }), /GITHUB_RESULT_RECOVERY_CALL_UNAVAILABLE/);
    await assert.rejects(store.claim({ ...registration, run_id: randomUUID(), recovery, native_evidence_digest: "8".repeat(64) }),
      /GITHUB_RESULT_RECOVERY_PREDECESSOR_UNAVAILABLE/);
    await assert.rejects(store.claim({ ...registration, native_evidence_digest: "8".repeat(64) }),
      /GITHUB_RESULT_REVIEW_LEASE_UNAVAILABLE/);
    const next = await store.claim(registration);
    const current = store.fence(next);
    await inbox.transaction(async client => {
      assert.equal(await old.leaseCurrent(client, id, scopeId, first.lease_id), false);
      assert.equal(await current.leaseCurrent(client, id, scopeId, next.lease_id), true);
    });
    await store.supersede(next);
    assert.equal(await inbox.transaction(client => current.mayDispatch(client, id, scopeId)), false);
    await store.release(next);
    await assert.rejects(store.claim(registration), /GITHUB_RESULT_REVIEW_LEASE_UNAVAILABLE/);
  } finally {
    await inbox.pool.query("DELETE FROM egap_github_app.phase_result_reviews WHERE run_id=$1", [registration.run_id]);
  }
}

/** 原生端口的受控替身 → 同一个真实 App Runtime 计划。检查缺失/false 观测和返回前的换版。 */
async function exerciseNativePhasePreview(readPlan: () => ReturnType<typeof readCurrentPhasePlanForQA>,
  moveTarget: (moved: boolean) => void) {
  const { draft, summary } = await readPlan();
  const permit = randomUUID(), binding = "1".repeat(64);
  const side = (name: "baseline" | "candidate", main: boolean) => ({
    side: name, candidate_sha: name === "baseline" ? summary.baseline_sha : summary.candidate_sha,
    run_id: summary.review_run_id, permit_id: permit, plan_binding_digest: binding,
    scoped_result: main ? "PASS_SCOPED_DETERMINISTIC_CHECKS" : "FAIL", qa_receipt: { output_sha256: "2".repeat(64) },
    plan_observations: { status: "OBSERVED", actual: { main, control: true },
      assertion: { satisfied: main, authority: "VERSION_BOUND_RULE_ASSERTION", obligation_ref: summary.obligation_ref } }
  });
  const result = { status: "GITHUB_NATIVE_PHASE_RESULT_HANDOFF_READY", original_qa_receipts_revalidated: true,
    fresh_business_execution: false, release_authorized: false, final_eligible: false, evidence_digest: "3".repeat(64),
    evidence: { authority: "GITHUB_QA_REVIEWED_NATIVE_PHASE_V1", kind: "PAIRED_PHASE_OBSERVATIONS",
      business_reexecuted: false, agent_coverage_updated: false, run_id: summary.review_run_id,
      parent_bundle_digest: draft.native_source.plan_basis.bundle_digest, baseline_sha: summary.baseline_sha,
      candidate_sha: summary.candidate_sha, github_source: draft.binding.source, plan: draft.binding.plan,
      plan_binding_digest: binding, permit_id: permit, sides: { baseline: side("baseline", true), candidate: side("candidate", false) },
      comparison: { status: "OBSERVED_PAIR", actual: { baseline: { main: true, control: true }, candidate: { main: false, control: true } } },
      private_body: "PRIVATE_NATIVE_QA" } };
  const preview = await previewGitHubNativePhaseResult(readPlan, async () => result);
  assert.equal(preview.status, "GITHUB_CURRENT_PHASE_RESULT_MATCHED");
  assert.equal(preview.candidate.assertion_satisfied, false);
  assert.equal(preview.baseline.assertion_satisfied, true);
  assert.equal(preview.final_eligible, false);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_NATIVE_QA|private-test-model-detail/);
  const settled = { ...result, execution_permission_current_status: "REVOKED" };
  const finding = { status: "SCOPED_FINDING_REGISTERED", run_id: randomUUID(), finding_ref: `finding:${randomUUID()}`,
    basis_ref: `finding-basis:${"0".repeat(64)}`, obligation_ref: String(summary.obligation_ref), candidate_sha: summary.candidate_sha,
    native_evidence_digest: result.evidence_digest, result_materials_digest: "a".repeat(64), evidence_material_refs: ["rule:R6"] } as const;
  let reads = 0;
  const readFinding: GitHubPhaseFindingReader = async (plan, permitId, evidenceDigest) => {
    assert.equal(permitId, permit);
    assert.equal(evidenceDigest, result.evidence_digest);
    assert.equal(plan.draft.binding_digest, draft.binding_digest);
    reads++;
    return { ...finding, evidence_material_refs: [...finding.evidence_material_refs] };
  };
  assert.equal((await previewGitHubNativePhaseResult(readPlan, async () => result, readFinding)).agent_finding, undefined);
  assert.equal(reads, 0);
  assert.deepEqual((await previewGitHubNativePhaseResult(readPlan, async () => settled, readFinding)).agent_finding, finding);
  assert.equal(reads, 1);
  const resultToken = randomBytes(32).toString("hex"), planOnlyToken = randomBytes(32).toString("hex");
  const readDraft = async () => (await readPlan()).draft;
  const readAccess = async () => ({ installation_id: summary.installation_id, repository_id: summary.repository_id, pull_request: summary.pull_request });
  const reader = createPhaseQAReader([{ token: resultToken, readDraft, readAccess,
    readResult: () => previewGitHubNativePhaseResult(readPlan, async () => result) },
  { token: planOnlyToken, readDraft, readAccess }]);
  try {
    const url = "/v1/scoped-phase-plan/result";
    const headers = { authorization: `Bearer ${resultToken}` };
    assert.equal((await reader.inject({ url })).statusCode, 403);
    assert.equal((await reader.inject({ url, headers: { authorization: `Bearer ${planOnlyToken}` } })).statusCode, 404);
    assert.equal((await reader.inject({ url: url + "?permit_id=other", headers })).statusCode, 400);
    assert.equal((await reader.inject({ method: "POST", url, headers })).statusCode, 404);
    assert.deepEqual((await reader.inject({ url, headers })).json(), preview);
    assert.deepEqual((await reader.inject({ url: "/v1/scoped-phase-plan", headers })).json(), draft);
  } finally { await reader.close(); }
  const missing = { ...result, evidence: { ...result.evidence,
    sides: { ...result.evidence.sides, candidate: { ...result.evidence.sides.candidate, scoped_result: "INCOMPLETE",
      plan_observations: { status: "INCOMPLETE", actual: null, assertion: null } } },
    comparison: { status: "INCOMPLETE_PAIR", actual: { baseline: { main: true, control: true }, candidate: null } } } };
  assert.equal((await previewGitHubNativePhaseResult(readPlan, async () => missing)).candidate.assertion_satisfied, null);
  await assert.rejects(previewGitHubNativePhaseResult(readPlan,
    async () => ({ ...result, evidence: { ...result.evidence, parent_bundle_digest: "4".repeat(64) } })), /RESULT_SCOPE_MISMATCH/);
  try {
    await assert.rejects(previewGitHubNativePhaseResult(readPlan, async () => {
      moveTarget(true);
      return result;
    }), /GITHUB_PHASE_PREVIEW_PR_CHANGED/);
  } finally { moveTarget(false); }
  try {
    await assert.rejects(previewGitHubNativePhaseResult(readPlan, async () => settled, async (...args) => {
      const recorded = await readFinding(...args);
      moveTarget(true);
      return recorded;
    }), /GITHUB_PHASE_PREVIEW_PR_CHANGED/);
  } finally { moveTarget(false); }
}

/** 实际 HTTP → Workbench 私有来源 → PG 人审账本。使用主集成用例真实完成的 Graph 计划。 */
async function exerciseWorkbenchQA(inbox: GitHubInbox, phase: Awaited<ReturnType<typeof previewCurrentPhasePlan>>,
  project: ProjectReviewAdmission["profile"], readDraft: Parameters<typeof createPhaseQAReader>[0][number]["readDraft"],
  moveTarget: (moved: boolean) => void) {
  // 运行已构建的相邻应用，应用间继续通过 HTTP 对接，不让 Workbench 依赖 GitHub App 的凭据或实现。
  const workbench = (file: string) => import(new URL(`../../review-workbench/dist/${file}`, import.meta.url).href);
  const { loadGitHubPhasePlanReviewSource } = await workbench("github-phase-plan-source.js");
  const { PhasePlanReviewStore } = await workbench("phase-plan-reviews.js");
  const { verifyGitHubPhaseApproval } = await workbench("github-phase-approval-cli.js");
  const directory = await mkdtemp(join(await realpath(tmpdir()), "egap-workbench-github-qa-"));
  let id: string | undefined;
  const token = randomBytes(32).toString("hex");
  let canReadHistory = true;
  const server = createPhaseQAReader([{ token, readDraft, async readAccess() {
    if (!canReadHistory) throw new GitHubAppError("GITHUB_QA_READER_ACCESS_DENIED", 403);
    return { installation_id: phase.installation_id, repository_id: phase.repository_id, pull_request: phase.pull_request };
  } }]);
  try {
    const path = "/v1/scoped-phase-plan";
    assert.equal((await server.inject({ method: "GET", url: path })).statusCode, 403);
    assert.equal((await server.inject({ method: "GET", url: path + "?pull_request=1", headers: { authorization: `Bearer ${token}` } })).statusCode, 400);
    assert.equal((await server.inject({ method: "POST", url: path, headers: { authorization: `Bearer ${token}` } })).statusCode, 404);
    const endpoint = (await server.listen({ host: "127.0.0.1", port: 0 })) + path;
    await writeFile(join(directory, "token.private"), token, { mode: 0o600 });
    const filename = join(directory, "source.private.json");
    const dsn = join(directory, "database.private");
    await writeFile(dsn, databaseUrl!, { mode: 0o600 });
    const installation = { schema_version: 1, endpoint, token_file: "token.private", tenant_id: project.tenant_id,
      project_id: project.project_id, reviewer_actor_id: "test:qa", run_id: phase.review_run_id,
      plan_binding_sha256: phase.plan_binding_sha256 };
    await writeFile(filename, JSON.stringify(installation), { mode: 0o600 });
    const source = await loadGitHubPhasePlanReviewSource(filename), review = new PhasePlanReviewStore(inbox.pool);
    await review.migrate();
    id = await review.install(source);
    const qa = { id: "test:qa", tenant_id: project.tenant_id, role: "QA", display_name: "QA" };
    const original = await review.view(id, qa);
    assert.equal(original.draft.binding.source.pull_request, phase.pull_request);
    assert.equal(original.draft.binding.scope.planned_observation.obligation_ref, phase.obligation_ref);
    assert.equal(original.draft.execution_authorized, false);
    await assert.rejects(review.view(id, { ...qa, tenant_id: "another-tenant" }), /PHASE_PLAN_REVIEW_NOT_FOUND/);
    const command = { command_id: randomUUID(), binding_digest: original.binding_digest,
      decision: "APPROVE_FOR_ADMISSION", reason: "Primary and control distinguish the R6 behavior." };
    moveTarget(true);
    assert.equal((await review.view(id, qa)).draft, null);
    await assert.rejects(review.command(id, qa, command, "DECISION"), /PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE/);
    moveTarget(false);
    const receipt = await review.command(id, qa, command, "DECISION");
    assert.equal(receipt.decision, "APPROVE_FOR_ADMISSION");
    assert.equal(receipt.execution_authorized, false);
    assert.equal(receipt.release_authorized, false);
    const verify = () => verifyGitHubPhaseApproval(["--review-config", filename, "--workbench-dsn-file", dsn,
      "--review-id", id, "--expected-draft-digest", original.binding_digest]);
    const verifyNative = (...mode: string[]) => verifyGitHubPhaseApproval([...mode,
      "--review-config", filename, "--workbench-dsn-file", dsn, "--review-id", id, "--expected-draft-digest", original.binding_digest]);
    const checked = await verify();
    assert.equal(checked.status, "GITHUB_PR_PHASE_QA_APPROVAL_CURRENT");
    assert.equal(checked.source.pull_request, phase.pull_request);
    assert.equal(checked.execution_authorized, false);
    const frozen = await verifyNative("--native-authority");
    assert.equal(frozen.status, "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT");
    assert.equal(frozen.draft.native_source.plan_basis.task.comparison.candidate.commit, phase.candidate_sha);
    if (phase.observation_field === "original_job_reused") {
      // 实际 Workbench 批准原件与 Python 准入共用同一草案指纹。此测试仅跑绑定，不消费执行额度。
      const workspace = fileURLToPath(new URL("../../../", import.meta.url));
      const parsed = JSON.parse(execFileSync(join(workspace, "tools/product-boundary/.venv/bin/python"), ["-c", `
import json, sys
from github_r6_guarded_replay import bind_github_replay_plan
value = json.load(sys.stdin)
approved = bind_github_replay_plan(value["approval"], value["phase"], value["expected"], "9" * 64)
print(json.dumps({"status": approved["status"], "digest": approved["binding_digest"],
                  "candidate": approved["binding"]["product_binding"]["candidate"]}))
`], { cwd: workspace, timeout: 5000, encoding: "utf8", env: { PATH: process.env.PATH, PYTHONPATH: join(workspace, "tools/platform-boundary") },
        input: JSON.stringify({ approval: frozen,
          phase: { run_id: phase.review_run_id, baseline_sha: phase.baseline_sha, candidate_sha: phase.candidate_sha,
            actor_ref: "test:guarded-runner" },
          expected: { bundle_digest: frozen.draft.native_source.plan_basis.bundle_digest, accepted_plan_digest: phase.plan_binding_sha256 } }) }));
      assert.equal(parsed.status, "GITHUB_R6_REPLAY_PLAN_AUTHORITY_BOUND");
      assert.match(parsed.digest, /^[a-f0-9]{64}$/);
      assert.deepEqual(parsed.candidate, frozen.draft.native_source.plan_basis.task.comparison.candidate);
    }
    const archive = join(directory, "archived-authority.private.json");
    await writeFile(archive, JSON.stringify(frozen), { mode: 0o600 });
    moveTarget(true);
    assert.equal((await review.view(id, qa)).decision.command_id, command.command_id);
    await assert.rejects(verify(), /PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE/);
    await assert.rejects(verifyNative("--native-authority"), /PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE/);
    const revoked = await review.command(id, qa, { command_id: randomUUID(), binding_digest: original.binding_digest,
      reason: "The PR target advanced." }, "REVOCATION");
    assert.equal(revoked.kind, "REVOCATION");
    const historical = await verifyNative("--native-history", archive);
    assert.equal(historical.status, "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL");
    assert.equal(historical.approval_current_status, "REVOKED");
    assert.equal(historical.approval_binding_sha256, frozen.approval_binding_sha256);
    canReadHistory = false;
    await assert.rejects(verifyNative("--native-history", archive), /PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE/);
    canReadHistory = true;
    const tampered = structuredClone(frozen);
    tampered.draft.native_source.plan_basis.bundle_digest = "0".repeat(64);
    await writeFile(archive, JSON.stringify(tampered), { mode: 0o600 });
    await assert.rejects(verifyNative("--native-history", archive), /GITHUB_PHASE_NATIVE_SOURCE_MISMATCH/);
    moveTarget(false);
    await assert.rejects(verify(), /PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE/);
  } finally {
    moveTarget(false);
    await server.close();
    if (id) {
      await inbox.pool.query("DELETE FROM egap_phase_plan_review.commands WHERE review_id=$1", [id]);
      await inbox.pool.query("DELETE FROM egap_phase_plan_review.objects WHERE id=$1", [id]);
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** 固定 Provider 只推动原生 Graph 协议。没有在测试中直接写入已接受计划或当前候选结论。 */
function phaseDecision(context: Json, call: number, postReplay = false): Json {
  const materials = context.material_index as Json[];
  const diff = materials.find(row => row.kind === "UNTRUSTED_DIFF")!.material_ref;
  const base = { requirement_refs: ["R6"], hypothesis_refs: ["H:usage"], evidence_refs: call > 2 ? [diff, "rule:R6"] : [diff],
    hypothesis_updates: [], expected_information: "Check the scope and plan of the changed path.",
    rationale: "private-test-model-detail", decision_frame: { unresolved_questions: [
      { id: "q:usage", question: "Does the new comparison change work admission?", why_unresolved: "The candidate has no execution evidence.",
        evidence_refs: [diff] }], selected_question_id: "q:usage", outcome_branches: [
      { observation: "Rule and input are compatible", implication: "Draft a discriminating plan.", next_action: "PLAN_DRAFT" },
      { observation: "Preconditions remain unavailable", implication: "Retain that gap.", next_action: "STOP" }] } };
  if (call === 1) return { ...base, action_kind: "UPDATE_DIRECTION", payload: { focus: postReplay ?
    "Verify which Job the original operation key resolves to after J2." : "Review job admission around usage changes." },
    hypothesis_refs: [], hypothesis_updates: [{ id: "H:usage", statement: postReplay ?
      "The modified lookup can return J2 to the original request after a separate reassessment." :
      "The revised comparison could change whether new work gets a new job.",
      status: "OPEN", evidence_refs: [diff] }] };
  if (call === 2 || call === 3) {
    const material = materials.find(row => row.kind === (call === 2 ? "REGISTERED_RULE_EXCERPT" : "STATIC_SOURCE_STRUCTURE"))!;
    const window = (material.read_windows as Json[])[0];
    assert.ok(window, JSON.stringify({ call, stage: context.planning_stage, focus: context.investigation_focus,
      feedback: context.latest_feedback, ref: material.material_ref }));
    return { ...base, action_kind: "READ", payload: { window_ref: window.window_ref } };
  }
  const { requirement_refs: _requirements, hypothesis_refs: _hypotheses, hypothesis_updates: _updates, ...selectedBase } = base;
  const capability = postReplay ? "experiment.post_reevaluation_replay" : "experiment.usage_reassessment";
  if (call === 4) return { ...selectedBase, action_kind: "SELECT_CAPABILITY", payload: { selection: {
    capability_ref: capability, requirement_ref: "R6", hypothesis_ref: "H:usage", diff_ref: diff,
    ...(postReplay ? { changed_fields: ["job_id"], observation_field: "original_job_reused", after_stage_ref: "observe.j2" } :
      { changed_fields: ["usage"], observation_field: "new_job_created" }),
    reachability_reason: "Run both usage fixtures through the phase workflow and measure the job assigned after reevaluation.",
    discrimination_reason: "Contrast a late receipt with a post-claim event and compare exact B/C job observations." } } };
  if (call === 5) {
    const phase = (context.planning_contracts as Json[]).find(row => row.capability_ref === capability)!;
    return { ...selectedBase, action_kind: "PLAN_DRAFT", payload: { draft: {
      objective: "Distinguish new Job admission under both usage sequences.", plan_semantics_version: 2,
      inputs: [postReplay ? { name: "replay_phase", value: "after_reevaluation" } : { name: "case", value: "post_claim_usage" }],
      control_inputs: [postReplay ? { name: "replay_phase", value: "before_reevaluation" } : { name: "case", value: "late_usage" }],
      phase_stages: phase.stages, operator: "EQUALS", expected_value: "true", expected_baseline: "true", expected_candidate: "false",
      forecast_relation: "DIFFERENT", control_relation: "SAME", control_reason: "Both event variants have new sealed facts before reassessment.",
      change_reason: "Compare the effect of the updated usage check on the explicitly requested new Job.",
      ...(postReplay ? { objective: "Use the exact original key on both sides of the J2 transition.",
        control_relation: "DIFFERENT", control_reason: "Before J2 the latest and original Job are the same.",
        change_reason: "After J2 only the candidate can replace the original stored Job." } : {}) } } };
  }
  const draft = (context.review_cycle as Json).draft as Json;
  return { ...selectedBase, requirement_refs: ["R6"], hypothesis_refs: ["H:usage"], action_kind: "ACCEPT_PLAN",
    payload: { draft_ref: draft.ref, draft_digest: draft.digest } };
}
