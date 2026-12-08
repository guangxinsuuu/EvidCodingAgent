import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { GitHubClient, advisoryCheckName, type AdvisoryCheck } from "./github.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const registration = { installation_id: "123", repository_id: "456", owner: "example", name: "support" };
const candidate = "b".repeat(40), target = "a".repeat(40);
const report: AdvisoryCheck = { external_id: "egap-advisory:" + "a".repeat(64), candidate_sha: candidate,
  title: "审查计划已登记", summary: "业务验证尚未执行。" };
const tokenSource = "test_source_installation_token";
const tokenChecks = "test_checks_installation_token";

test("GitHub App 按准确仓库缩小读令牌与 Checks 令牌，回执绑定 App、候选和操作", async () => {
  let minted = 0;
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
      minted++;
      const [header, claims, signature] = token.split(".");
      assert.equal(JSON.parse(Buffer.from(header!, "base64url").toString()).alg, "RS256");
      assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss, "100");
      assert(verify("RSA-SHA256", Buffer.from(header + "." + claims), publicKey, Buffer.from(signature!, "base64url")));
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.repository_ids, [456]);
      const checks = Object.hasOwn(body.permissions, "checks");
      assert.deepEqual(body.permissions, checks ? { checks: "write" } : { contents: "read", pull_requests: "read" });
      return Response.json({ token: checks ? tokenChecks : tokenSource, expires_at: new Date(Date.now() + 300_000).toISOString(),
        permissions: { ...body.permissions, metadata: "read" }, repositories: [{ id: 456 }] });
    }
    if (path.pathname === "/repos/example/support/pulls/7") {
      assert.equal(token, tokenSource);
      return Response.json({ number: 7, state: "open", draft: false,
        base: { sha: target, ref: "main", repo: { id: 456 } }, head: { sha: candidate, repo: { id: 456 } },
        title: "untrusted-private-input-excluded" });
    }
    assert.equal(token, tokenChecks);
    if (path.pathname === "/repos/example/support/check-runs") {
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
  assert.equal(minted, 2);
});
