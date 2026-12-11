import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomInt, randomUUID } from "node:crypto";
import { test } from "node:test";
import { GitHubClient, r6EvidenceCheckName, type GitHubPullRequestSnapshot } from "./github.js";
import { GitHubInbox } from "./inbox.js";
import { refreshNextPullRequest } from "./intake-worker.js";
import { evidenceWorkbenchOrigin, GitHubNativeR6Checks } from "./native-evidence-check.js";
import { GitHubReviewStore, snapshotDigest } from "./review-store.js";
import { createGitHubApp } from "./server.js";

const database = process.env["EGAP_GITHUB_TEST_DATABASE_URL"];
const workbenchOrigin = "https://workbench.example.com";
test("回流入口只允许安装方登记 HTTPS Workbench origin", () => {
  assert.equal(evidenceWorkbenchOrigin(workbenchOrigin + "/"), workbenchOrigin);
  for (const value of ["http://workbench.example.com", "https://workbench.example.com/redirect", "https://user@workbench.example.com",
    "https://workbench.example.com#target", "https://workbench.example.com?key=secret"])
    assert.throws(() => evidenceWorkbenchOrigin(value), /GITHUB_NATIVE_R6_WORKBENCH_ORIGIN_INVALID/);
});

test("PG 与验签入口：原生证据的精确批准只派发一次，结果未知后核对原 Check", { skip: !database }, async t => {
  const inbox = new GitHubInbox(database!);
  const reviews = new GitHubReviewStore(inbox);
  const install = String(randomInt(2 ** 22, 2 ** 29)), repo = String(randomInt(2 ** 29, 2 ** 30));
  const route = `${install}:${repo}`;
  const appId = "100", pr = 7, candidate = "1".repeat(40), target = "2".repeat(40);
  const reviewRef = "f".repeat(64), evidenceDigest = "c".repeat(64);
  const legacyUrl = `${workbenchOrigin}/#/repairs/${reviewRef}/recheck/${candidate}/${evidenceDigest}`;
  const replayDigest = "e".repeat(64), detailsUrl = `${legacyUrl}/post-replay/${replayDigest}`;
  const scope = { scope_sha256: "a".repeat(64), profile_sha256: "b".repeat(64), target_refs: ["refs/heads/main"] };
  let live: GitHubPullRequestSnapshot = { installation_id: install, repository_id: repo, pull_request: pr,
    state: "open", draft: true, candidate_sha: candidate, target_sha: target, target_ref: scope.target_refs[0]!,
    source_repository_id: repo };
  const matching = () => ({ status: "GITHUB_CURRENT_R6_OBSERVATION_MATCHED", evidence_origin: "INDEPENDENT_LOCAL_NATIVE_QA",
    repair_origin: "GITHUB_PULL_REQUEST_REPAIR",
    source: { kind: "GITHUB_PULL_REQUEST", installation_id: install, repository_id: repo, pull_request: pr,
      target_ref: live.target_ref, target_commit: live.target_sha },
    comparison: { basis: "PULL_REQUEST_MERGE_BASE", baseline: { commit: target, tree: "3".repeat(40) },
      candidate: { commit: live.candidate_sha, tree: "4".repeat(40) } },
    snapshot_sha256: snapshotDigest(live), scope_sha256: scope.scope_sha256, profile_sha256: scope.profile_sha256,
    requirement_ref: "R6", obligation_ref: "R6:NEW_FACTS_NEW_ASSESSMENT", scoped_verdict: "SCOPED_REEVALUATION_ADMISSION_PRESERVED",
    rule_sha256: "9".repeat(64), review_run_id: randomUUID(), evidence_digest: evidenceDigest, repair_review_ref: reviewRef,
    current_candidate_coverage_updated: false, check_published: false, final_eligible: false, release_authorized: false } as const);
  let posts = 0, queries = 0, patches = 0;
  const lateDigest = "a".repeat(64);
  const lateLegacyUrl = `${workbenchOrigin}/#/repairs/${reviewRef}/recheck/${candidate}/${lateDigest}`;
  const lateDetailsUrl = `${lateLegacyUrl}/post-replay/${replayDigest}`;
  let remoteReceipt: Record<string, unknown> | undefined;
  let notVisible = true, wrongConclusion = false, wrongDetails = false, wrongReplaySummary = false, wrongCheckId = false;
  let proofDeliveryOverride: string | undefined, wrongSignature = false;
  let onPrRead: (() => Promise<void>) | undefined;
  const webhookUrl = "https://fixture.example.com/webhooks/github", remoteDeliveryId = "501";
  const deliveries = new Map<string, { payload: object; signature: string }>();
  const ids: string[] = [];
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const github = new GitHubClient(appId, key, { installation_id: install, repository_id: repo, owner: "lab", name: "support-test" },
    async (url, request) => {
      const path = new URL(String(url));
      assert.equal(path.origin, "https://api.github.com");
      if (path.pathname === `/app/installations/${install}/access_tokens`) {
        const body = JSON.parse(String(request?.body));
        assert.deepEqual(body.repository_ids, [Number(repo)]);
        return Response.json({ token: `synthetic_token_${Object.values(body.permissions).join("_")}`, permissions: body.permissions,
          repositories: [{ id: Number(repo) }], expires_at: new Date(Date.now() + 300_000).toISOString() });
      }
      if (path.pathname === `/app/hook/deliveries/${remoteDeliveryId}`) {
        assert.equal(request?.method, "GET");
        const id = proofDeliveryOverride ?? ids[0]!;
        const original = deliveries.get(id)!;
        return Response.json({ id: Number(remoteDeliveryId), event: "pull_request", installation_id: Number(install),
          repository_id: Number(repo), action: "synchronize", guid: id, status_code: 202, url: webhookUrl,
          request: { payload: original.payload, headers: { "X-GitHub-Delivery": id, "X-GitHub-Event": "pull_request",
            "X-Hub-Signature-256": wrongSignature ? "sha256=" + "1".repeat(64) : original.signature } } });
      }
      if (path.pathname === `/repos/lab/support-test/pulls/${pr}`) {
        const before = live;
        await onPrRead?.();
        return Response.json({ number: pr, state: before.state, draft: before.draft,
          base: { ref: "main", repo: { id: Number(repo) }, sha: before.target_sha },
          head: { repo: { id: Number(repo) }, sha: before.candidate_sha } });
      }
      if (path.pathname === "/repos/lab/support-test/check-runs") {
        assert.equal(request?.method, "POST");
        assert.equal(new Headers(request?.headers).get("authorization"), "Bearer synthetic_token_write");
        posts++;
        const body = JSON.parse(String(request?.body));
        assert.equal(body.name, r6EvidenceCheckName);
        assert.equal(body.head_sha, candidate);
        assert.equal(body.conclusion, "action_required");
        const baseOnly = body.details_url === lateLegacyUrl;
        assert.equal(body.details_url, baseOnly ? lateLegacyUrl : detailsUrl);
        assert.match(body.output.summary, /SCOPED_REEVALUATION_ADMISSION_PRESERVED/);
        if (baseOnly) assert.doesNotMatch(body.output.summary, /Post-reevaluation replay/);
        else {
          assert.match(body.output.summary, /SCOPED_COUNTEREXAMPLE/);
          assert.match(body.output.summary, /late_usage=J2.+post_claim_usage=J2/);
        }
        assert.match(body.output.summary, /Release authorization: none/);
        remoteReceipt = { id: baseOnly ? 702 : 701, app: { id: Number(appId) }, ...body };
        // 服务端已经创建 Check，调用者的连接随后断开。任何再次 POST 都算重复写。
        throw new Error("simulated lost response");
      }
      if (path.pathname === "/repos/lab/support-test/check-runs/702") {
        assert.equal(request?.method, "PATCH");
        assert.equal(new Headers(request?.headers).get("authorization"), "Bearer synthetic_token_write");
        assert.equal(remoteReceipt?.id, 702);
        const body = JSON.parse(String(request?.body));
        assert.equal(body.details_url, lateDetailsUrl);
        assert.equal(body.name, r6EvidenceCheckName);
        assert.equal(body.conclusion, "action_required");
        assert.equal(body.head_sha, undefined);
        assert.equal(body.external_id, undefined);
        assert.match(body.output.summary, /SCOPED_COUNTEREXAMPLE/);
        assert.match(body.output.summary, /Release authorization: none/);
        patches++;
        remoteReceipt = { ...remoteReceipt, ...body };
        throw new Error("simulated lost update response");
      }
      assert.equal(path.pathname, `/repos/lab/support-test/commits/${candidate}/check-runs`);
      assert.equal(request?.method, "GET");
      assert.equal(new Headers(request?.headers).get("authorization"), "Bearer synthetic_token_read");
      assert.equal(path.searchParams.get("check_name"), r6EvidenceCheckName);
      const rows = notVisible ? [] : [{ ...remoteReceipt, ...(wrongConclusion ? { conclusion: "neutral" } : {}),
        ...(wrongCheckId ? { id: 703 } : {}),
        ...(wrongDetails ? { details_url: legacyUrl } : {}),
        ...(wrongReplaySummary ? { output: { ...(remoteReceipt!.output as { title: string; summary: string }),
          summary: "missing supplemental scope" } } : {}) }];
      queries++;
      return Response.json({ total_count: rows.length, check_runs: rows });
    });
  const secret = "synthetic-native-evidence-check-webhook-secret";
  const api = createGitHubApp({ webhookSecret: secret, inbox, isInstalledProject: (i, r) => `${i}:${r}` === route,
    lifecycle: { registeredRepositories: i => i === install ? [repo] : [],
      recordRemoval: (delivery, repositories) => reviews.recordInstallationRemoval(delivery, repositories) } });
  const send = (event: string, body: object) => {
    const payload = JSON.stringify(body), id = randomUUID();
    ids.push(id);
    const signature = "sha256=" + createHmac("sha256", secret).update(payload).digest("hex");
    deliveries.set(id, { payload: body, signature });
    return api.inject({ method: "POST", url: "/webhooks/github", payload, headers: { "content-type": "application/json",
      "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": signature } });
  };
  const observe = async () => {
    const response = await send("pull_request", { action: "synchronize", number: pr, installation: { id: install },
      repository: { id: repo }, pull_request: { number: pr, title: "Untrusted private PR text" } });
    assert.equal(response.statusCode, 202);
    assert.equal(await refreshNextPullRequest(inbox, reviews, new Map([[route, { scope, github }]])), true);
    assert.equal(await reviews.currentReview(`${route}:${pr}`, scope.scope_sha256), null, "Draft 保持普通规划停用");
  };
  const checkTarget = { app_id: appId, installation_id: install, repository_id: repo, pull_request: pr, scope_sha256: scope.scope_sha256 };
  const checks = new GitHubNativeR6Checks(inbox, github, checkTarget, workbenchOrigin);
  t.after(async () => {
    try {
      await api.close();
      await inbox.pool.query("DELETE FROM egap_github_app.r6_evidence_checks WHERE intent->'target'=$1::jsonb", [checkTarget]);
      await inbox.pool.query("DELETE FROM egap_github_app.review_heads WHERE pr_key=$1", [`${route}:${pr}`]);
      await inbox.pool.query("DELETE FROM egap_github_app.deliveries WHERE delivery_id=ANY($1::uuid[])", [ids]);
      await inbox.pool.query("DELETE FROM egap_github_app.repository_access WHERE installation_id=$1", [install]);
      await inbox.pool.query("DELETE FROM egap_github_app.installation_removals WHERE installation_id=$1", [install]);
    } finally { await inbox.close(); }
  });
  await inbox.migrate();
  await reviews.migrate();
  const legacyEvidence = matching();
  // 相同版本和两份本地原件可用于预览。没有原 PR 批准时，在读取交付或写派发账本前拒绝。
  const localEvidence = { ...legacyEvidence, repair_origin: "LOCAL_REPAIR_RECHECK" as const };
  await assert.rejects(checks.prepare(localEvidence), /GITHUB_NATIVE_R6_PR_REPAIR_REQUIRED/);
  await assert.rejects(checks.publish(localEvidence, "0".repeat(64)), /GITHUB_NATIVE_R6_PR_REPAIR_REQUIRED/);
  assert.equal(posts, 0);
  // 单独传递反例范围。受理通过不改变重评后重放的反例，也不能把咨询 Check 升为发布凭证。
  const evidence = { ...legacyEvidence, post_reevaluation_replay: {
    requirement_ref: "R6", obligation_ref: "R6:ORIGINAL_REQUEST_AFTER_REEVALUATION",
    origin: "INDEPENDENT_LOCAL_OPERATOR_TRIAL", trial_id: "r6-replay-" + "0".repeat(24),
    evidence_sha256: replayDigest, status: "SCOPED_COUNTEREXAMPLE",
    cases: [{ case: "late_usage", returned_job: "J2" }, { case: "post_claim_usage", returned_job: "J2" }],
  } } satisfies Parameters<GitHubNativeR6Checks["prepare"]>[0];
  await assert.rejects(checks.prepare(evidence), /GITHUB_NATIVE_R6_CURRENT_DELIVERY_REQUIRED/);
  await observe();
  await assert.rejects(checks.prepare({ ...evidence, repair_review_ref: null }), /GITHUB_NATIVE_R6_WORKBENCH_REVIEW_UNBOUND/);
  const withoutLink = await new GitHubNativeR6Checks(inbox, github, checkTarget).prepare(evidence);
  assert.equal(withoutLink.intent.request.details_url, undefined);
  const legacy = await checks.prepare(legacyEvidence);
  assert.equal(legacy.intent.request.details_url, legacyUrl);
  const preview = await checks.prepare(evidence);
  assert.equal(preview.intent.request.details_url, detailsUrl);
  assert.equal(preview.intent.post_replay_evidence_digest, replayDigest);
  assert.equal(preview.operation_sha256, legacy.operation_sha256);
  assert.notEqual(preview.approval_sha256, legacy.approval_sha256);
  assert.notEqual(preview.approval_sha256, withoutLink.approval_sha256);
  assert.doesNotMatch(JSON.stringify(preview), /Untrusted private PR text/);
  await assert.rejects(checks.publish({ ...evidence, profile_sha256: "e".repeat(64) }, preview.approval_sha256),
    /GITHUB_NATIVE_R6_CHECK_APPROVAL_MISMATCH/);
  await assert.rejects(checks.publish({ ...evidence, post_reevaluation_replay: { ...evidence.post_reevaluation_replay,
    evidence_sha256: "f".repeat(64) } }, preview.approval_sha256), /GITHUB_NATIVE_R6_CHECK_APPROVAL_MISMATCH/);
  live = { ...live, target_sha: "5".repeat(40) };
  await assert.rejects(checks.publish(evidence, preview.approval_sha256), /GITHUB_PR_SNAPSHOT_MOVED/);
  live = { ...live, target_sha: target };
  assert.equal(posts, 0);
  const publications = await Promise.all([checks.publish(evidence, preview.approval_sha256), checks.publish(evidence, preview.approval_sha256)]);
  assert.equal(posts, 1);
  assert.ok(publications.every(row => row.status === "GITHUB_R6_CHECK_RECEIPT_PENDING" && row.release_authorized === false));
  await assert.rejects(checks.publish(legacyEvidence, legacy.approval_sha256), /GITHUB_NATIVE_R6_CHECK_SLOT_ALREADY_DISPATCHED/);
  assert.equal(posts, 1);
  const audit = async () => checks.auditLive(preview.approval_sha256, await github.readDeliveryProof(remoteDeliveryId, webhookUrl));
  assert.equal((await audit()).status, "GITHUB_R6_CHECK_RECEIPT_PENDING");
  assert.equal((await checks.reconcile(preview.approval_sha256)).remote_observation, "NOT_OBSERVED");
  notVisible = false;
  wrongConclusion = true;
  assert.equal((await checks.reconcile(preview.approval_sha256)).remote_observation, "UNAVAILABLE");
  wrongConclusion = false;
  wrongDetails = true;
  assert.equal((await checks.reconcile(preview.approval_sha256)).remote_observation, "UNAVAILABLE");
  wrongDetails = false;
  wrongReplaySummary = true;
  assert.equal((await checks.reconcile(preview.approval_sha256)).remote_observation, "UNAVAILABLE");
  wrongReplaySummary = false;

  // 换候选后服务重启，保留原操作；回读永远使用原提交，当前候选不会从未知状态继承结果。
  live = { ...live, candidate_sha: "6".repeat(40) };
  await observe();
  const afterRestart = new GitHubNativeR6Checks(inbox, github, checkTarget);
  const recovered = await afterRestart.reconcile(preview.approval_sha256);
  assert.equal(recovered.status, "GITHUB_R6_CHECK_CONFIRMED");
  assert.equal(recovered.remote_observation, "READBACK_VERIFIED");
  assert.equal(recovered.candidate_sha, candidate);
  assert.equal(recovered.check_id, "701");
  assert.equal(recovered.post_replay_evidence_digest, replayDigest);
  assert.equal(recovered.final_eligible, false);
  assert.equal(recovered.release_authorized, false);
  assert.equal((await audit()).status, "GITHUB_R6_CHECK_VERIFIED_FOR_HISTORICAL_SNAPSHOT");
  const next = live;
  live = { ...live, candidate_sha: candidate };
  await observe();
  const current = await audit();
  assert.equal(current.status, "GITHUB_LIVE_R6_EVIDENCE_VERIFIED");
  assert.equal(current.signed_delivery_verified, true);
  assert.equal(current.delivery_id, preview.intent.delivery_id);
  wrongSignature = true;
  await assert.rejects(audit(), /GITHUB_NATIVE_R6_SIGNED_DELIVERY_NOT_FOUND/);
  wrongSignature = false;
  proofDeliveryOverride = ids[2]!;
  await assert.rejects(audit(), /GITHUB_NATIVE_R6_DELIVERY_PROOF_MISMATCH/);
  proofDeliveryOverride = undefined;
  await assert.rejects(new GitHubNativeR6Checks(inbox, github, { ...checkTarget, app_id: "101" }).reconcile(preview.approval_sha256),
    /GITHUB_NATIVE_R6_CHECK_APPROVAL_NOT_REGISTERED/);
  assert.equal(queries, 7);

  // 先发一项受理证据。重放较晚到达时，必须用新批准补写原 Check，保留两个结算记录。
  const early = { ...legacyEvidence, evidence_digest: lateDigest };
  const late = { ...evidence, evidence_digest: lateDigest };
  const earlyPreview = await checks.prepare(early);
  await checks.publish(early, earlyPreview.approval_sha256);
  assert.equal(posts, 2);
  await assert.rejects(checks.prepare(late), /GITHUB_NATIVE_R6_INITIAL_CHECK_UNSETTLED/);
  assert.equal((await checks.reconcile(earlyPreview.approval_sha256)).check_id, "702");
  await assert.rejects(checks.prepare({ ...late, profile_sha256: "7".repeat(64) }),
    /GITHUB_NATIVE_R6_CHECK_SUPPLEMENT_SCOPE_MISMATCH/);
  const latePreview = await checks.prepare(late);
  const lateApproval = latePreview.approval_sha256;
  assert.deepEqual(latePreview.intent.supplement_of, { approval_sha256: earlyPreview.approval_sha256, check_id: "702" });
  assert.notEqual(latePreview.operation_sha256, earlyPreview.operation_sha256);
  assert.equal(latePreview.intent.request.external_id, earlyPreview.intent.request.external_id);

  wrongCheckId = true;
  await assert.rejects(checks.publish(late, lateApproval), /GITHUB_NATIVE_R6_CHECK_UPDATE_TARGET_UNVERIFIED/);
  assert.equal(patches, 0);
  wrongCheckId = false;
  const patchesWithLostResponse = await Promise.all([checks.publish(late, lateApproval), checks.publish(late, lateApproval)]);
  assert.equal(patches, 1);
  assert.equal(posts, 2);
  assert.ok(patchesWithLostResponse.every(row => row.status === "GITHUB_R6_CHECK_RECEIPT_PENDING"));
  assert.equal((await checks.reconcile(earlyPreview.approval_sha256)).status, "GITHUB_R6_CHECK_SUPPLEMENT_PENDING");
  wrongCheckId = true;
  assert.equal((await afterRestart.reconcile(lateApproval)).remote_observation, "UNAVAILABLE");
  wrongCheckId = false;
  const attached = await afterRestart.reconcile(lateApproval);
  assert.equal(attached.check_id, "702");
  assert.equal(attached.original_approval_sha256, earlyPreview.approval_sha256);
  assert.equal(attached.post_replay_evidence_digest, replayDigest);
  assert.equal(attached.remote_observation, "READBACK_VERIFIED");
  assert.equal((await checks.reconcile(earlyPreview.approval_sha256)).status, "GITHUB_R6_CHECK_SUPERSEDED_BY_SUPPLEMENT");
  const earlier = await checks.publish(early, earlyPreview.approval_sha256);
  const later = await checks.publish(late, lateApproval);
  assert.equal(earlier.check_id, later.check_id);
  assert.equal(posts, 2);
  assert.equal(patches, 1);
  const alternate = { ...late, post_reevaluation_replay: { ...late.post_reevaluation_replay, evidence_sha256: "f".repeat(64) } };
  const alternatePreview = await checks.prepare(alternate);
  await assert.rejects(checks.publish(alternate, alternatePreview.approval_sha256), /GITHUB_NATIVE_R6_CHECK_SLOT_ALREADY_DISPATCHED/);
  assert.equal(patches, 1);

  proofDeliveryOverride = latePreview.intent.delivery_id;
  const updatedAudit = await checks.auditLive(lateApproval, await github.readDeliveryProof(remoteDeliveryId, webhookUrl));
  assert.equal(updatedAudit.status, "GITHUB_LIVE_R6_EVIDENCE_VERIFIED");
  assert.equal(updatedAudit.check_id, "702");
  assert.equal(updatedAudit.final_eligible, false);
  const historical = await checks.auditLive(earlyPreview.approval_sha256, await github.readDeliveryProof(remoteDeliveryId, webhookUrl));
  assert.equal(historical.status, "GITHUB_R6_CHECK_SUPERSEDED_BY_SUPPLEMENT");
  assert.equal(historical.supplement_approval_sha256, lateApproval);
  proofDeliveryOverride = undefined;

  live = next;
  await observe();
  const nextEvidence = { ...matching(), evidence_digest: "8".repeat(64) };
  const nextPreview = await checks.prepare(nextEvidence);
  onPrRead = async () => {
    const response = await send("installation", { action: "suspend", installation: { id: install } });
    assert.equal(response.statusCode, 202);
  };
  // GET 已经在途且仍返回旧 PR，数据库必须拒绝已撤销的仓库代次。
  await assert.rejects(checks.publish(nextEvidence, nextPreview.approval_sha256), /GITHUB_INSTALLATION_ACCESS_NOT_VERIFIED/);
  assert.equal(posts, 2);
  assert.equal(patches, 1);
});
