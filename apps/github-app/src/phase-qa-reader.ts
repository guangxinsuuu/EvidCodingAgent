import { createHash } from "node:crypto";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { GitHubAppError } from "./errors.js";
import type { previewGitHubNativePhaseResult } from "./native-phase-result.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";

type Draft = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>["draft"];
type SourceAccess = { installation_id: string; repository_id: string; pull_request: number };
interface PhaseQAGrant {
  token: string;
  readDraft(): Promise<Draft>;
  readAccess(): Promise<SourceAccess>;
  readResult?(): ReturnType<typeof previewGitHubNativePhaseResult>;
}
const tokenPattern = /^[0-9a-f]{64}$/;
const tokenDigest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Workbench 的单 PR 凭据 → App 复核最新版本/规则/计划。凭据不接受仓库或 PR 参数。 */
export function createPhaseQAReader(grants: readonly PhaseQAGrant[]) {
  const allowed = new Map<string, Omit<PhaseQAGrant, "token">>();
  for (const grant of grants) {
    const key = tokenDigest(grant.token);
    if (!tokenPattern.test(grant.token) || allowed.has(key)) throw new GitHubAppError("GITHUB_QA_READER_TOKEN_INVALID");
    const { token: _token, ...scope } = grant;
    allowed.set(key, scope);
  }
  const api = Fastify({ logger: false, trustProxy: false, exposeHeadRoutes: false, connectionTimeout: 32_000 });
  async function read(request: FastifyRequest, reply: FastifyReply) {
    reply.header("cache-control", "no-store");
    const match = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? "");
    const grant = match && allowed.get(tokenDigest(match[1]!));
    if (!grant) throw new GitHubAppError("GITHUB_QA_READER_ACCESS_DENIED", 403);
    if (request.url === "/v1/scoped-phase-plan") return grant.readDraft();
    // 历史证据需要当前仓库读取权。这里只给出授权范围，旧计划不能经此口取得执行资格。
    if (request.url === "/v1/scoped-phase-plan/access") return grant.readAccess();
    if (request.url === "/v1/scoped-phase-plan/result") {
      if (!grant.readResult) throw new GitHubAppError("GITHUB_QA_READER_RESULT_NOT_REGISTERED", 404);
      return grant.readResult();
    }
    throw new GitHubAppError("GITHUB_QA_READER_ARGUMENTS_DENIED", 400);
  }
  api.get("/v1/scoped-phase-plan", read);
  api.get("/v1/scoped-phase-plan/access", read);
  api.get("/v1/scoped-phase-plan/result", read);
  api.setErrorHandler((error, _request, reply) => {
    if (error instanceof GitHubAppError) return reply.code(error.statusCode).send({ error_code: error.code });
    return reply.code(503).send({ error_code: "GITHUB_QA_READER_UNAVAILABLE" });
  });
  return api;
}
