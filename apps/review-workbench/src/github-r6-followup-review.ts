import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { digest, repairRecheckReadStatus, saasR6RecheckVerdict, validateBundle,
  type Json, type RunState } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { parseGitHubRepairBrief } from "./github-repair-source.js";
import { runGitHubRepairRecheckGraph } from "./github-repair-recheck-worker.js";
import { PhaseResultLease } from "./phase-result-launch-store.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";
import type { PhaseRepairBrief } from "./repair-brief.js";
import { followUpApprovalBrief } from "./repair-follow-up.js";
import type { RepairReviewObject } from "./repair-approvals.js";

const execute = promisify(execFile);
const hash = /^[a-f0-9]{64}$/;
const fields = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
function requireScope(valid: unknown, code: string): asserts valid { if (!valid) throw new Error(code); }
function absoluteFile(value: unknown): string {
  requireScope(typeof value === "string" && resolve(root, value) === value, "GITHUB_R6_FOLLOWUP_FILE_REQUIRED");
  return value;
}

/**
 * 原生 C1 失败草案和已经结算的 Graph 一起进入源码审查。再次读取时重验原件，
 * 旧批准只说明谁负责和允许的范围，不能直接派发这一次编码。
 */
export async function loadGitHubR6FollowUpReview(frozenConfigFile: string, signal: AbortSignal) {
  const path = resolve(root, frozenConfigFile), bytes = await readPhasePrivateFile(path, 16_384);
  const config = fields(JSON.parse(bytes.toString("utf8")));
  const { graph_config_file: graphFile, expected_native_draft_digest: expected } = config;
  requireScope(Object.keys(config).length === 3 && config.schema_version === 1 && typeof graphFile === "string" &&
    resolve(root, graphFile) === graphFile && typeof expected === "string" && hash.test(expected),
  "GITHUB_R6_FOLLOWUP_REVIEW_CONFIG_INVALID");
  const graphBytes = await readPhasePrivateFile(graphFile, 16_384), graph = fields(JSON.parse(graphBytes.toString("utf8")));
  const readDsn = async (file: unknown) => {
    const dsn = (await readPhasePrivateFile(absoluteFile(file), 16_384)).toString("utf8").trim();
    assertLocalDatabase(dsn);
    return dsn;
  };
  const [runtimeDsn, workbenchDsn] = await Promise.all([readDsn(graph.runtime_dsn_file), readDsn(graph.workbench_dsn_file)]);
  const result = fields(await runGitHubRepairRecheckGraph(graphFile, "status", signal));
  requireScope(result.pending_reconciliation === false && typeof result.run_id === "string",
    "GITHUB_R6_FOLLOWUP_GRAPH_UNSETTLED");
  const lease = await PhaseResultLease.acquire(runtimeDsn, result.run_id);
  const client = new pg.Client({ connectionString: workbenchDsn, connectionTimeoutMillis: 2500, statement_timeout: 3000 });
  try {
    const openSignal = AbortSignal.any([signal, lease.signal]);
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows: [approval] } = await client.query<{ reviewed_object: RepairReviewObject }>(
      "SELECT reviewed_object FROM egap_repair_reviews.approvals WHERE id=$1", [graph.approval_id]);
    requireScope(approval && digest(approval.reviewed_object) === graph.approval_id, "GITHUB_R6_FOLLOWUP_ORIGINAL_APPROVAL_CHANGED");
    const { github_origin: origin, authority: _, ...original } = parseGitHubRepairBrief(approval.reviewed_object.brief);
    const prior: PhaseRepairBrief = { ...original, authority: "LOCAL_SCOPED_VERIFICATION" };
    const saved = await lease.auditSnapshot(prior.review_run_id);
    const task = validateBundle(saved.row.bundle), source = task.repair_recheck_source;
    const state = saved.row.state as unknown as RunState, proof = repairRecheckReadStatus(task, state);
    requireScope(source && state.status === "STOPPED" && source.schema_version === 5 &&
      digest(task) === saved.row.bundle_digest && source.review_run_id === result.run_id &&
      source.original_finding_run_id === prior.review_run_id && source.original_bundle_digest === prior.review_bundle_digest &&
      source.finding_ref === prior.finding.ref && source.requirement_ref === "R6" && proof.status === "REPAIR_RECHECK_READ_COMPLETE" &&
      proof.business_verdict === saasR6RecheckVerdict.needsReview &&
      saved.calls.every(call => call.status === "COMPLETED") && saved.operations.every(op => op.status === "COMPLETED"),
    "GITHUB_R6_FOLLOWUP_GRAPH_SCOPE_CHANGED");
    requireScope(typeof graph.audit_config_file === "string", "GITHUB_R6_FOLLOWUP_AUDIT_REQUIRED");
    const { stdout } = await execute(join(root, "tools/product-boundary/.venv/bin/python"),
      [join(root, "tools/platform-boundary/github_r6_followup_draft.py"), "--config", graph.audit_config_file],
      { cwd: root, signal: openSignal, timeout: 20_000, maxBuffer: 64_000, encoding: "utf8",
        env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    const { brief_digest: nativeDigest, ...native } = fields(JSON.parse(stdout)), changed = fields(native.source);
    requireScope(native.kind === "PROPOSED_GITHUB_R6_FOLLOWUP" && native.status === "PENDING_SOURCE_OWNER_REVIEW" &&
      nativeDigest === expected && digest(native) === expected && native.repair_authorized === false &&
      native.final_eligible === false && native.release_authorized === false &&
      native.original_repair_approval_id === graph.approval_id && native.original_finding_ref === source.finding_ref &&
      digest(native.github_origin) === digest(origin) && native.recheck_run_id === source.experiment_run_id &&
      native.recheck_permit_id === source.permit_id && native.subject_digest === source.subject_digest &&
      native.recheck_evidence_digest === graph.native_evidence_digest && digest(native.baseline) === digest(source.baseline) &&
      digest(native.c0) === digest(source.repair_input) && digest(native.c1) === digest(source.candidate),
    "GITHUB_R6_FOLLOWUP_DRAFT_MISMATCH");
    const change = task.changes.length === 1 ? task.changes[0] : undefined;
    const sourcePath = changed.path, fileHash = changed.candidate_file_sha256;
    const diff = task.materials.find(m => m.material_ref === change?.diff_material_ref && m.kind === "UNTRUSTED_DIFF");
    requireScope(typeof sourcePath === "string" && prior.proposed_source_paths.some(row => row.path === sourcePath) &&
      typeof fileHash === "string" && hash.test(fileHash) && diff?.source_path === sourcePath &&
      diff.sha256 === fields(changed.diff_sha256).baseline_to_c1, "GITHUB_R6_FOLLOWUP_FILE_CHANGED");
    const observation = (side: "baseline" | "candidate") => {
      const observed = fields(fields(native.observations)[side]);
      const role = (kind: "main" | "control") => {
        const current = fields(observed[kind]), expectedCase = prior.recheck[kind === "main" ? "main_case" : "control_case"];
        requireScope(typeof expectedCase === "string" && current.case === expectedCase &&
          current.source_coverage_before_reevaluation === "SEALED" && current.ordinary_retry_returned_original === true &&
          typeof current.explicit_reevaluation_created_new === "boolean", "GITHUB_R6_FOLLOWUP_OBSERVATION_MISMATCH");
        return { case_name: expectedCase, new_job_created: current.explicit_reevaluation_created_new };
      };
      return { main: role("main"), control: role("control") };
    };
    const closure = { schema_version: 1, kind: "PROPOSED_FOLLOWUP_REPAIR", authority: "LOCAL_INDEPENDENT_RECHECK",
      review_run_id: source.review_run_id, review_bundle_digest: saved.row.bundle_digest, original_finding_run_id: prior.review_run_id,
      source_finding_ref: source.finding_ref, original_repair_brief_digest: prior.brief_digest, project: prior.project,
      source: { ...prior.source, candidate: source.candidate }, previous_repair_input: source.repair_input,
      proposed_source_paths: [{ path: sourcePath, candidate_sha256: fileHash, diff_material_ref: diff.material_ref, diff_sha256: diff.sha256 }],
      recurrence: { requirement_ref: source.requirement_ref, obligation_ref: source.obligation_ref, verdict: saasR6RecheckVerdict.needsReview,
        experiment_run_id: source.experiment_run_id, permit_id: source.permit_id, evidence_digest: source.evidence_digest,
        subject_digest: source.subject_digest, observations: { baseline: observation("baseline"), candidate: observation("candidate") },
        evidence: [...source.materials], root_cause: "NOT_ESTABLISHED" },
      retained_recheck: prior.recheck, model_review_status: state.status, model_unknown_calls: 0,
      model_reconciliation_required: false, authorization_status: "PENDING_REVIEW", repair_authorized: false,
      final_eligible: false, release_authorized: false } satisfies Omit<Parameters<typeof followUpApprovalBrief>[1], "brief_ref" | "brief_digest">;
    const fingerprint = digest({ ...closure, native_draft_digest: expected, origin });
    // C2 票据保存直接前驱的只读入口和原始 C0 许可。QA 仍须独立核对这条链。
    const auditPath = absoluteFile(graph.audit_config_file);
    const audit = fields(JSON.parse((await readPhasePrivateFile(auditPath, 16_384)).toString("utf8")));
    const phase = fields(JSON.parse((await readPhasePrivateFile(absoluteFile(audit.phase_recheck_config_file), 65_536)).toString("utf8")));
    const ticketPath = absoluteFile(phase.repair_ticket_file);
    const ticket = fields(JSON.parse((await readPhasePrivateFile(ticketPath, 65_536)).toString("utf8")));
    requireScope(ticket.original_permit_id === origin.permit_id && ticket.subject_digest === source.subject_digest &&
      digest(ticket.subject) === source.subject_digest && audit.permit_id === source.permit_id,
    "GITHUB_R6_FOLLOWUP_PREDECESSOR_CHANGED");
    await lease.assertHeld(); openSignal.throwIfAborted();
    requireScope((await readPhasePrivateFile(path, 16_384)).equals(bytes) &&
      (await readPhasePrivateFile(graphFile, 16_384)).equals(graphBytes), "GITHUB_R6_FOLLOWUP_INSTALLATION_CHANGED");
    return { brief: followUpApprovalBrief(prior, { ...closure, brief_ref: `repair-followup:${fingerprint}`, brief_digest: fingerprint }),
      approver_actor_id: approval.reviewed_object.approver_actor_id, original_phase_file: absoluteFile(ticket.original_phase_file),
      original_permit_id: origin.permit_id, prior_recheck_ticket_file: ticketPath, prior_recheck_permit_id: source.permit_id,
      prior_recheck_result_config_file: auditPath, prior_recheck_worker_config_file: graphFile };
  } finally { try { await client.end(); } finally { await lease.close(); } }
}
