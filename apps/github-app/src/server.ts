import Fastify from "fastify";
import { GitHubAppError } from "./errors.js";
import { registerWebhook, type WebhookInbox,type AccessLifecycle } from "./webhook.js";

/** 公共入口负责接收 GitHub 投递，项目身份来自部署注册表。 */
export function createGitHubApp(options: {
  webhookSecret: string;
  inbox: WebhookInbox;
  lifecycle?:AccessLifecycle;
  isInstalledProject(installationId: string, repositoryId: string): boolean;
}) {
  const api = Fastify({ logger: false });
  registerWebhook(api, options.webhookSecret, options.inbox, options.isInstalledProject,options.lifecycle);
  api.setErrorHandler((error, _request, reply) => {
    if (error instanceof GitHubAppError) return reply.code(error.statusCode).send({ error_code: error.code });
    const code = typeof error === "object" && error !== null && "statusCode" in error ? Number(error.statusCode) : 0;
    if (code >= 400 && code < 500) return reply.code(code).send({ error_code: "WEBHOOK_REQUEST_REJECTED" });
    return reply.code(503).send({ error_code: "WEBHOOK_INBOX_UNAVAILABLE" });
  });
  return api;
}
