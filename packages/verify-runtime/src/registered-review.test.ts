import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { readBusinessPackInstallation } from "./business-pack-installation.js";
import { Runtime } from "./runtime.js";
import { buildAcceptedPhaseHandoff } from "./phase-handoff.js";
import { installedBusinessPack, ProjectReviewAdmission, type RegisteredReviewProject } from "./registered-review.js";
import { digest, sha, validateBundle, type ReleaseBundle, type RuntimeConfig } from "./types.js";

const pack = installedBusinessPack("saas-support");
const baseline = "a".repeat(40);
const repository = "https://github.com/guangxinsuuu/EvidSupportSUT.git";
const local = { kind: "LOCAL_REGISTERED_GIT", repository_ref: "evid-support" } as const;
const databaseUrl = process.env["EGAP_VERIFY_TEST_DATABASE_URL"];

function project(tenant_id: string): RegisteredReviewProject {
  return {
    tenant_id, project_id: "support", product_id: "evid-support", repository: local,
    comparison: { basis: "REGISTERED_BASELINE", baseline_commit: baseline }, business_pack: pack,
  };
}

/** 合成 Git 身份夹具。验证装配、项目权限和账本，不证明真实远端或候选运行。 */
function bundle(id = "policies-review", candidate = "b".repeat(40)): ReleaseBundle {
  const physical = "src/genai_support/decision.py";
  const prefix = "services/genai-support-sut/";
  const path = prefix + physical;
  const content = "-return stored_decision\n+return reevaluate()\n";
  return validateBundle({
    schema_version: 2, task_mode: "RELEASE_VERIFICATION", scope: "LOCAL_SYNTHETIC_PLANNING",
    input_provenance: "REGISTERED_EXTERNAL_PRODUCT", goal: "核对重新评估",
    baseline_sha: baseline, candidate_sha: candidate, catalog_commit: pack.knowledge.revision, catalog_basis_commit: "c".repeat(40),
    requirement_refs: [], changes: [{ path, diff_material_ref: "diff:decision" }],
    materials: [{ material_ref: "diff:decision", title: "固定差异", kind: "UNTRUSTED_DIFF", content, sha256: sha(content),
      git_commit: candidate, path, source_path: physical, repository_id: local.repository_ref }],
    catalog: { status: "DRAFT", dispatch_authorized: false }, gaps: [], current_candidate_coverage: [], evaluation_status: "NOT_RUN",
    review_request: {
      schema_version: 1, request_id: id, revision: 1, requester_ref: "lab:author", owner_ref: "lab:qa",
      goal: "核对重新评估", non_goals: [],
      baseline: { commit: baseline, reason: "已登记比较基线", source_ref: repository },
      candidate: { commit: candidate, source_ref: repository }, requirements: [], known_gaps: [], predecessor_run_id: null,
    },
    product_binding: {
      schema_version: 1, product_id: local.repository_ref, repository_url: repository, logical_prefix: prefix,
      baseline: { commit: baseline, tree: "d".repeat(40) }, candidate: { commit: candidate, tree: "e".repeat(40) },
      egap_commit: "f".repeat(40), authority: "OPERATOR_REGISTERED_LOCAL_CHECKOUT", remote_attestation: false,
    },
  });
}

test("项目任务固定三类安装资产、准确 Git 树和审查修订", () => {
  const admission = new ProjectReviewAdmission(project("tenant-a"));
  const input = bundle();
  const task = admission.freezeTask(input, local);
  assert.deepEqual(admission.admit(input, task), task);
  assert.notEqual(task.business_pack.knowledge.sha256, task.business_pack.acceptance.sha256);
  const staleAcceptance = { ...pack, acceptance: { ...pack.acceptance, revision: "other" } };
  assert.throws(() => admission.admit(input, { ...task, business_pack: staleAcceptance }), /REVIEW_TASK_BINDING_MISMATCH/);
  assert.throws(() => new ProjectReviewAdmission({ ...project("tenant-a"), business_pack: staleAcceptance }), /REVIEW_PROJECT_PACK_MISMATCH/);
  assert.throws(() => admission.admit(input, { ...task, comparison: { ...task.comparison,
    candidate: { ...task.comparison.candidate, tree: "1".repeat(40) } } }), /REVIEW_TASK_BINDING_MISMATCH/);
  assert.throws(() => admission.admit(input, { ...task, final_eligible: true }), /INVALID_REVIEW_TASK/);
  assert.throws(() => admission.admit(input, { ...task, tenant_id: "other" }), /REVIEW_TASK_BINDING_MISMATCH/);
  assert.throws(() => admission.freezeTask({ ...input, catalog_commit: "3".repeat(40) }, local), /REGISTERED_REVIEW_BUNDLE_SCOPE_MISMATCH/);
});

test("新旧验收资产可并行安装，知识与能力相同的任务仍不能跨版本复用",()=>{
  const v2=installedBusinessPack("saas-support","local-advisory.v5"),original=project("tenant-a");
  assert.deepEqual(v2.knowledge,pack.knowledge);
  assert.deepEqual(v2.execution,pack.execution);
  assert.notEqual(v2.acceptance.sha256,pack.acceptance.sha256);
  const prior=new ProjectReviewAdmission(original),next=new ProjectReviewAdmission({...original,business_pack:v2}),input=bundle();
  const oldTask=prior.freezeTask(input,local),task=next.freezeTask(input,local);
  assert.equal(prior.scopeDigest,next.scopeDigest);
  assert.notEqual(prior.profileDigest,next.profileDigest);
  assert.deepEqual(prior.admit(input,oldTask),oldTask);
  assert.deepEqual(next.admit(input,task),task);
  assert.throws(()=>next.admit(input,oldTask),/REVIEW_TASK_BINDING_MISMATCH/);
  assert.throws(()=>new ProjectReviewAdmission({...original,business_pack:{...v2,acceptance:pack.acceptance}}),
    /REVIEW_PROJECT_PACK_MISMATCH/);
  assert.throws(()=>installedBusinessPack("saas-support","../../other"),/BUSINESS_PACK_REVISION_NOT_INSTALLED/);
});

test("GitHub 来源绑定安装、仓库和目标分支，不能用数字相同的其他仓库替代", () => {
  const profile = project("tenant-a");
  const source = { kind: "GITHUB_PULL_REQUEST", installation_id: "100", repository_id: "200",
    pull_request: 18, target_commit: "2".repeat(40), target_ref: "refs/heads/main" } as const;
  const admission = new ProjectReviewAdmission({
    ...profile, repository: { kind: source.kind, installation_id: "100", repository_id: "200",
      allowed_target_refs: ["refs/heads/main"] },
    comparison: { basis: "PULL_REQUEST_MERGE_BASE" },
  });
  const input = bundle(), task = admission.freezeTask(input, source);
  assert.equal(task.comparison.basis, "PULL_REQUEST_MERGE_BASE");
  assert.throws(() => admission.freezeTask(input, { ...source, installation_id: "101" }), /REVIEW_PROJECT_SOURCE_MISMATCH/);
  assert.throws(() => admission.freezeTask(input, { ...source, repository_id: "201" }), /REVIEW_PROJECT_SOURCE_MISMATCH/);
  assert.throws(() => admission.freezeTask(input, { ...source, target_ref: "refs/heads/unregistered" }), /REVIEW_PROJECT_SOURCE_MISMATCH/);
});

test("GitHub 原生结果续查需要准确结果绑定和 Runtime 当前修订屏障", () => {
  const source = { kind: "GITHUB_PULL_REQUEST", installation_id: "100", repository_id: "200",
    pull_request: 18, target_commit: "2".repeat(40), target_ref: "refs/heads/main" } as const;
  const registered: RegisteredReviewProject = { ...project("tenant-a"), repository: {
    kind: source.kind, installation_id: source.installation_id, repository_id: source.repository_id,
    allowed_target_refs: [source.target_ref], },
    comparison: { basis: "PULL_REQUEST_MERGE_BASE" } };
  const initial = bundle();
  const result: ReleaseBundle = { ...initial, phase_result_source: {
    schema_version: 1, kind: "PAIRED_PHASE_RESULT_REVIEW", review_run_id: randomUUID(), parent_run_id: randomUUID(),
    parent_bundle_digest: digest(initial), permit_id: randomUUID(), permit_binding_digest: "1".repeat(64),
    plan_binding_digest: "2".repeat(64), evidence_digest: "3".repeat(64), baseline_sha: initial.baseline_sha,
    candidate_sha: initial.candidate_sha, materials: [], authority: "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",
    business_execution_authorized: false, inherits_parent_coverage: false, release_authorized: false,
  } };
  const binding = digest(result.phase_result_source);
  assert.throws(() => new ProjectReviewAdmission(registered).freezeTask(result, source), /REGISTERED_REVIEW_BUNDLE_SCOPE_MISMATCH/);
  assert.throws(() => new ProjectReviewAdmission(registered, "0".repeat(64)).freezeTask(result, source),
    /REGISTERED_REVIEW_BUNDLE_SCOPE_MISMATCH/);
  const authorized = new ProjectReviewAdmission(registered, binding);
  assert.equal(authorized.freezeTask(result, source).bundle_sha256, digest(result));
  const config: RuntimeConfig = { databaseUrl: "postgresql://localhost/test", plannerPrompt: "phase result",
    registeredProject: registered, githubPhaseResultBinding: binding,
    model: { endpoint: "http://127.0.0.1:1", name: "unused-test-model", digest: "1".repeat(64), timeoutMs: 1000, maxOutputTokens: 512 } };
  assert.throws(() => new Runtime(config), /GITHUB_PHASE_RESULT_REQUIRES_CURRENT_REVIEW_FENCE/);
});

test("安装侧检查实际文件并拒绝用同一实物覆盖执行和验收资产", () => {
  const folder = mkdtempSync(join(tmpdir(), "egap-pack-lock-"));
  try {
    const files = { knowledge: { "rules.json": sha("rules") },
      execution: { "runner.json": sha("runner") }, acceptance: { "checker.json": sha("checker") } };
    for (const name of ["rules", "runner", "checker"]) writeFileSync(join(folder, name + ".json"), name);
    const binding = { ...pack,
      knowledge: { ...pack.knowledge, sha256: digest(files.knowledge) },
      execution: { ...pack.execution, sha256: digest(files.execution) },
      acceptance: { ...pack.acceptance, sha256: digest(files.acceptance) },
    };
    const manifest = pathToFileURL(join(folder, "lock.json"));
    const root = pathToFileURL(folder + "/");
    const installation = { schema_version: 1, authority_scope: "LOCAL_CALIBRATION", binding, files };
    writeFileSync(manifest, JSON.stringify(installation));
    assert.deepEqual(readBusinessPackInstallation(manifest, root), binding);
    writeFileSync(join(folder, "checker.json"), "new-checker");
    assert.throws(() => readBusinessPackInstallation(manifest, root), /BUSINESS_ASSET_BYTES_MISMATCH/);
    writeFileSync(manifest, JSON.stringify({ ...installation,
      binding: { ...binding, acceptance: { ...binding.acceptance, sha256: binding.execution.sha256 } },
      files: { ...files, acceptance: files.execution } }));
    assert.throws(() => readBusinessPackInstallation(manifest, root), /BUSINESS_ASSET_INSTALLATION_BOUNDARY/);
    const aliased = { "checker-link.json": sha("runner") };
    linkSync(join(folder, "runner.json"), join(folder, "checker-link.json"));
    writeFileSync(manifest, JSON.stringify({ ...installation,
      binding: { ...binding, acceptance: { ...binding.acceptance, sha256: digest(aliased) } },
      files: { ...files, acceptance: aliased } }));
    assert.throws(() => readBusinessPackInstallation(manifest, root), /BUSINESS_ASSET_INSTALLATION_BOUNDARY/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("PG：登记项目隔离重复审查编号、前驱、Run token 和取消", { skip: !databaseUrl }, async () => {
  const configs: RuntimeConfig = { databaseUrl: databaseUrl!,
    model: { endpoint: "http://127.0.0.1:1", name: "unused-test-model", digest: "1".repeat(64), timeoutMs: 1000, maxOutputTokens: 512 },
    plannerPrompt: "合成装配检查" };
  const projectA = project("tenant-" + randomUUID()), projectB = project("tenant-" + randomUUID());
  const runtimeA = new Runtime({ ...configs, registeredProject: projectA });
  const runtimeB = new Runtime({ ...configs, registeredProject: projectB });
  const legacy = new Runtime(configs);
  const idA = randomUUID(), idB = randomUUID(), requestId = "request-" + randomUUID();
  const token = "synthetic-shared-token-used-to-prove-the-project-check";
  const admissionA = new ProjectReviewAdmission(projectA), admissionB = new ProjectReviewAdmission(projectB);
  const inputA = bundle(requestId), inputB = bundle(requestId, "3".repeat(40));
  const taskA = admissionA.freezeTask(inputA, local), taskB = admissionB.freezeTask(inputB, local);
  try {
    await runtimeA.store.migrate();
    await assert.rejects(runtimeA.acceptRun(inputA, token, undefined, idA), /REGISTERED_REVIEW_TASK_REQUIRED/);
    await runtimeA.acceptRun(inputA, token, undefined, idA, taskA);
    await runtimeB.acceptRun(inputB, token, undefined, idB, taskB);
    await runtimeA.acceptRun(inputA, token, undefined, idA, taskA);
    await assert.rejects(runtimeA.acceptRun(inputB, token, undefined, randomUUID(), admissionA.freezeTask(inputB, local)),
      /REVIEW_REQUEST_REVISION_CONFLICT/);
    await runtimeA.authorize(idA, token);
    for (const other of [runtimeB, legacy]) {
      await assert.rejects(other.authorize(idA, token), /ACCESS_DENIED/);
      await assert.rejects(other.reconcileProjection(idA), /ACCESS_DENIED/);
      await assert.rejects(other.cancel(idA), /ACCESS_DENIED/);
    }
    const nextB = validateBundle({ ...inputB, review_request: { ...inputB.review_request, revision: 2, predecessor_run_id: idA } });
    await assert.rejects(runtimeB.acceptRun(nextB, token, undefined, randomUUID(), admissionB.freezeTask(nextB, local)),
      /REVIEW_PREDECESSOR_MISMATCH/);
    const projection = await runtimeA.reconcileProjection(idA);
    assert.equal(projection.status, "ACTIVE");
    assert.deepEqual(projection.review_task, taskA);
    assert.equal(projection.model_calls_used, 0);
    assert.deepEqual(projection.current_candidate_coverage, []);
    const row = (await runtimeA.store.pool.query("SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=$1", [idA])).rows[0]!;
    assert.throws(() => buildAcceptedPhaseHandoff({ run: row, operations: [], calls: [], observed_at: "" },
      { run_id: idA, baseline_sha: inputA.baseline_sha, candidate_sha: inputA.candidate_sha }), /REGISTERED_ADVISORY_RUN_NOT_EXECUTABLE/);
  } finally {
    await runtimeA.store.pool.query("DELETE FROM verify_runtime.runs WHERE id=ANY($1::uuid[])", [[idA, idB]]);
    await Promise.all([runtimeA.close(), runtimeB.close(), legacy.close()]);
  }
});
