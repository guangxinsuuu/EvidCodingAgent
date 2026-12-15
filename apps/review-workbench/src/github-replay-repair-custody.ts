import { createHash } from "node:crypto";
import { isAbsolute, dirname, basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { parseGitHubReplayRepairBrief, replayRepairProtocol } from "./github-replay-repair-source.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { assertRepairProvider, localRepairReservation, validateRepairDispatchReceipt, type RepairReviewObject } from "./repair-approvals.js";
import { importScopedRepairBundle, readSealedRepairCandidate, reuseFrozenRepairRepository, type RepairGitIdentity } from "./repair-candidate.js";
import { retainedRepairObligation } from "./repair-recheck.js";

const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function requireThat(value: unknown, code = "REPAIR_REPLAY_CUSTODY_MISMATCH"): asserts value {
  if (!value) throw new Error(code);
}

interface ReplayRepairTicket {
  classification: string;
  subject_digest: string;
  workbench_dsn_file: string;
  original_comparison_config_file: string;
  original_permit_id: string;
  verified_git_repository: string;
  subject: {
    schema_version: number; kind: string; provider_mode: string;
    attempt_id: string; dispatch_id: string; reviewed_object_digest: string;
    original_review_run_id: string; original_plan_run_id: string;
    execution_authorized: boolean; final_eligible: boolean; release_authorized: boolean; current_candidate_coverage: unknown;
    github_origin: unknown; project: unknown; retained_obligation: unknown;
    source: {
      comparison_baseline: RepairGitIdentity; repair_input: RepairGitIdentity; candidate: RepairGitIdentity;
      candidate_digest: string; changed_paths: string[];
    };
  };
}

/**
 * 复验安装 → 专用只读审批连接 → 原批准、一次派发及封存 Git Bundle。
 * 票据摘要用来查找原账本，候选身份、人员决定和原文件范围由账本重建。
 */
async function readSealedReplayRepair(ticketFile: string, readerFile: string) {
  const bytes = await readPhasePrivateFile(ticketFile, 65536);
  const ticket = JSON.parse(bytes.toString("utf8")) as ReplayRepairTicket;
  const subject = ticket?.subject;
  requireThat(ticket?.classification === "LOCAL_LIVE_CODEX_SAAS_R6_REPLAY_RECHECK" && Object.keys(ticket).length === 7 &&
    [ticket.workbench_dsn_file, ticket.verified_git_repository, ticket.original_comparison_config_file, readerFile]
      .every(file => typeof file === "string" && isAbsolute(file)) && readerFile !== ticket.workbench_dsn_file &&
    subject?.schema_version === 1 && subject.kind === "LOCAL_REPAIR_RECHECK_SOURCE" && subject.provider_mode === "live" &&
    subject.execution_authorized === false && subject.final_eligible === false && subject.release_authorized === false &&
    Array.isArray(subject.current_candidate_coverage) && subject.current_candidate_coverage.length === 0 &&
    [subject.attempt_id, subject.dispatch_id, subject.original_plan_run_id, subject.original_review_run_id, ticket.original_permit_id]
      .every(value => uuid.test(value)) && hash.test(subject.reviewed_object_digest) &&
    digest(subject) === ticket.subject_digest && basename(dirname(ticketFile)) === subject.attempt_id,
  "REPAIR_REPLAY_TICKET_INVALID");
  const readerBytes = await readPhasePrivateFile(readerFile, 16384), databaseUrl = readerBytes.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2500, statement_timeout: 3500,
    query_timeout: 4500, application_name: "egap_github_replay_repair_custody" });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: [rights] } = await client.query<{ readonly: boolean }>(`
      SELECT NOT (has_schema_privilege('egap_repair_reviews','CREATE') OR EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='egap_repair_reviews' AND c.relkind IN ('r','p','f') AND
          (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_any_column_privilege(c.oid,'INSERT,UPDATE'))
      )) AS readonly`);
    requireThat(rights?.readonly, "REPAIR_REPLAY_READER_WRITE_PRIVILEGE");
    const { rows: [row] } = await client.query<{ reviewed_object: RepairReviewObject; decision: Json; revocation: Json | null;
      input_digest: string; dispatch_at: Date; receipt: unknown; receipt_digest: string }>(`
      SELECT a.reviewed_object,a.decision,a.revocation,t.input_digest,t.dispatch_at,o.receipt,o.receipt_digest
      FROM egap_repair_reviews.approvals a JOIN egap_repair_reviews.attempts t ON t.approval_id=a.id
      JOIN egap_repair_reviews.outcomes o ON o.attempt_id=t.id AND o.dispatch_id=t.dispatch_id
      WHERE a.id=$1 AND a.review_run_id=$2 AND t.id=$3 AND t.dispatch_id=$4 AND t.state='DISPATCH_ADMITTED'`,
    [subject.reviewed_object_digest, subject.original_review_run_id, subject.attempt_id, subject.dispatch_id]);
    requireThat(row && digest(row.reviewed_object) === subject.reviewed_object_digest && digest(row.receipt) === row.receipt_digest);
    const review = row.reviewed_object, brief = parseGitHubReplayRepairBrief(review.brief);
    const reservation = localRepairReservation(review), sent = row.dispatch_at.getTime();
    requireThat(reservation.attempt_id === subject.attempt_id && reservation.payload_digest === row.input_digest &&
      row.decision?.decision === "APPROVED" && row.decision.actor_ref === review.approver_actor_id &&
      Date.parse(String(row.decision.recorded_at)) <= sent && sent < Date.parse(String(row.decision.expires_at)) &&
      (!row.revocation || Date.parse(String(row.revocation.recorded_at)) >= sent), "REPAIR_REPLAY_APPROVAL_INVALID");
    const { receipt } = row, source = subject.source;
    validateRepairDispatchReceipt(receipt);
    assertRepairProvider(review, receipt.provider);
    const proposal = receipt.result, file = brief.proposed_source_paths[0];
    requireThat(brief.recheck.source_result_protocol === replayRepairProtocol &&
      brief.review_run_id === subject.original_review_run_id && brief.github_origin.permit_id === ticket.original_permit_id &&
      review.allowed_paths.includes(file.path) && receipt.provider.execution_mode === "live" &&
      proposal.status === "CANDIDATE_PROPOSED");
    const binding = { attempt_id: subject.attempt_id, dispatch_id: subject.dispatch_id, reviewed_object_digest: subject.reviewed_object_digest };
    const { manifest } = await readSealedRepairCandidate(dirname(ticketFile), proposal, binding);
    requireThat(Array.isArray(manifest.changed) && manifest.changed.length === 1 && manifest.changed[0]?.path === file.path);
    // 主体摘要决定复验 Run 和预算。按原批准与回执重建整个主体，连额外字段和派生布尔值也参与比较；
    // 否则改动一个不影响 Git 的字段就可能把同一份修复申请登记成第二个 Run。
    const expectedSource = { comparison_baseline: brief.source.baseline, repair_input: brief.source.candidate,
      candidate: { commit: proposal.candidate_commit, tree: proposal.candidate_tree }, candidate_digest: proposal.candidate_digest,
      changed_paths: [file.path], source_tree_matches_baseline: proposal.candidate_tree === brief.source.baseline.tree };
    const expectedSubject = { schema_version: 1, kind: "LOCAL_REPAIR_RECHECK_SOURCE", ...binding,
      project: brief.project, source: expectedSource, provider_mode: receipt.provider.execution_mode,
      original_review_run_id: brief.review_run_id, original_plan_run_id: brief.original_plan_run_id,
      github_origin: brief.github_origin, retained_obligation: retainedRepairObligation(brief),
      current_candidate_coverage: [], execution_authorized: false, final_eligible: false, release_authorized: false };
    requireThat(digest(expectedSubject) === ticket.subject_digest && manifest.comparison_baseline === source.comparison_baseline.commit &&
      manifest.repair_input === source.repair_input.commit && manifest.repair_input_tree === source.repair_input.tree,
      "REPAIR_REPLAY_SUBJECT_CHANGED");
    requireThat(bytes.equals(await readPhasePrivateFile(ticketFile, 65536)) &&
      readerBytes.equals(await readPhasePrivateFile(readerFile, 16384)), "REPAIR_REPLAY_INSTALLATION_CHANGED");
    return { ticket, ticketBytes: bytes, binding, brief, proposal };
  } finally { await client.end(); }
}

/** 构建域从封存 Git 重建自身对象库，不使用 Codex 的工作树、运行时或模型凭据。 */
export async function prepareReplayRepairProductSource(ticketFile: string, readerFile: string) {
  const { ticket, ticketBytes, binding, brief, proposal } = await readSealedReplayRepair(ticketFile, readerFile);
  const source = ticket.subject.source, root = join(dirname(ticketFile), "independent-build-source");
  const productOrigin = brief.source.repository;
  const repository = join(root, ".recheck-candidate-" + ticket.subject_digest, "objects");
  const fresh = await importScopedRepairBundle(root, dirname(ticketFile), proposal, binding, {
    baseline: source.comparison_baseline, parent: source.repair_input, allowedPaths: source.changed_paths,
    proposedFiles: brief.proposed_source_paths, productOrigin,
  });
  await reuseFrozenRepairRepository(repository, fresh, productOrigin);
  requireThat(ticketBytes.equals(await readPhasePrivateFile(ticketFile, 65536)), "REPAIR_REPLAY_INSTALLATION_CHANGED");
  return { status: "REPAIR_REPLAY_PRODUCT_SOURCE_READY", repository, product_origin: productOrigin,
    ...custodyView(ticket, ticketBytes), execution_authorized: false };
}

function custodyView(ticket: ReplayRepairTicket, bytes: Buffer) {
  return { subject_digest: ticket.subject_digest, source_ticket_sha256: createHash("sha256").update(bytes).digest("hex"),
    baseline: ticket.subject.source.comparison_baseline, repair_input: ticket.subject.source.repair_input,
    candidate: ticket.subject.source.candidate, release_authorized: false } as const;
}

/** 业务准入只核对，不再次建立 Git 目录或修改原审批。 */
export async function verifyReplayRepairCustody(ticketFile: string, readerFile: string) {
  const { ticket, ticketBytes, brief } = await readSealedReplayRepair(ticketFile, readerFile);
  return { status: "REPAIR_REPLAY_CUSTODY_VERIFIED", product_origin: brief.source.repository, ...custodyView(ticket, ticketBytes) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void (async () => {
    const [mode, ticket, reader, extra] = process.argv.slice(2);
    requireThat((mode === "verify" || mode === "build-source") && ticket && reader && extra === undefined, "REPAIR_REPLAY_CUSTODY_USAGE");
    const output = await (mode === "verify" ? verifyReplayRepairCustody(ticket, reader) : prepareReplayRepairProductSource(ticket, reader));
    process.stdout.write(JSON.stringify(output) + "\n");
  })().catch(error => {
    const code = typeof error?.message === "string" && /^REPAIR_[A-Z0-9_]+$/.test(error.message) ?
      error.message : "REPAIR_REPLAY_CUSTODY_UNAVAILABLE";
    process.stderr.write(JSON.stringify({ status: "REPAIR_REPLAY_CUSTODY_NOT_VERIFIED", code }) + "\n");
    process.exitCode = 1;
  });
}
