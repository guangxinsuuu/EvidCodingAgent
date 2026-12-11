import { dirname, resolve } from "node:path";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import type { LocalPhasePlanReviewSource } from "./phase-plan-source.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";

const person = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const maxDraftBytes = 256 * 1024;
const keys = ["schema_version", "endpoint", "token_file", "tenant_id", "project_id", "reviewer_actor_id", "run_id", "plan_binding_sha256"];

function object(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readPhaseResponse(endpoint: URL, token: string): Promise<unknown> {
  const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("GITHUB_PHASE_PLAN_SOURCE_UNAVAILABLE");
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (let item = await reader.read(); !item.done; item = await reader.read()) {
      bytes += item.value.byteLength;
      if (bytes > maxDraftBytes) throw new Error("GITHUB_PHASE_PLAN_DRAFT_TOO_LARGE");
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); }
}

/**
 * 安装文件固定 QA、计划和 App 的本机只读口。浏览器只传审查 ID。
 * Workbench 使用 PhasePlanReviewStore 的既有决定和撤回协议，每次审阅或同意时重新请 App 核对 PR。
 */
export async function loadGitHubPhasePlanReviewSource(filename: string): Promise<LocalPhasePlanReviewSource & {
  assertAccess(source: unknown): Promise<void>;
}> {
  const path = resolve(filename), original = await readPhasePrivateFile(path, 16_384);
  const value: unknown = JSON.parse(original.toString("utf8"));
  if (!object(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)) ||
      value.schema_version !== 1 || typeof value.endpoint !== "string" || typeof value.token_file !== "string" || !value.token_file.trim() ||
      typeof value.tenant_id !== "string" || !person.test(value.tenant_id) || typeof value.project_id !== "string" || !person.test(value.project_id) ||
      typeof value.reviewer_actor_id !== "string" || !person.test(value.reviewer_actor_id) ||
      typeof value.run_id !== "string" || !uuid.test(value.run_id) || typeof value.plan_binding_sha256 !== "string" || !sha256.test(value.plan_binding_sha256))
    throw new Error("GITHUB_PHASE_PLAN_SOURCE_CONFIG_INVALID");
  const endpoint = new URL(value.endpoint);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== "/v1/scoped-phase-plan") throw new Error("GITHUB_PHASE_PLAN_SOURCE_ENDPOINT_INVALID");
  const tokenFile = resolve(dirname(path), value.token_file), tokenBytes = await readPhasePrivateFile(tokenFile, 256);
  const token = tokenBytes.toString("utf8").trim();
  if (!sha256.test(token)) throw new Error("GITHUB_PHASE_PLAN_SOURCE_TOKEN_INVALID");
  const expected = { tenant_id: value.tenant_id, project_id: value.project_id, run_id: value.run_id,
    plan_binding_sha256: value.plan_binding_sha256 };
  const verifyInstallation = async () => {
    const [current, currentToken] = await Promise.all([readPhasePrivateFile(path, 16_384), readPhasePrivateFile(tokenFile, 256)]);
    if (!current.equals(original) || !currentToken.equals(tokenBytes)) throw new Error("GITHUB_PHASE_PLAN_SOURCE_INSTALLATION_CHANGED");
  };
  return { tenant_id: value.tenant_id, reviewer_actor_id: value.reviewer_actor_id,
    installation_digest: digest({ kind: "GITHUB_PHASE_QA_SOURCE_V1", path, config: value, token_sha256: digest(token) }),
    async assertAccess(source) {
      await verifyInstallation();
      const access = await readPhaseResponse(new URL("/v1/scoped-phase-plan/access", endpoint), token);
      if (!object(source) || source.kind !== "GITHUB_PULL_REQUEST" || !object(access) ||
          access.installation_id !== source.installation_id || access.repository_id !== source.repository_id ||
          access.pull_request !== source.pull_request) throw new Error("GITHUB_PHASE_PLAN_SOURCE_ACCESS_MISMATCH");
      await verifyInstallation();
    },
    async readCurrent() {
      await verifyInstallation();
      const draft = await readPhaseResponse(endpoint, token);
      const binding = object(draft) ? draft.binding : undefined;
      if (!object(draft) || !object(binding) || binding.authority !== "GITHUB_APP_PHASE_PLAN_QA_REVIEW" ||
          Object.entries(expected).some(([key, expectedValue]) => binding[key] !== expectedValue) || draft.binding_digest !== digest(binding))
        throw new Error("GITHUB_PHASE_PLAN_SOURCE_BINDING_MISMATCH");
      await verifyInstallation();
      return draft;
    } };
}
