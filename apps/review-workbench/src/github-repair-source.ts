import { dirname, resolve } from "node:path";
import { parseReviewTask, type ReviewTask } from "@egap/contracts";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import type { PhaseRepairBrief } from "./repair-brief.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";

export type GitHubRepairBrief = Omit<PhaseRepairBrief, "authority"> & {
  readonly authority: "GITHUB_SCOPED_VERIFICATION";
  readonly github_origin: {
    readonly task: ReviewTask;
    readonly permit_id: string;
    readonly snapshot_sha256: string;
    readonly native_evidence_digest: string;
  };
  readonly follow_up?: never;
};

export const githubRepairSourcePath = "/v1/scoped-phase-plan/repair";
export interface GitHubRepairSource {
  readonly tenant_id: string;
  readonly project_id: string;
  readonly expected_brief_digest: string;
  readCurrent(): Promise<GitHubRepairBrief>;
}
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const person = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const maxResponseBytes = 64 * 1024;
const fields = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);

/** App 的冻结修复对象 → Workbench 审查与执行。原 PR、已关闭的许可和两侧 Git 树共用一个摘要。 */
export function parseGitHubRepairBrief(input: unknown): GitHubRepairBrief {
  const { brief_ref, brief_digest, ...body } = fields(input);
  const project = fields(body.project), source = fields(body.source), origin = fields(body.github_origin);
  const finding = fields(body.finding), obligation = fields(body.recheck);
  const task = parseReviewTask(origin.task);
  const paths = Array.isArray(body.proposed_source_paths) ? body.proposed_source_paths.map(fields) : [];
  const context = fields(obligation.behavior_context);
  if (body.schema_version !== 1 || body.kind !== "PROPOSED_REPAIR_BRIEF" || body.authority !== "GITHUB_SCOPED_VERIFICATION" ||
      body.authorization_status !== "PENDING_REVIEW" || body.repair_authorized !== false || body.release_authorized !== false ||
      body.follow_up !== undefined || !matches(brief_digest, sha256) || brief_ref !== `repair-brief:${brief_digest}` ||
      digest(body) !== brief_digest || ![body.review_run_id, body.original_plan_run_id, origin.permit_id].every(id => matches(id, uuid)) ||
      body.review_run_id === body.original_plan_run_id || task.source.kind !== "GITHUB_PULL_REQUEST" ||
      task.tenant_id !== project.tenant_id || task.project_id !== project.project_id || task.bundle_sha256 !== body.review_bundle_digest ||
      ![origin.snapshot_sha256, origin.native_evidence_digest, project.profile_digest, finding.basis_digest,
        obligation.evidence_digest, obligation.original_plan_binding_digest, obligation.admission_witness_digest].every(value => matches(value, sha256)) ||
      task.business_pack.pack_id !== "saas-support" || digest(task.business_pack) !== digest(project.business_pack) ||
      source.product_id !== "evid-support" || !matches(source.repository, /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\.git$/) ||
      digest(source.baseline) !== digest(task.comparison.baseline) || digest(source.candidate) !== digest(task.comparison.candidate) ||
      typeof finding.ref !== "string" || !finding.ref.startsWith("finding:") || !uuid.test(finding.ref.slice(8)) ||
      finding.basis_ref !== `finding-basis:${finding.basis_digest}` || finding.root_cause !== "NOT_ESTABLISHED" ||
      finding.requirement_ref !== "R6" || finding.obligation_ref !== "R6:NEW_FACTS_NEW_ASSESSMENT" ||
      digest(finding.observed) !== digest({baseline:{main:true,control:true},candidate:{main:false,control:true}}) ||
      paths.length !== 1 || paths[0]?.path !== "src/genai_support/integrations/persistence.py" ||
      ![paths[0].candidate_sha256, paths[0].diff_sha256].every(value => matches(value, sha256)) ||
      obligation.source_result_protocol !== "saas-reevaluation-admission-v1" || obligation.observation_field !== "new_job_created" ||
      obligation.expected_value !== "true" || obligation.requires_new_candidate_and_independent_run !== true ||
      context.kind !== "READ_ONLY_SCOPED_REEVALUATION_BEHAVIOR")
    throw new Error("GITHUB_REPAIR_SOURCE_BINDING_MISMATCH");
  return structuredClone(input) as GitHubRepairBrief;
}

/** 私有安装固定 App 回环口和待审对象。每次批准、占用或派发都重验配置、读凭据及当前 PR。 */
export async function loadGitHubRepairSource(filename: string): Promise<GitHubRepairSource> {
  const path = resolve(filename), original = await readPhasePrivateFile(path, 16_384);
  const config = fields(JSON.parse(original.toString("utf8")));
  const { endpoint: address, token_file: tokenName, tenant_id: tenant, project_id: project, expected_brief_digest: expected } = config;
  if (config.schema_version !== 1 || Object.keys(config).length !== 6 || typeof address !== "string" ||
      typeof tokenName !== "string" || !tokenName.trim() || typeof tenant !== "string" || !person.test(tenant) ||
      typeof project !== "string" || !person.test(project) || typeof expected !== "string" || !sha256.test(expected))
    throw new Error("GITHUB_REPAIR_SOURCE_CONFIG_INVALID");
  const endpoint = new URL(address);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port || endpoint.username || endpoint.password ||
      endpoint.pathname !== githubRepairSourcePath || endpoint.search || endpoint.hash) throw new Error("GITHUB_REPAIR_SOURCE_ENDPOINT_INVALID");
  const tokenFile = resolve(dirname(path), tokenName), tokenBytes = await readPhasePrivateFile(tokenFile, 256);
  const token = tokenBytes.toString("utf8").trim();
  if (!sha256.test(token)) throw new Error("GITHUB_REPAIR_SOURCE_TOKEN_INVALID");
  const installed = async () => {
    const [file, current] = await Promise.all([readPhasePrivateFile(path, 16_384), readPhasePrivateFile(tokenFile, 256)]);
    if (!file.equals(original) || !current.equals(tokenBytes)) throw new Error("GITHUB_REPAIR_SOURCE_INSTALLATION_CHANGED");
  };
  const readCurrent = async (): Promise<GitHubRepairBrief> => {
    await installed();
    const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("GITHUB_REPAIR_SOURCE_UNAVAILABLE");
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (let item = await reader.read(); !item.done; item = await reader.read()) {
        size += item.value.byteLength;
        if (size > maxResponseBytes) throw new Error("GITHUB_REPAIR_SOURCE_RESPONSE_LIMIT");
        chunks.push(item.value);
      }
      const brief = parseGitHubRepairBrief(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
      if (brief.project.tenant_id !== tenant || brief.project.project_id !== project || brief.brief_digest !== expected)
        throw new Error("GITHUB_REPAIR_SOURCE_BINDING_MISMATCH");
      await installed();
      return brief;
    } finally { await reader.cancel().catch(() => {}); }
  };
  return { tenant_id: tenant, project_id: project, expected_brief_digest: expected, readCurrent };
}
