import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { evidenceReviewDigest, nativeReplayObservationKind, type EvidenceResponse } from "@egap/contracts";
import { digest, nativeReplayPairIdentity, nativeReplayTransitionChecks } from "@egap/verify-runtime/review-inputs";
import { projectReplayRepairAudit } from "./native-replay-recheck-source.js";
import { projectNativeReplayReview } from "./native-replay-workbench.js";
import { createReviewServer } from "./server.js";
import { ReviewStore } from "./store.js";
import type { Actor } from "./types.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function comparisonFixture(github = false) {
  const parent = randomUUID(), run_id = randomUUID(), tenant_id = "qa-lab";
  const baseline_sha = "a".repeat(40), candidate_sha = "b".repeat(40);
  const source_bundle_sha256 = sha("parent"), plan = sha("plan"), permit = randomUUID();
  const side = (commit: string, marker: string, after_reevaluation: boolean) => ({
    commit, tree: marker.repeat(40), trial_id: "r6-replay-" + marker.repeat(24), originals_sha256: sha(marker),
    scenario_specs_sha256: sha("case inputs"), recorded_executor_sha256: sha("executor"),
    observations: ["late_usage", "post_claim_usage"].map(label => ({ case: label, before_reevaluation: true, after_reevaluation })),
  });
  const sides = { baseline: side(baseline_sha, "c", true), candidate: side(candidate_sha, "d", false) };
  const comparison = { schema_version: 1, status: "POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS", run_id: parent,
    baseline_sha, candidate_sha, sides, accepted_plan_binding_sha256: plan, scope: "GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN",
    executed_by_this_plan: true, execution_permit_id: permit, execution_permit_binding_sha256: sha("permit binding"),
    before_reevaluation_control_preserved: true, scoped_counterexample: true, forecast_matched: { baseline: true, candidate: false },
    candidate_control_forecast_matched: false, final_eligible: false, release_authorized: false, current_candidate_coverage: [],
    ...(github ? { github_approval: { approval_binding_sha256: sha("current QA decision"),
      source: { kind: "GITHUB_PULL_REQUEST", installation_id: "19", repository_id: "31", pull_request: 14,
        target_ref: "refs/heads/main", target_commit: baseline_sha, ignored_text: "private request field" } } } : {}) };
  const identity = { run_id, readback_sha256: digest(comparison) };
  const original = { ...comparison, readback_sha256: identity.readback_sha256 };
  const target = { tenant_id, historical_run_id: parent, accepted_binding_sha256: plan, evidence_sha256: identity.readback_sha256,
    ...nativeReplayPairIdentity(sides.baseline, sides.candidate, source_bundle_sha256) };
  const content = JSON.stringify(original), matSha = sha(content);
  const material_ref = "replay:comparison", kind = nativeReplayObservationKind, receipt_ref = "read:" + randomUUID();
  const item_id = "read-comparison", request_id = "qa-request", request_spec_sha256 = sha("request");
  const obligation_id = "R6:ORIGINAL_REQUEST_AFTER_REEVALUATION", operation_id = randomUUID();
  const bundle = { schema_version: 2, task_mode: "EVIDENCE_REVIEW", scope: "LOCAL_NATIVE_REPLAY_OBSERVATION",
    tenant_id, candidate_sha, historical_run_id: parent, request_id, request_spec_revision: 1, request_spec_sha256,
    case_id: target.experiment_id, case_scope_revision: 1, task_id: "qa-task", obligation_id, source_bundle_id: parent,
    source_bundle_sha256, goal: "核对重放", reviewed_policy: { policy_id: "r6", policy_version: "1", sha256: sha("policy") },
    authorized_manifest: { manifest_id: material_ref, manifest_version: "1", sha256: identity.readback_sha256 },
    request_items: [{ item_id, required: true, kind, target, acceptance_criteria: ["核对原读回执"] }],
    materials: [{ material_ref, kind, title: "原件", content, sha256: matSha,
      provenance: { ...target, candidate_sha, source_ref: material_ref, source_sha256: matSha } }] };
  const location = { material_ref, receipt_ref, start_line: 1, end_line: 1 };
  const receipt = { ...location, status: "COMPLETED", transport: "MCP_NATIVE_REPLAY_RESULT", candidate_epoch: 1,
    source_sha256: matSha, fragment_sha256: matSha, content };
  const body: Omit<EvidenceResponse, "response_sha256"> = { schema_version: 2, response_id: randomUUID(),
    run_id, operation_id, tenant_id, candidate_sha, request_id, request_spec_sha256, request_spec_revision: 1,
    historical_run_id: parent, case_id: target.experiment_id, case_scope_revision: 1, task_id: "qa-task", obligation_id,
    source_bundle_id: parent, source_bundle_sha256, status: "PROPOSED", qa_acceptance: "NOT_EVALUATED", summary: "私有模型文本",
    items: [{ item_id, proposed_disposition: "PARTIAL", validated_disposition: "PARTIAL", association_status: "BOUND",
      semantic_acceptance: "NOT_EVALUATED", evidence_refs: [material_ref], read_receipt_refs: [receipt_ref],
      supporting_locations: [location], remaining_gaps: ["需人工核对"], unavailable_reason: null, explanation: "私有模型文本" }] };
  const graph = { run: { bundle, bundle_digest: evidenceReviewDigest(bundle), state: {
    run_id, status: "PLANNED", stop_reason: "EVIDENCE_RESPONSE_PROPOSED", read_receipts: [receipt] } },
    responses: [{ operation_id, response: { ...body, response_sha256: evidenceReviewDigest(body) } }] };
  return { graph, original, identity, receipt, permit };
}

test("工作台区分本计划派发和模型提案，拒绝借用其他传输或候选的回执", () => {
  const { graph, original, identity, receipt, permit } = comparisonFixture();
  const view = projectNativeReplayReview(original, graph, identity);
  assert.equal(view.execution.origin, "THIS_PLAN");
  if (view.execution.origin === "THIS_PLAN") assert.equal(view.execution.permit_id, permit);
  assert.equal(view.graph.status, "PROPOSED");
  assert.equal(view.graph.qa_acceptance, "NOT_EVALUATED");
  assert.equal(view.cases[0]!.baseline.after_reevaluation, true);
  assert.equal(view.cases[0]!.candidate.after_reevaluation, false);
  assert.equal(view.release_authorized, false);
  assert.doesNotMatch(JSON.stringify(view), /私有模型文本|fragment_sha256/);
  assert.throws(() => projectNativeReplayReview({ ...original, candidate_sha: "e".repeat(40) }, graph, identity),
    /NATIVE_REPLAY_REVIEW_ORIGINALS_CHANGED/);
  receipt.transport = "MCP_ARCHIVE";
  assert.throws(() => projectNativeReplayReview(original, graph, identity), /NATIVE_REPLAY_REVIEW_ORIGINALS_CHANGED/);
});

test("GitHub 试验对照只显示可信批准和 PR 归属", () => {
  const { graph, original, identity } = comparisonFixture(true);
  const view = projectNativeReplayReview(original, graph, identity);
  assert.equal(view.execution.origin, "THIS_PLAN");
  if (view.execution.origin === "THIS_PLAN") {
    assert.equal(view.execution.github_approval?.approval_binding_sha256, sha("current QA decision"));
    assert.doesNotMatch(JSON.stringify(view.execution), /private request field/);
    assert.equal(view.release_authorized, false);
  }
});

test("封存修复将原 PR 批准留在来源链，分开核对时点、快照与副作用", () => {
  const { original } = comparisonFixture(true);
  const { readback_sha256: _previous, ...comparison } = original;
  const subject = sha("sealed repair"), permit = comparison.execution_permit_id;
  const originals = Object.fromEntries((["baseline","candidate"] as const).map(side => {
    const trial = comparison.sides[side];
    const cases = trial.observations.map(row => ({
      case: row.case, status: side === "baseline" ? "SCOPED_PRESERVED" : "SCOPED_COUNTEREXAMPLE",
      checks: Object.fromEntries(nativeReplayTransitionChecks.map(key=>[key,
        key === "ordinary_retries_reuse_original_job" ? row.after_reevaluation : true])),
      no_new_jobs_deliveries_or_model_calls: !(side === "candidate" && row.case === "late_usage"),
    }));
    const output = { candidate_sha: trial.commit, trial_id: trial.trial_id, cases,
      result: side === "baseline" ? "SCOPED_PRESERVED" : "SCOPED_COUNTEREXAMPLE" };
    trial.originals_sha256 = digest(output);
    return [side,output];
  }));
  const gitObject = (row: {commit:string;tree:string}) => ({commit:row.commit,tree:row.tree});
  const review = { schema_version:1, status:"GITHUB_R6_REPLAY_RECHECK_AUDITED", run_id:comparison.run_id,
    readback:{ ...comparison, readback_sha256:digest(comparison) }, repair_subject_sha256:subject,
    source_finding:"replay-finding:"+sha("finding"), source_repair_approval_sha256:sha("repair owner"),
    original_comparison_sha256:sha("C0 observations"), repair_input:{commit:"e".repeat(40),tree:"f".repeat(40)},
    execution_permit_id:permit, execution_permit_binding_sha256:comparison.execution_permit_binding_sha256,
    baseline:gitObject(comparison.sides.baseline), candidate:gitObject(comparison.sides.candidate),
    business_verdict:"SCOPED_R6_REPLAY_RECHECK_REQUIRES_REVIEW", post_replay_originals:originals,
    execution_permission_now:"REVOKED", final_eligible:false, release_authorized:false, current_candidate_coverage:[] };
  const project = (body:typeof review) => projectReplayRepairAudit({...body,audit_sha256:digest(body)},
    {audit:digest(body),subject,permit});
  const projected = project(review);
  assert.equal(projected.scope,"GUARDED_NATIVE_REPAIR_RECHECK");
  assert.equal(projected.github_approval,undefined);
  assert.deepEqual((projected.repair_recheck as {candidate_violations:unknown}).candidate_violations,[
    {case:"late_usage",checks:["ordinary_retries_reuse_original_job","no_new_jobs_deliveries_or_model_calls"]},
    {case:"post_claim_usage",checks:["ordinary_retries_reuse_original_job"]}]);
  assert.throws(()=>project({...review,candidate:review.repair_input}),/REPLAY_REPAIR_COMPARISON_CHANGED/);
  assert.throws(()=>project({...review,business_verdict:"SCOPED_R6_REPLAY_PRESERVED"}),/REPLAY_REPAIR_VERDICT_CHANGED/);
  assert.throws(()=>project({...review,execution_permission_now:"ACTIVE"}),/REPLAY_REPAIR_AUDIT_BINDING_CHANGED/);
  assert.throws(()=>project({...review,business_verdict:"SCOPED_R6_REPLAY_RECHECK_INCONCLUSIVE"}),/REPLAY_REPAIR_AUDIT_INCONCLUSIVE/);
});

test("仅指定租户的 QA 能打开原生试验并触发独立原件读取", async t => {
  const { graph, original, identity } = comparisonFixture();
  const qa: Actor = { id: "qa:one", tenant_id: "assigned", role: "QA", display_name: "QA 主审" };
  const foreign = { ...qa, id: "qa:other", tenant_id: "foreign" };
  const teammate = { ...qa, id: "qa:colleague" };
  const origin = "http://127.0.0.1:4178";
  const actors = [qa, foreign, teammate].map(actor => ({ actor, code: randomUUID() }));
  let reads = 0, available = true;
  const source = { ...identity, tenant_id: qa.tenant_id, reviewer_actor_id: qa.id, async readCurrent() {
    reads++;
    if (!available) throw new Error("private error");
    return projectNativeReplayReview(original, graph, identity);
  } };
  const store = new ReviewStore("postgresql://unused@127.0.0.1/unused");
  const app = createReviewServer(store, { origin, identities: actors.map(({ actor, code }) => ({ actor, code_hash: sha(code) })),
    nativeReplayReviews: new Map([[identity.run_id, source]]) });
  t.after(async () => { await app.close(); await store.close(); });
  const path = "/api/v1/native-replay-reviews", url = path + "/" + identity.run_id, host = new URL(origin).host;
  const login = async (code: string) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/session", payload: { code }, headers: { host, origin } });
    assert.equal(response.statusCode, 200);
    return { view: response.json(), headers: { host, cookie: String(response.headers["set-cookie"]).split(";")[0]! } };
  };
  assert.equal((await app.inject({ url, headers: { host } })).statusCode, 401);
  for (const person of actors.slice(1)) {
    const session = await login(person.code);
    assert.equal(session.view.native_replay_reviews_enabled, undefined);
    assert.deepEqual((await app.inject({ url: path, headers: session.headers })).json(), { items: [] });
    assert.equal((await app.inject({ url, headers: session.headers })).statusCode, 404);
  }
  const assigned = await login(actors[0]!.code);
  assert.equal(assigned.view.native_replay_reviews_enabled, true);
  assert.deepEqual((await app.inject({ url: path, headers: assigned.headers })).json(), { items: [identity] });
  assert.equal((await app.inject({ url: url + "?readback=other", headers: assigned.headers })).statusCode, 400);
  assert.equal(reads, 0);
  const response = await app.inject({ url, headers: assigned.headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.json().readback_sha256, identity.readback_sha256);
  available = false;
  const stale = await app.inject({ url, headers: assigned.headers });
  assert.equal(stale.statusCode, 503);
  assert.deepEqual(stale.json(), { error_code: "NATIVE_REPLAY_REVIEW_UNAVAILABLE" });
  assert.equal(reads, 2);
});
