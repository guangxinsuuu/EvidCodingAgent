import { createHash } from "node:crypto";
import { evidenceReviewDigest, parseEvidenceReviewInput, type EvidenceMaterial } from "@egap/contracts";
import { RegisteredArchive, type ArchiveRead, type BoundedReadRegistry } from "./evidence-mcp.js";
import { matchesPostReplay, type R6PostReplayArchive } from "./r6-post-replay-evidence.js";
import type { RepairApprovalStore } from "./repair-approvals.js";
import type { Actor } from "./types.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const kind = "R6_POST_REEVALUATION_REPLAY_RECEIPT";
const phase = "AFTER_REEVALUATION_COMPLETED";
type NativeOriginals = Awaited<ReturnType<R6PostReplayArchive["readWithTargets"]>>;

/** 同一审批、确切客户产品候选和试验原件始终对应同一个审阅 Run，重试与模型额度无关。 */
export function r6PostReplayRunId(actor: Actor, attachment: R6PostReplayArchive["attachment"]): string {
  const identity = evidenceReviewDigest(["R6_POST_REPLAY_EVIDENCE_V1", actor.tenant_id, attachment]).slice(0, 32);
  return identity.slice(0, 8) + "-" + identity.slice(8, 12) + "-5" + identity.slice(13, 16) +
    "-8" + identity.slice(17, 20) + "-" + identity.slice(20);
}

function buildMaterials(originals: NativeOriginals, projectTenant: string): EvidenceMaterial[] {
  const { proof, targets } = originals;
  return proof.observations.map(observation => {
    const target = targets.find(row => row.case === observation.case);
    if (!target) throw new Error("R6_POST_REPLAY_REVIEW_TARGET_UNBOUND");
    const content = JSON.stringify({
      trial_id: proof.trial_id, candidate_sha: proof.candidate_sha, candidate_tree: proof.candidate_tree,
      phase, requirement_ref: proof.requirement_ref, ...observation, claim_scope: "OBSERVED_REPLAY_RELATION_ONLY",
    }, null, 2);
    // tenant_id 是 Workbench 审查租户。票据和 J1 引用从已核对的产品租户原件匿名化后派生。
    return { kind, material_ref: `r6-replay:${proof.evidence_sha256}:${observation.case}`,
      title: observation.case === "late_usage" ? "申请前迟到用量的重放原回执" : "申请后用量的重放原回执", sha256: sha(content), content,
      provenance: { tenant_id: projectTenant, historical_run_id: proof.trial_id, phase,
        job_id: target.job_id, ticket_id: target.ticket_id, ticket_revision: target.ticket_revision,
        candidate_sha: proof.candidate_sha, source_ref: observation.operation_ref, source_sha256: observation.replay_receipt_sha256 } };
  });
}

/**
 * 负责人和已封存审批 → 真实原操作 → 冻结补证任务 → MCP。Graph 读原件并提出审阅答复。
 * 常量中的观察范围服务于此任务。产品操作、验收结论和发布门禁仍由各自的已有权威负责。
 */
export async function prepareR6PostReplayReview(
  store: Pick<RepairApprovalStore, "view">, actor: Actor, source: R6PostReplayArchive,
  assertWorker: () => Promise<void>, signal: AbortSignal,
) {
  const sourceScope = source.attachment, runId = r6PostReplayRunId(actor, sourceScope);
  const binding = async () => {
    signal.throwIfAborted();
    await assertWorker();
    const view = await store.view(sourceScope.approval_id, actor);
    if (!matchesPostReplay(view, source) || actor.tenant_id !== view.reviewed_object.brief.project.tenant_id)
      throw new Error("R6_POST_REPLAY_CANDIDATE_MISMATCH");
    return { approval_id: view.approval_id, version: view.version, dispatch_id: view.attempt!.dispatch_id,
      tenant_id: view.reviewed_object.brief.project.tenant_id, project_id: view.reviewed_object.brief.project.project_id };
  };
  const bound = await binding(), bindingDigest = evidenceReviewDigest(bound);
  const assertCurrent = async () => {
    if (evidenceReviewDigest(await binding()) !== bindingDigest) throw new Error("R6_POST_REPLAY_REVIEW_SCOPE_CHANGED");
  };
  const freshMaterials = async () => {
    await assertCurrent();
    const { proof, targets } = await source.readWithTargets(signal);
    await assertCurrent();
    if (proof.approval_id !== sourceScope.approval_id || proof.trial_id !== sourceScope.trial_id ||
        proof.candidate_sha !== sourceScope.candidate_sha || proof.candidate_tree !== sourceScope.candidate_tree ||
        proof.evidence_sha256 !== sourceScope.evidence_sha256) throw new Error("R6_POST_REPLAY_ORIGINALS_CHANGED");
    return buildMaterials({ proof, targets }, bound.tenant_id);
  };
  const materials = await freshMaterials(), materialsDigest = evidenceReviewDigest(materials);
  const requestItems = materials.map(({ provenance, title }, index) => {
    const { tenant_id, historical_run_id, phase: scope, job_id, ticket_id, ticket_revision } = provenance;
    return { item_id: "replay-receipt:" + String(index + 1), kind, required: true,
      target: { tenant_id, historical_run_id, phase: scope, job_id, ticket_id, ticket_revision },
      acceptance_criteria: [title, "引用实际返回的 Job 角色、原快照和原申请是否保持，以及额外操作的观察。"] };
  });
  const taskRef = `replay-review:${runId}`;
  const task = parseEvidenceReviewInput({
    schema_version: 2, task_mode: "EVIDENCE_REVIEW", scope: "LOCAL_ARCHIVED_EVIDENCE",
    tenant_id: bound.tenant_id, candidate_sha: sourceScope.candidate_sha, historical_run_id: sourceScope.trial_id,
    request_id: taskRef, request_spec_revision: 1, request_spec_sha256: evidenceReviewDigest([bound, sourceScope, requestItems]),
    case_id: bound.approval_id, case_scope_revision: bound.version, task_id: taskRef,
    obligation_id: "R6:ORIGINAL_REQUEST_AFTER_REEVALUATION",
    source_bundle_id: bound.approval_id, source_bundle_sha256: bound.approval_id,
    goal: "分别核对两条工况在 J2 完成后重放原请求时返回的是原申请 J1 还是重评 J2，并说明旧记录和附带操作的实际观察。逐项引用已读原件。",
    reviewed_policy: { policy_id: "r6-post-replay-evidence-inspection", policy_version: "1",
      sha256: evidenceReviewDigest([kind, phase, requestItems.map(row => row.acceptance_criteria)]) },
    authorized_manifest: { manifest_id: "r6-post-replay:" + sourceScope.evidence_sha256, manifest_version: "1", sha256: materialsDigest },
    request_items: requestItems, materials,
  });
  const archive = new RegisteredArchive();
  archive.register(runId, materials);
  const reauthorize = async (requestedRun: string) => {
    if (requestedRun !== runId) throw new Error("R6_POST_REPLAY_READ_SCOPE_DENIED");
    if (evidenceReviewDigest(await freshMaterials()) !== materialsDigest) throw new Error("R6_POST_REPLAY_ORIGINALS_CHANGED");
  };
  const registry: BoundedReadRegistry = {
    async list(requestedRun) {
      await reauthorize(requestedRun);
      return archive.list(requestedRun);
    },
    async read(input: ArchiveRead) {
      // 先验证 Run 和窗格。回执要等只读来源、审批及原内容重新核对后才交给 Runtime。
      const excerpt = archive.read(input);
      await reauthorize(input.run_id);
      return excerpt;
    },
  };
  return { runId, task, registry, assertCurrent };
}
