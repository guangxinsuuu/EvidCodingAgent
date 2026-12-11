import { createHash } from "node:crypto";
import Fastify from "fastify";
import { GitHubAppError } from "./errors.js";
import type { readCurrentPhasePlanForQA } from "./phase-preview.js";

type Draft = Awaited<ReturnType<typeof readCurrentPhasePlanForQA>>["draft"];
const tokenPattern = /^[0-9a-f]{64}$/;
const tokenDigest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Workbench 的单 PR 凭据 → App 复核最新版本/规则/计划。凭据不接受仓库或 PR 参数。 */
export function createPhaseQAReader(grants: readonly { token: string; readDraft(): Promise<Draft> }[]) {
  const allowed = new Map<string, () => Promise<Draft>>();
  for (const grant of grants) {
    const key = tokenDigest(grant.token);
    if (!tokenPattern.test(grant.token) || allowed.has(key)) throw new GitHubAppError("GITHUB_QA_READER_TOKEN_INVALID");
    allowed.set(key, grant.readDraft);
  }
  const api = Fastify({ logger: false, trustProxy: false, exposeHeadRoutes: false, connectionTimeout: 32_000 });
  api.get("/v1/scoped-phase-plan", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const match = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? "");
    const read = match && allowed.get(tokenDigest(match[1]!));
    if (!read) throw new GitHubAppError("GITHUB_QA_READER_ACCESS_DENIED", 403);
    if (request.url !== "/v1/scoped-phase-plan") throw new GitHubAppError("GITHUB_QA_READER_ARGUMENTS_DENIED", 400);
    return read();
  });
  api.setErrorHandler((error, _request, reply) => {
    if (error instanceof GitHubAppError) return reply.code(error.statusCode).send({ error_code: error.code });
    return reply.code(503).send({ error_code: "GITHUB_QA_READER_UNAVAILABLE" });
  });
  return api;
}
