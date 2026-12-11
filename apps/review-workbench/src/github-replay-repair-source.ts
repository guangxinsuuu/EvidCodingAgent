import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { parseReviewTask } from "@egap/contracts";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import { githubRepairSourcePath, type GitHubRepairBrief, type GitHubRepairSource } from "./github-repair-source.js";
import type { SaasReplayRepairBehavior } from "./repair-behavior-context.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";

export const replayRepairProtocol = "saas-post-reevaluation-replay-v1";
export type GitHubReplayRepairBrief = GitHubRepairBrief & {
  readonly github_origin: { readonly replay_review: { readonly response_sha256: string; readonly mcp_read_ref: string } };
  readonly proposed_source_paths: readonly [GitHubRepairBrief["proposed_source_paths"][0] & { readonly baseline_sha256: string }];
  readonly recheck: { readonly source_result_protocol: typeof replayRepairProtocol; readonly behavior_context: SaasReplayRepairBehavior };
};
export type GitHubReplayRepairSource = Omit<GitHubRepairSource, "readCurrent"> & { readCurrent(): Promise<GitHubReplayRepairBrief> };
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const person = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const labels = ["late_usage", "post_claim_usage"];
const fields = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const matches = (value: unknown, format: RegExp): value is string => typeof value === "string" && format.test(value);
function requireThat(ok: unknown, code = "GITHUB_REPLAY_REPAIR_SOURCE_BINDING_MISMATCH"): asserts ok {
  if (!ok) throw new Error(code);
}

function timingCases(rows: unknown) {
  if (!Array.isArray(rows) || rows.length !== labels.length) return;
  const cases = rows.map(fields);
  if (cases.every((row, index) => Object.keys(row).length === 3 && row.case === labels[index] &&
      row.before_reevaluation === true && typeof row.after_reevaluation === "boolean")) return cases;
}

/**
 * 新协议校验后置重放的原始反例、保留条款及单文件范围。旧受理解析器的程序摘要
 * 仍被既有许可引用。这个解析器单独版本化，避免在读旧凭据时使用新协议或改变原程序身份。
 */
export function parseGitHubReplayRepairBrief(input: unknown): GitHubReplayRepairBrief {
  const { brief_ref, brief_digest, ...body } = fields(input);
  const project = fields(body.project), source = fields(body.source), origin = fields(body.github_origin);
  const finding = fields(body.finding), recheck = fields(body.recheck), reply = fields(origin.replay_review);
  const context = fields(recheck.behavior_context), assertion = fields(recheck.acceptance_assertion), rule = fields(context.rule);
  const paths = Array.isArray(body.proposed_source_paths) ? body.proposed_source_paths.map(fields) : [];
  const file = paths[0], task = parseReviewTask(origin.task);
  requireThat(body.schema_version === 1 && body.kind === "PROPOSED_REPAIR_BRIEF" && body.authority === "GITHUB_SCOPED_VERIFICATION" &&
    body.authorization_status === "PENDING_REVIEW" && body.repair_authorized === false && body.release_authorized === false &&
    body.follow_up === undefined && brief_ref === `repair-brief:${brief_digest}` && digest(body) === brief_digest &&
    [brief_digest, body.review_bundle_digest, origin.snapshot_sha256, origin.native_evidence_digest, project.profile_digest,
      finding.basis_digest, reply.response_sha256, recheck.original_plan_binding_digest].every(value => matches(value, hash)) &&
    [body.review_run_id, body.original_plan_run_id, origin.permit_id].every(value => matches(value, uuid)) &&
    body.review_run_id !== body.original_plan_run_id && task.source.kind === "GITHUB_PULL_REQUEST" &&
    task.business_pack.pack_id === "saas-support" && digest(task.business_pack) === digest(project.business_pack) &&
    task.tenant_id === project.tenant_id && task.project_id === project.project_id && source.product_id === "evid-support" &&
    matches(source.repository, /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\.git$/) &&
    digest(source.baseline) === digest(task.comparison.baseline) && digest(source.candidate) === digest(task.comparison.candidate) &&
    Object.keys(reply).length === 2 && typeof reply.mcp_read_ref === "string" &&
    reply.mcp_read_ref.startsWith("read:") && uuid.test(reply.mcp_read_ref.slice(5)) &&
    finding.ref === `replay-finding:${finding.basis_digest}` && finding.basis_ref === `finding-basis:${finding.basis_digest}` &&
    finding.root_cause === "NOT_ESTABLISHED" && finding.requirement_ref === "R6" &&
    finding.obligation_ref === "R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION" &&
    digest(finding.observed) === digest({ baseline: { main: true, control: true }, candidate: { main: false, control: true } }) &&
    paths.length === 1 && file && (file.path === "src/genai_support/integrations/persistence.py" ||
      file.path === "src/genai_support/integrations/workflow.py") &&
    [file.baseline_sha256, file.candidate_sha256, file.diff_sha256].every(value => matches(value, hash)) &&
    typeof file.diff_material_ref === "string" && file.diff_material_ref.startsWith("diff:") &&
    recheck.source_result_protocol === replayRepairProtocol && recheck.observation_field === "original_job_reused" &&
    recheck.expected_value === "true" && recheck.main_case === "after_reevaluation" && recheck.control_case === "before_reevaluation" &&
    recheck.requires_new_candidate_and_independent_run === true && recheck.evidence_digest === origin.native_evidence_digest &&
    recheck.admission_witness_digest === undefined && assertion.id === finding.obligation_ref &&
    assertion.observation_field === recheck.observation_field && assertion.operator === "EQUALS" && assertion.expected_value === "true" &&
    assertion.authority_scope === "LOCAL_CALIBRATION" && assertion.policy_ref === "saas-post-reevaluation-replay.v1" &&
    matches(assertion.policy_digest, hash) && context.kind === "READ_ONLY_SCOPED_R6_REPLAY_BEHAVIOR" &&
    rule.material_ref === "rule:R6" && rule.material_ref === assertion.source_material_ref && rule.sha256 === assertion.source_fragment_sha256 &&
    typeof rule.excerpt === "string" && Buffer.byteLength(rule.excerpt) <= 4000 &&
    createHash("sha256").update(rule.excerpt).digest("hex") === rule.sha256 &&
    digest(recheck.materials) === digest([{ material_ref: rule.material_ref, sha256: rule.sha256 },
      { material_ref: file.diff_material_ref, sha256: file.diff_sha256 }]));
  requireThat(timingCases(context.baseline)?.every(row => row.after_reevaluation === true) &&
    timingCases(context.candidate)?.some(row => row.after_reevaluation === false));
  return structuredClone(input) as GitHubReplayRepairBrief;
}

/** 私有安装只接受 App 回环的修复读口。读取前后校验安装字节，重启也以原待审摘要为准。 */
export async function loadGitHubReplayRepairSource(filename: string): Promise<GitHubReplayRepairSource> {
  const path = resolve(filename), original = await readPhasePrivateFile(path, 16_384);
  const config = fields(JSON.parse(original.toString("utf8")));
  const { endpoint: address, token_file: tokenName, tenant_id: tenant, project_id: project, expected_brief_digest: expected } = config;
  requireThat(config.schema_version === 2 && Object.keys(config).length === 6 && typeof address === "string" &&
    typeof tokenName === "string" && tokenName.trim() && matches(tenant, person) && matches(project, person) && matches(expected, hash),
  "GITHUB_REPLAY_REPAIR_SOURCE_CONFIG_INVALID");
  const endpoint = new URL(address);
  requireThat(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && endpoint.port &&
    !endpoint.username && !endpoint.password && endpoint.pathname === githubRepairSourcePath && !endpoint.search && !endpoint.hash,
  "GITHUB_REPLAY_REPAIR_SOURCE_ENDPOINT_INVALID");
  const tokenFile = resolve(dirname(path), tokenName), tokenBytes = await readPhasePrivateFile(tokenFile, 256);
  const token = tokenBytes.toString("utf8").trim();
  requireThat(hash.test(token), "GITHUB_REPLAY_REPAIR_SOURCE_TOKEN_INVALID");
  const assertInstalled = async () => {
    const [file, key] = await Promise.all([readPhasePrivateFile(path, 16_384), readPhasePrivateFile(tokenFile, 256)]);
    requireThat(file.equals(original) && key.equals(tokenBytes), "GITHUB_REPLAY_REPAIR_SOURCE_INSTALLATION_CHANGED");
  };
  return { tenant_id: tenant, project_id: project, expected_brief_digest: expected,
    async readCurrent() {
      await assertInstalled();
      const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(60_000) });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("GITHUB_REPLAY_REPAIR_SOURCE_UNAVAILABLE");
      }
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (let item = await reader.read(); !item.done; item = await reader.read()) {
          size += item.value.byteLength;
          requireThat(size <= 64 * 1024, "GITHUB_REPLAY_REPAIR_SOURCE_RESPONSE_LIMIT");
          chunks.push(item.value);
        }
        const brief = parseGitHubReplayRepairBrief(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
        requireThat(brief.project.tenant_id === tenant && brief.project.project_id === project && brief.brief_digest === expected);
        await assertInstalled();
        return brief;
      } finally { await reader.cancel().catch(() => {}); }
    } };
}
