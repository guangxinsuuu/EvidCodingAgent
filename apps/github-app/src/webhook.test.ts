import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { GitHubInbox } from "./inbox.js";
import { createGitHubApp } from "./server.js";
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
    const claims = await Promise.all([store.claim(), store.claim()]);
    const own = claims.filter(claim => claim?.delivery_id === id);
    assert.equal(own.length, 1);
    const first = own[0]!;
    await store.pool.query("UPDATE egap_github_app.deliveries SET lease_until=now() - interval '1 second' WHERE delivery_id=$1", [id]);
    const next = await store.claim();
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
