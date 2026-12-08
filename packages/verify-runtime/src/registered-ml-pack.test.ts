import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { capabilityContract, planningContractView, planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import { selectableCapabilityDiffs } from "./capability-selection.js";
import type { DraftProposal } from "./planning-capability-registry.js";
import { installedBusinessPack, ProjectReviewAdmission } from "./registered-review.js";
import { sha, type Json, type ReleaseBundle } from "./types.js";

const rulePath = "registry/packs/ml-inference/lease-recovery.txt";
const contract = JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json",
  import.meta.url), "utf8")) as Json;

/** 独立 Git 装配另有回归。这里只改变一项协议权威或实验参数，隔离选测限制。 */
function fixture() {
  const pack = installedBusinessPack("ml-inference");
  const baseline = "a".repeat(40), candidate = "b".repeat(40);
  const path = String((contract.entrypoint as Json).path);
  const requirement = "ML.JOB_RECOVERY", diff = "diff:queue";
  const rule = readFileSync(new URL("../../../" + rulePath, import.meta.url), "utf8");
  const bundle = {
    product_binding: { product_id: pack.pack_id }, planning_contracts: [contract], baseline_sha: baseline,
    candidate_sha: candidate, catalog_commit: pack.knowledge.revision, requirement_refs: [requirement],
    changes: [{ path, diff_material_ref: diff }], catalog: { requirements: [{ id: requirement, material_ref: "rule:" + requirement }] },
    review_request: { requirements: [{ id: requirement, material_ref: "rule:" + requirement, authority: "LOCAL_CALIBRATION",
      status: "CONFIRMED_LOCAL", kind: "PRESERVE" }], known_gaps: [] },
    materials: [
      { material_ref: "rule:" + requirement, kind: "REGISTERED_RULE_EXCERPT", path: rulePath, git_commit: pack.knowledge.revision,
        sha256: sha(rule), content: rule },
      { material_ref: diff, kind: "UNTRUSTED_DIFF", path, content: "- worker_lease_ms\n+ worker_lease_ms * 60\n" },
    ],
  } as unknown as ReleaseBundle;
  const proposal = {
    requirement_refs: [requirement], evidence_refs: [diff, "rule:" + requirement], payload: { draft: {
      capability_ref: contract.capability_ref, diff_ref: diff, requirement_ref: requirement, changed_fields: ["worker_lease_ms"],
      inputs: [{ name: "case", value: "abandoned_job_recovery" }], control_inputs: [{ name: "case", value: "fresh_job_with_healthy_worker" }],
      observation_field: "accepted_job_completed_by_deadline", expected_value: "true", expected_baseline: "true", expected_candidate: "false",
      phase_stages: contract.stages, operator: "EQUALS", control_relation: "SAME", plan_semantics_version: 2, forecast_relation: "DIFFERENT",
      control_reason: "健康任务经同一 Worker 和模型执行，无须恢复旧租约。",
      change_reason: "过长的空闲时限可能延迟原 Job 的重新领取。",
    } },
  } as unknown as DraftProposal;
  return { bundle, proposal, pack, baseline };
}

test("同项目版本的三组资产独立，异域能力不能由任务安装", () => {
  const { bundle, pack, baseline } = fixture();
  verifyCapabilitySource("ml-inference");
  validatePlanningAuthority([contract], "ml-inference");
  assert.equal(planningContractView(contract, bundle).capability_ref, "experiment.ml_lease_recovery");
  assert.throws(() => validatePlanningAuthority([contract]), /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  assert.throws(() => validatePlanningAuthority([contract, capabilityContract], "ml-inference"), /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  assert.throws(() => new ProjectReviewAdmission({
    tenant_id: "tenant", project_id: "support", product_id: "evid-support", business_pack: pack,
    repository: { kind: "LOCAL_REGISTERED_GIT", repository_ref: "evid-support" },
    comparison: { basis: "REGISTERED_BASELINE", baseline_commit: baseline },
  }), /REVIEW_PROJECT_PACK_MISMATCH/);
});

test("ML 复用同一阶段编译。规则值、候选预测和真实执行权限各自有来源", () => {
  const { bundle, proposal } = fixture();
  const compile = () => planningForBundle(bundle).compile(bundle, proposal);
  assert.deepEqual(selectableCapabilityDiffs(bundle, contract), ["diff:queue"]);
  const result = compile();
  assert.equal(result.status, "BOUND_PLAN");
  assert.equal((result.phase_plan?.normative_assertion as Json)?.expected_value, "true");
  assert.equal(result.phase_plan?.expected_candidate, "false");
  assert.equal(result.dispatch_qualified, false);

  const { inputs, control_inputs } = proposal.payload.draft;
  Object.assign(proposal.payload.draft, { inputs: control_inputs, control_inputs: inputs });
  assert.ok(compile().issues.some(issue => issue.code === "ML_RECOVERY_REQUIRES_ABANDONED_LEASE"));
  Object.assign(proposal.payload.draft, { inputs, control_inputs });

  const diff = bundle.materials.find(material => material.kind === "UNTRUSTED_DIFF")!;
  const path = "sut/ml-inference/src/inference_service/gateway/app.py";
  diff.path = path;
  bundle.changes[0]!.path = path;
  assert.deepEqual(selectableCapabilityDiffs(bundle, contract), []);
  assert.ok(compile().issues.some(issue => issue.code === "PHASE_CHANGE_OUTSIDE_CAPABILITY_SOURCE"));
});
