import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { projectR6PostReplayEvidence } from "./r6-post-replay-evidence.js";
import { prepareR6PostReplayReview } from "./r6-post-replay-review.js";
import { createBoundedReadMcpServer } from "./evidence-mcp.js";
import type { RepairApprovalStore } from "./repair-approvals.js";

/** 同一套检查可表达良好候选与错误候选，原操作各有身份。 */
function nativeResult(preserved: boolean) {
  const status = preserved ? "SCOPED_PRESERVED" : "SCOPED_COUNTEREXAMPLE";
  return {
    schema_version: 1, profile: "R6_ORIGINAL_REQUEST_AFTER_REEVALUATION_V1", candidate_sha: "c".repeat(40),
    trial_id: "r6-replay-" + "e".repeat(24), deployment_binding_sha256: "d".repeat(64), recorded_executor_sha256: "8".repeat(64),
    new_business_executed: false, current_candidate_coverage_updated: false, final_eligible: false, release_authorized: false,
    result: status,
    cases: ["late_usage", "post_claim_usage"].map((name, index) => ({
      case: name, status, observed_job_role: preserved ? "J1" : "J2", no_new_jobs_deliveries_or_model_calls: true,
      operation_ref: String(index).repeat(64), replay_receipt_sha256: "a".repeat(64), observation_sha256: "f".repeat(64),
      checks: {
        same_experiment_candidate_and_scope: true, reevaluation_new_job_and_parent: true, old_snapshot_immutable: true,
        original_claim_identity_and_time_immutable: true, predeclared_event_and_coverage_identity_immutable: true,
        reevaluation_uses_changed_facts: true, ordinary_retries_reuse_original_job: preserved, snapshot_unchanged_during_post_replay: true,
      },
      internal_fixture: "never included in browser output",
    })),
  };
}
function bind(body: ReturnType<typeof nativeResult>) {
  const evidence_json = JSON.stringify(body);
  const evidence_sha256 = createHash("sha256").update(evidence_json).digest("hex");
  const attachment = { approval_id: "1".repeat(64), candidate_sha: "c".repeat(40), candidate_tree: "4".repeat(40),
    trial_id: "r6-replay-" + "e".repeat(24), evidence_sha256 };
  return { envelope: { evidence_json, evidence_sha256 }, attachment };
}

test("重评后的原回执区分 J1 与 J2，范围内结果始终没有发布权限", () => {
  for (const preserved of [true, false]) {
    const proof = nativeResult(preserved), { envelope, attachment } = bind(proof);
    const result = projectR6PostReplayEvidence(envelope, attachment);
    assert.equal(result.status, proof.result);
    assert.deepEqual(result.observations.map(row => row.observed_job_role), preserved ? ["J1", "J1"] : ["J2", "J2"]);
    assert.deepEqual(result.observations[0]?.failed_checks, preserved ? [] : ["ordinary_retries_reuse_original_job"]);
    assert.equal(result.current_candidate_coverage_updated, false);
    assert.equal(result.final_eligible, false);
    assert.equal(result.release_authorized, false);
    assert.doesNotMatch(JSON.stringify(result), /internal_fixture/);
  }
});

test("换字节、换候选、换试验或者将 J2 冒充成功都会停止原件投影", () => {
  const proof = nativeResult(true), { envelope, attachment } = bind(proof);
  const invalid = /R6_POST_REPLAY_ORIGINALS_CHANGED/;
  assert.throws(() => projectR6PostReplayEvidence({ ...envelope, evidence_json: envelope.evidence_json + " " }, attachment), invalid);
  assert.throws(() => projectR6PostReplayEvidence(envelope, { ...attachment, candidate_sha: "9".repeat(40) }), invalid);
  assert.throws(() => projectR6PostReplayEvidence(envelope, { ...attachment, trial_id: "r6-replay-" + "1".repeat(24) }), invalid);
  proof.cases[0]!.observed_job_role = "J2";
  const misrepresented = bind(proof);
  assert.throws(() => projectR6PostReplayEvidence(misrepresented.envelope, misrepresented.attachment), invalid);
});

test("MCP 只发布本审批与候选的两份原件，读取期间权限变化会阻止回执", async t => {
  const { envelope, attachment } = bind(nativeResult(true));
  const actor = { id: "owner", tenant_id: "t1", role: "SOURCE", display_name: "Source" } as const;
  const proof = projectR6PostReplayEvidence(envelope, attachment);
  const targets = proof.observations.map(({ case: name }, i) => ({
    case: name, job_id: "job:" + String(i).repeat(64), ticket_id: "ticket:" + String(i).repeat(64), ticket_revision: 1,
  }));
  let version = 1, changedDuringRead = false, originalsRead = 0;
  const store: Pick<RepairApprovalStore, "view"> = { async view(id, who) {
    assert.deepEqual(who, actor);
    assert.equal(id, attachment.approval_id);
    return { approval_id: id, version, attempt: { state: "DISPATCH_ADMITTED", dispatch_id: "dispatch" },
      reviewed_object: { brief: { source: { product_id: "evid-support" }, finding: { requirement_ref: "R6" },
        recheck: { source_result_protocol: "saas-reevaluation-admission-v1" }, project: { project_id: "project1", tenant_id: "t1" } } },
      outcome: { result: { status: "CANDIDATE_PROPOSED", candidate_commit: proof.candidate_sha, candidate_tree: proof.candidate_tree } },
    } as Awaited<ReturnType<RepairApprovalStore["view"]>>;
  } };
  const prepared = await prepareR6PostReplayReview(store, actor, { attachment, async read() { return proof; },
    async readWithTargets() {
      originalsRead++;
      if (changedDuringRead) version++;
      return { proof, targets };
    },
  }, async () => {}, new AbortController().signal);
  const token = "2".repeat(64), server = createBoundedReadMcpServer(prepared.registry, token, "post_replay");
  t.after(() => server.close());
  const rpc = (method: string, params: object) => server.inject({ method: "POST", url: "/mcp",
    headers: { host: "127.0.0.1:5190", authorization: "Bearer " + token, "mcp-protocol-version": "2025-06-18" },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
  const listed = (await rpc("tools/list", {})).json();
  assert.deepEqual(listed.result.tools.map(({ name }: { name: string }) => name), ["repair.replay.list", "repair.replay.read"]);
  const first = prepared.task.materials[0]!;
  const args = { run_id: prepared.runId, operation_id: "op", material_ref: first.material_ref, sha256: first.sha256,
    start_line: 1, end_line: first.content.split("\n").length };
  const ask = async (value = args) => (await rpc("tools/call", { name: "repair.replay.read", arguments: value })).json();
  assert.equal((await ask({ ...args, run_id: "wrong-run" })).result.isError, true);
  assert.equal(originalsRead, 1, "错 Run 在再次打开账本前被拒绝");
  const same = (await ask()).result.structuredContent;
  assert.equal(same.content, first.content);
  assert.equal(same.segment_sha256, first.sha256);
  changedDuringRead = true;
  const denied = (await ask()).result;
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent, undefined);
  assert.equal(denied.content[0].text, "R6_POST_REPLAY_REVIEW_SCOPE_CHANGED");
});
