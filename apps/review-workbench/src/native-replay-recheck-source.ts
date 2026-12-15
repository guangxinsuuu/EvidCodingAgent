import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { digest, nativeReplayTransitionChecks as checks, replayCaseScope, type Json } from "@egap/verify-runtime/review-inputs";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";

const execute = promisify(execFile);
const hash = /^[a-f0-9]{64}$/;
const git = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const cases = ["late_usage", "post_claim_usage"] as const;
const reader = join(root, "tools/platform-boundary/github_r6_replay_recheck.py");
const caseReader = join(root, "tools/platform-boundary/github_r6_replay_case_readback.py");
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
function requireThat(value: unknown, code: string): asserts value { if (!value) throw new Error(code); }

/**
 * 原生独立读者 → 校验整份审计及其内层对照 → Agent 的证据原件。
 * 原 PR 的 QA 决定只作溯源。新候选的来源是封存修复票，本轮事实来自新许可。
 * 两侧时点不完整时没有可提交给这一项二值判定的材料。
 */
export function projectReplayRepairAudit(audit: unknown, expected: { audit: string; permit: string; subject: string }): Json {
  requireThat(record(audit), "REPLAY_REPAIR_AUDIT_INVALID");
  const { audit_sha256, ...body } = audit;
  requireThat(body.status === "GITHUB_R6_REPLAY_RECHECK_AUDITED" && body.schema_version === 1 &&
    hash.test(expected.audit) && audit_sha256 === expected.audit && digest(body) === audit_sha256 &&
    hash.test(expected.subject) && body.repair_subject_sha256 === expected.subject &&
    uuid.test(expected.permit) && body.execution_permit_id === expected.permit && body.execution_permission_now === "REVOKED" &&
    body.final_eligible === false && body.release_authorized === false &&
    Array.isArray(body.current_candidate_coverage) && body.current_candidate_coverage.length === 0,
    "REPLAY_REPAIR_AUDIT_BINDING_CHANGED");
  requireThat(record(body.readback) && record(body.post_replay_originals) &&
    ["SCOPED_R6_REPLAY_PRESERVED", "SCOPED_R6_REPLAY_RECHECK_REQUIRES_REVIEW"].includes(String(body.business_verdict)),
    "REPLAY_REPAIR_AUDIT_INCONCLUSIVE");
  const { readback_sha256, ...comparison } = body.readback;
  const { github_approval, ...pair } = comparison;
  requireThat(digest(comparison) === readback_sha256 && record(github_approval) && hash.test(String(github_approval.approval_binding_sha256)) &&
    record(pair.sides) && record(body.baseline) && record(body.candidate) && record(body.repair_input) &&
    git.test(String(body.repair_input.tree)) && git.test(String(body.repair_input.commit)) &&
    new Set([body.baseline.commit, body.repair_input.commit, body.candidate.commit]).size === 3 &&
    pair.scope === "GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN" && pair.executed_by_this_plan === true &&
    pair.execution_permit_id === expected.permit && pair.execution_permit_binding_sha256 === body.execution_permit_binding_sha256 &&
    uuid.test(String(body.run_id)) && pair.run_id === body.run_id && pair.baseline_sha === body.baseline.commit &&
    pair.candidate_sha === body.candidate.commit && pair.before_reevaluation_control_preserved === true,
    "REPLAY_REPAIR_COMPARISON_CHANGED");
  const violations: { case: string; checks: string[] }[] = [];
  for (const side of ["baseline", "candidate"] as const) {
    const version = body[side] as Json, trial = pair.sides[side], original = body.post_replay_originals[side];
    requireThat(record(trial) && record(original) && trial.commit === version.commit && trial.tree === version.tree &&
      original.candidate_sha === version.commit && original.trial_id === trial.trial_id && digest(original) === trial.originals_sha256 &&
      Array.isArray(original.cases) && original.cases.length === cases.length && Array.isArray(trial.observations) &&
      trial.observations.length === cases.length, "REPLAY_REPAIR_SIDE_ORIGINAL_CHANGED");
    for (const [index, name] of cases.entries()) {
      const row: unknown = original.cases[index], timing: unknown = trial.observations[index];
      requireThat(record(row) && record(row.checks) && record(timing) && row.case === name && timing.case === name &&
        Object.keys(row.checks).length === checks.length && typeof row.no_new_jobs_deliveries_or_model_calls === "boolean" &&
        timing.before_reevaluation === true && timing.after_reevaluation === row.checks.ordinary_retries_reuse_original_job,
        "REPLAY_REPAIR_CASE_ORIGINAL_CHANGED");
      const observed = row.checks;
      requireThat(checks.every(key => typeof observed[key] === "boolean"), "REPLAY_REPAIR_CASE_ORIGINAL_CHANGED");
      const failed: string[] = checks.filter(key => observed[key] === false);
      if (!row.no_new_jobs_deliveries_or_model_calls) failed.push("no_new_jobs_deliveries_or_model_calls");
      requireThat(row.status === (failed.length ? "SCOPED_COUNTEREXAMPLE" : "SCOPED_PRESERVED") &&
        (side === "candidate" || !failed.length), "REPLAY_REPAIR_CASE_ORIGINAL_CHANGED");
      if (side === "candidate" && failed.length) violations.push({ case: name, checks: failed });
    }
    requireThat(original.result === (side === "candidate" && violations.length ? "SCOPED_COUNTEREXAMPLE" : "SCOPED_PRESERVED"),
      "REPLAY_REPAIR_SIDE_ORIGINAL_CHANGED");
  }
  requireThat(body.business_verdict === (violations.length ? "SCOPED_R6_REPLAY_RECHECK_REQUIRES_REVIEW" : "SCOPED_R6_REPLAY_PRESERVED"),
    "REPLAY_REPAIR_VERDICT_CHANGED");
  const provenance = { subject_sha256: expected.subject, audit_sha256, repair_input: body.repair_input,
    source_finding: body.source_finding, source_approval_sha256: body.source_repair_approval_sha256,
    original_comparison_sha256: body.original_comparison_sha256, prior_qa_approval_sha256: github_approval.approval_binding_sha256,
    business_verdict: body.business_verdict, candidate_violations: violations };
  requireThat(typeof provenance.source_finding === "string" && /^replay-finding:[a-f0-9]{64}$/.test(provenance.source_finding) &&
    [provenance.source_approval_sha256, provenance.original_comparison_sha256].every(value => hash.test(String(value))),
    "REPLAY_REPAIR_LINEAGE_INVALID");
  const projected = { ...pair, scope: "GUARDED_NATIVE_REPAIR_RECHECK", repair_recheck: provenance };
  return { ...projected, readback_sha256: digest(projected) };
}

/** 只接受操作员安装的固定文件与只读角色；每次 MCP READ 再次从已关闭的许可重建审计。 */
export async function loadReplayRepairComparison(filename: string, bytes: Buffer, settings: Json) {
  const { recheck_config_file: installed, permit_reader_dsn_file: observer, permit_id: permit,
    audit_sha256: audit, repair_subject_sha256: subject } = settings;
  const casewise = settings.schema_version === 3;
  requireThat((casewise || settings.schema_version === 2) && Object.keys(settings).length === (casewise ? 5 : 6) &&
    typeof installed === "string" && isAbsolute(installed) && typeof observer === "string" && isAbsolute(observer) &&
    (casewise || typeof audit === "string" && hash.test(audit)) && typeof permit === "string" && uuid.test(permit) &&
    typeof subject === "string" && hash.test(subject), "REPLAY_REPAIR_SOURCE_CONFIG_INVALID");
  const assertInstalled = async () => {
    requireThat(bytes.equals(await readPhasePrivateFile(filename, 16_384)), "REPLAY_REPAIR_SOURCE_CHANGED");
  };
  return { settings, plan: { bundle_digest: subject } as Json, github: false, recheck: true,
    dependencies: casewise ? [reader,caseReader,...["github_r6_replay_observation_settlement.py","github_r6_replay_recovery.py",
      "github_r6_replay_runner.py"].map(name=>join(root,"tools/platform-boundary",name))] : [reader],
    timeoutMs: 45_000, assertInstalled, async read(signal?: AbortSignal) {
      await assertInstalled();
      const { stdout } = await execute(join(root, "tools/product-boundary/.venv/bin/python"), [...(casewise ? [caseReader] : [reader,"results"]),
        "--config", installed, "--permit-id", permit, "--permit-reader-dsn-file", observer], { cwd: root, encoding: "utf8",
        timeout: 45_000, maxBuffer: 196_608, ...(signal ? { signal } : {}), env: { PATH: process.env.PATH, LANG: "en_US.UTF-8" } });
      await assertInstalled();
      const result: unknown = JSON.parse(stdout);
      if (!casewise) return projectReplayRepairAudit(result, { audit: String(audit), permit, subject });
      // 局部对照的摘要固定整个原件，原生缺项和已确认反例共用一个不可替换的父身份。
      requireThat(record(result), "REPLAY_REPAIR_CASE_INVALID");
      const {readback_sha256, ...body} = result;
      requireThat(body.scope === replayCaseScope && body.status === "SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS" &&
        body.repair_subject_sha256 === subject && body.execution_permit_id === permit && body.execution_permission_now === "REVOKED" &&
        readback_sha256 === digest(body), "REPLAY_REPAIR_CASE_BINDING_CHANGED");
      return result;
    } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void (async () => {
    const [flag, filename, extra] = process.argv.slice(2);
    requireThat(flag === "--config" && filename && isAbsolute(filename) && extra === undefined, "REPLAY_REPAIR_SOURCE_USAGE");
    const bytes = await readPhasePrivateFile(filename, 16_384);
    const source = await loadReplayRepairComparison(filename, bytes, JSON.parse(bytes.toString("utf8")));
    const projected = await source.read();
    process.stdout.write(JSON.stringify({ status: "REPLAY_REPAIR_GRAPH_INPUT_READY", candidate_sha: projected.candidate_sha,
      run_id: projected.run_id, readback_sha256: projected.readback_sha256, release_authorized: false }) + "\n");
  })().catch(error => {
    process.stderr.write(JSON.stringify({ status: "REPLAY_REPAIR_GRAPH_INPUT_UNAVAILABLE",
      code: /^REPLAY_REPAIR_[A-Z_]+$/.test(error?.message) ? error.message : "REPLAY_REPAIR_READ_FAILED" }) + "\n");
    process.exitCode = 2;
  });
}
