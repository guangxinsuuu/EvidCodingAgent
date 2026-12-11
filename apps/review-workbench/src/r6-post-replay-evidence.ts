import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import type { RepairApprovalStore } from "./repair-approvals.js";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const hash = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const trial = /^r6-replay-[a-f0-9]{24}$/;
const caseNames = ["late_usage", "post_claim_usage"] as const;
const checks = [
  "same_experiment_candidate_and_scope", "reevaluation_new_job_and_parent", "old_snapshot_immutable",
  "original_claim_identity_and_time_immutable", "predeclared_event_and_coverage_identity_immutable",
  "reevaluation_uses_changed_facts", "ordinary_retries_reuse_original_job", "snapshot_unchanged_during_post_replay",
] as const;
const profile = "R6_ORIGINAL_REQUEST_AFTER_REEVALUATION_V1";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

interface Attachment {
  approval_id: string;
  candidate_sha: string;
  candidate_tree: string;
  trial_id: string;
  evidence_sha256: string;
}

/** 把只读原件的规范字节与所登记的试验核对，再投影 Web 可见字段。 */
export function projectR6PostReplayEvidence(envelope: unknown, attachment: Attachment) {
  const code = "R6_POST_REPLAY_ORIGINALS_CHANGED";
  if (!isRecord(envelope) || typeof envelope.evidence_json !== "string" ||
      envelope.evidence_sha256 !== attachment.evidence_sha256 ||
      createHash("sha256").update(envelope.evidence_json).digest("hex") !== attachment.evidence_sha256)
    throw new Error(code);
  const proof: unknown = JSON.parse(envelope.evidence_json);
  if (!isRecord(proof) || proof.schema_version !== 1 || proof.profile !== profile ||
      proof.candidate_sha !== attachment.candidate_sha || proof.trial_id !== attachment.trial_id ||
      !matches(proof.deployment_binding_sha256, hash) || !matches(proof.recorded_executor_sha256, hash) ||
      proof.new_business_executed !== false || proof.current_candidate_coverage_updated !== false ||
      proof.final_eligible !== false || proof.release_authorized !== false ||
      !Array.isArray(proof.cases) || proof.cases.length !== caseNames.length) throw new Error(code);
  const cases: unknown[] = proof.cases;
  const observations = caseNames.map(name => {
    const row = cases.find(item => isRecord(item) && item.case === name);
    if (!isRecord(row)) throw new Error(code);
    const checked = row.checks;
    if (!isRecord(checked) || Object.keys(checked).length !== checks.length ||
        !checks.every(check => typeof checked[check] === "boolean") ||
        !matches(row.operation_ref, hash) || !matches(row.replay_receipt_sha256, hash) ||
        !matches(row.observation_sha256, hash) || typeof row.no_new_jobs_deliveries_or_model_calls !== "boolean" ||
        (row.observed_job_role !== "J1" && row.observed_job_role !== "J2" && row.observed_job_role !== "UNRESOLVED"))
      throw new Error(code);
    const failedChecks: string[] = checks.filter(check => checked[check] === false);
    if (!row.no_new_jobs_deliveries_or_model_calls) failedChecks.push("no_new_jobs_deliveries_or_model_calls");
    const preserved = failedChecks.length === 0;
    if (row.status !== (preserved ? "SCOPED_PRESERVED" : "SCOPED_COUNTEREXAMPLE") ||
        preserved && row.observed_job_role !== "J1") throw new Error(code);
    return { case: name, observed_job_role: row.observed_job_role,
      original_snapshot_unchanged: checked.old_snapshot_immutable === true && checked.snapshot_unchanged_during_post_replay === true,
      original_claim_unchanged: checked.original_claim_identity_and_time_immutable === true,
      no_new_jobs_deliveries_or_model_calls: row.no_new_jobs_deliveries_or_model_calls,
      failed_checks: failedChecks, operation_ref: row.operation_ref,
      replay_receipt_sha256: row.replay_receipt_sha256, observation_sha256: row.observation_sha256 };
  });
  const status = observations.every(row => row.failed_checks.length === 0) ? "SCOPED_PRESERVED" : "SCOPED_COUNTEREXAMPLE";
  if (proof.result !== status || observations[0]!.operation_ref === observations[1]!.operation_ref) throw new Error(code);
  return { status, requirement_ref: "R6", profile, ...attachment, observations,
    current_candidate_coverage_updated: false, final_eligible: false, release_authorized: false } as const;
}

export interface R6PostReplayReader {
  readonly attachment: Readonly<Attachment>;
  read(signal: AbortSignal): Promise<ReturnType<typeof projectR6PostReplayEvidence>>;
}

type Target = { case: typeof caseNames[number]; job_id: string; ticket_id: string; ticket_revision: number };

export interface R6PostReplayArchive extends R6PostReplayReader {
  readWithTargets(signal: AbortSignal): Promise<{ proof: ReturnType<typeof projectR6PostReplayEvidence>; targets: Target[] }>;
}

function readTargets(envelope: unknown, expectedEvidence: string): Target[] {
  const code = "R6_POST_REPLAY_REVIEW_TARGET_CHANGED";
  if (!isRecord(envelope) || typeof envelope.target_binding_json !== "string" ||
      createHash("sha256").update(envelope.target_binding_json).digest("hex") !== envelope.target_binding_sha256) throw new Error(code);
  const binding: unknown = JSON.parse(envelope.target_binding_json);
  if (!Array.isArray(binding) || binding.length !== 2 || binding[0] !== expectedEvidence ||
      !Array.isArray(binding[1]) || binding[1].length !== caseNames.length) throw new Error(code);
  const rows: unknown[] = binding[1];
  const targets = caseNames.map(name => {
    const row = rows.find(item => isRecord(item) && item.case === name);
    if (!isRecord(row) || !matches(row.job_id, /^job:[a-f0-9]{64}$/) || !matches(row.ticket_id, /^ticket:[a-f0-9]{64}$/) ||
        typeof row.ticket_revision !== "number" || !Number.isSafeInteger(row.ticket_revision) || row.ticket_revision < 1) throw new Error(code);
    return { case: name, job_id: row.job_id, ticket_id: row.ticket_id, ticket_revision: row.ticket_revision };
  });
  if (new Set(targets.map(target => target.job_id)).size !== caseNames.length ||
      new Set(targets.map(target => target.ticket_id)).size !== caseNames.length) throw new Error(code);
  return targets;
}

/** HTTP 与 Agent 共用候选核对。两条路径均先从审批账本得到已结算的产物，再打开产品原件。 */
export function matchesPostReplay(view: Awaited<ReturnType<RepairApprovalStore["view"]>>, reader: R6PostReplayReader): boolean {
  const { brief } = view.reviewed_object;
  const outcome = view.outcome?.result, attachment = reader.attachment;
  return brief.source.product_id === "evid-support" && brief.finding.requirement_ref === "R6" &&
    brief.recheck.source_result_protocol === "saas-reevaluation-admission-v1" &&
    view.attempt?.state === "DISPATCH_ADMITTED" && outcome?.status === "CANDIDATE_PROPOSED" &&
    view.approval_id === attachment.approval_id && outcome.candidate_commit === attachment.candidate_sha &&
    outcome.candidate_tree === attachment.candidate_tree;
}

/**
 * 私有安装清单 → 原件 CLI → 只读 PG 与原件。Workbench 页面只传批准 ID。
 * 试验、候选树、观察摘要和读身份随安装固定，访问过程核对输入文件仍是同一字节。
 */
export async function loadR6PostReplayReaders(files: readonly string[]): Promise<ReadonlyMap<string, R6PostReplayArchive>> {
  const readers = new Map<string, R6PostReplayArchive>();
  for (const filename of files) {
    const configFile = resolve(root, filename), installed = await readPhasePrivateFile(configFile, 16_384);
    const value: unknown = JSON.parse(installed.toString("utf8"));
    if (!isRecord(value) || Object.keys(value).length !== 8 || value.schema_version !== 1 ||
        !matches(value.approval_id, hash) || !matches(value.candidate_sha, commit) || !matches(value.candidate_tree, commit) ||
        !matches(value.trial_id, trial) || !matches(value.evidence_sha256, hash) || !matches(value.experiment, /^[a-z0-9_-]{3,40}$/) ||
        typeof value.reader_dsn_file !== "string" || resolve(root, value.reader_dsn_file) !== value.reader_dsn_file ||
        readers.has(value.approval_id)) throw new Error("R6_POST_REPLAY_INSTALLATION_INVALID");
    const { approval_id, candidate_sha, candidate_tree, trial_id, evidence_sha256, reader_dsn_file, experiment } = value;
    const attachment = Object.freeze({ approval_id, candidate_sha, candidate_tree, trial_id, evidence_sha256 });
    const reader = await readPhasePrivateFile(reader_dsn_file, 16_384);
    const unchanged = async () => {
      const [configNow, readerNow] = await Promise.all([readPhasePrivateFile(configFile, 16_384),
        readPhasePrivateFile(reader_dsn_file, 16_384)]);
      if (!configNow.equals(installed) || !readerNow.equals(reader)) throw new Error("R6_POST_REPLAY_INSTALLATION_CHANGED");
    };
    const readFresh = async (signal: AbortSignal, withTargets: boolean) => {
      await unchanged();
      // 只有本次候选的控制面投影进入 HTTP，Python 子进程的错误与源连接串留在本机。
      const { stdout } = await execute(join(root, "tools/product-boundary/.venv/bin/python"),
        [join(root, "tools/platform-boundary/saas_r6_post_reevaluation_originals.py"), "--envelope",
          "--directory", join(root, "artifacts/phase-experiments", experiment),
          "--candidate", candidate_sha, "--candidate-tree", candidate_tree, "--trial", trial_id, "--reader-file", reader_dsn_file,
          ...(withTargets ? ["--with-review-targets"] : [])],
        { cwd: root, signal, timeout: 12_000, maxBuffer: 32_768, encoding: "utf8",
          env: { PATH: process.env.PATH, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" } });
      await unchanged();
      const envelope: unknown = JSON.parse(stdout);
      return { envelope, proof: projectR6PostReplayEvidence(envelope, attachment) };
    };
    readers.set(approval_id, { attachment,
      async read(signal) { return (await readFresh(signal, false)).proof; },
      async readWithTargets(signal) {
        const { envelope, proof } = await readFresh(signal, true);
        return { proof, targets: readTargets(envelope, attachment.evidence_sha256) };
      },
    });
  }
  return readers;
}
