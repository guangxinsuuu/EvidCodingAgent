import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { GitHubAppError } from "./errors.js";

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const actions = new Set(["opened", "reopened", "synchronize", "ready_for_review", "edited", "closed", "converted_to_draft"]);
export const signedPingReceipt="SIGNED_WEBHOOK_PING";

export interface PullRequestDelivery {
  readonly delivery_id: string;
  readonly body_sha256: string;
  /** 已验签原件的 HMAC 头摘要。只存指纹，用于与 GitHub 原投递回读关联。 */
  readonly signature_sha256?: string;
  readonly installation_id: string;
  readonly repository_id: string;
  readonly pull_request: number;
  readonly action: string;
}

export interface WebhookInbox {
  recordDelivery(delivery: PullRequestDelivery): Promise<"RECORDED" | "DUPLICATE">;
}
export interface InstallationAccessRemoval {
  readonly delivery_id:string;
  readonly body_sha256:string;
  readonly installation_id:string;
  readonly action:"deleted"|"suspend"|"removed";
  /** null 表示整个安装，或 GitHub 未枚举从 all 切换到 selected 时被移除的仓库。 */
  readonly repository_ids:readonly string[]|null;
}
export interface AccessLifecycle {
  registeredRepositories(installationId:string):readonly string[];
  recordRemoval(delivery:InstallationAccessRemoval,repositories:readonly string[]):Promise<"RECORDED"|"DUPLICATE">;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const deliveryId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function canonicalDeliveryId(value:unknown):string {
  if(typeof value!=="string"||!deliveryId.test(value))throw new GitHubAppError("INVALID_GITHUB_DELIVERY_ID",400);
  return value.toLowerCase();
}
/** 这里仅生成指纹。入库前的 HMAC 验签与 GitHub App JWT 回读各自验证来源。 */
export function deliverySignatureDigest(signature:unknown):string {
  if(typeof signature!=="string"||!/^sha256=[0-9a-f]{64}$/.test(signature))
    throw new GitHubAppError("INVALID_WEBHOOK_SIGNATURE",401);
  return createHash("sha256").update(signature,"ascii").digest("hex");
}

/** 返回回执的独立 HMAC，证明接收器持有本机配置的密钥。域标识与 GitHub 原请求签名分开。 */
export function webhookPingReceiptMac(secret:string,deliveryId:string,hookId:string,signatureDigest:string):string {
  return createHmac("sha256",secret).update(JSON.stringify(["egap-github-ping-receipt.v1",deliveryId,hookId,signatureDigest])).digest("hex");
}

export function githubNumericId(value: unknown): string {
  // JS JSON 数字超过安全整数时可能已丢失精度。入库只使用准确十进制身份。
  if ((typeof value === "number" && Number.isSafeInteger(value) && value > 0) ||
      (typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value))) return String(value);
  throw new GitHubAppError("INVALID_GITHUB_OBJECT_ID", 400);
}

function assertWebhookSignature(secret:string,headers:Record<string,unknown>,body:Buffer):string {
  const signature = headers["x-hub-signature-256"];
  if (typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/.test(signature))
    throw new GitHubAppError("INVALID_WEBHOOK_SIGNATURE", 401);
  const expected = createHmac("sha256", secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex")))
    throw new GitHubAppError("INVALID_WEBHOOK_SIGNATURE", 401);
  return signature;
}
function decode(body:Buffer):unknown {
  try {return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(body));}
  catch { throw new GitHubAppError("INVALID_WEBHOOK_JSON", 400); }
}

/** GitHub 原字节验签 → 只保留事件路由字段。事件体中的 head、URL、源码与用户正文均不可信任。 */
export function parsePullRequestDelivery(
  secret: string, headers: Record<string, unknown>, body: Buffer,
): PullRequestDelivery | null {
  const signature=assertWebhookSignature(secret,headers,body);
  if (headers["x-github-event"] !== "pull_request") return null;
  const id=canonicalDeliveryId(headers["x-github-delivery"]),event=decode(body);
  if (!record(event) || typeof event.action !== "string") throw new GitHubAppError("INVALID_PULL_REQUEST_EVENT", 400);
  if (!actions.has(event.action)) return null;
  if (!record(event.installation) || !record(event.repository) || !record(event.pull_request) ||
      !Number.isSafeInteger(event.number) || Number(event.number) <= 0 || event.pull_request.number !== event.number)
    throw new GitHubAppError("INVALID_PULL_REQUEST_EVENT", 400);
  return {
    delivery_id:id,body_sha256:createHash("sha256").update(body).digest("hex"),signature_sha256:deliverySignatureDigest(signature),
    installation_id: githubNumericId(event.installation.id), repository_id: githubNumericId(event.repository.id),
    pull_request: Number(event.number), action: event.action,
  };
}

/**
 * 安装撤销事件只缩小权限。恢复类 webhook 不授权；Worker 日后现场验证 GitHub
 * 仍允许准确仓库，并持久化新观察后，才签发新的审查修订。
 */
export function parseInstallationAccessRemoval(secret:string,headers:Record<string,unknown>,body:Buffer):InstallationAccessRemoval|null {
  assertWebhookSignature(secret,headers,body);
  const kind=headers["x-github-event"];
  if(kind!=="installation"&&kind!=="installation_repositories")return null;
  const value=decode(body);
  if(!record(value)||typeof value.action!=="string")throw new GitHubAppError("GITHUB_INSTALLATION_EVENT_INVALID",400);
  const action=value.action;
  if(!(kind==="installation"&&(action==="deleted"||action==="suspend")||kind==="installation_repositories"&&action==="removed"))return null;
  if(!record(value.installation))throw new GitHubAppError("GITHUB_INSTALLATION_EVENT_INVALID",400);
  let ids:string[]|null=null;
  if(action==="removed") {
    const removed=value.repositories_removed;
    if(!Array.isArray(removed)||removed.length>2000||!removed.every(record)||
      (!removed.length&&value.repository_selection!=="selected"))throw new GitHubAppError("GITHUB_INSTALLATION_EVENT_INVALID",400);
    if(removed.length)ids=[...new Set(removed.map(item=>githubNumericId(item.id)))].sort();
  }
  return {delivery_id:canonicalDeliveryId(headers["x-github-delivery"]),body_sha256:createHash("sha256").update(body).digest("hex"),
    installation_id:githubNumericId(value.installation.id),action,repository_ids:ids};
}

/** HTTP 只完成验签和持久化。2xx 表示收件成功，GitHub/API、模型和实验任务在 Worker 处理。 */
export function registerWebhook(app: FastifyInstance, secret: string, inbox: WebhookInbox,
  isInstalledProject: (installationId: string, repositoryId: string) => boolean,lifecycle?:AccessLifecycle): void {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 1024)
    throw new GitHubAppError("INVALID_WEBHOOK_SECRET");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: MAX_WEBHOOK_BYTES },
    (_request, bytes, done) => done(null, bytes));
  app.post<{ Body: Buffer }>("/webhooks/github", { bodyLimit: MAX_WEBHOOK_BYTES }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) throw new GitHubAppError("WEBHOOK_JSON_REQUIRED", 415);
    if(request.headers["x-github-event"]==="ping") {
      // 原字节验签后将有界回执留在 GitHub 自己的投递记录。ping 无仓库任务，不进入收件队列。
      const signature=assertWebhookSignature(secret,request.headers,request.body),ping=decode(request.body);
      const hook=githubNumericId(request.headers["x-github-hook-id"]);
      if(!record(ping)||githubNumericId(ping.hook_id)!==hook)throw new GitHubAppError("GITHUB_PING_HOOK_MISMATCH",400);
      const id=canonicalDeliveryId(request.headers["x-github-delivery"]),sigDigest=deliverySignatureDigest(signature);
      return reply.code(202).send({receipt:signedPingReceipt,delivery_id:id,hook_id:hook,signature_sha256:sigDigest,
        receipt_mac:webhookPingReceiptMac(secret,id,hook,sigDigest)});
    }
    if(lifecycle&&["installation","installation_repositories"].includes(String(request.headers["x-github-event"]))) {
      const removal=parseInstallationAccessRemoval(secret,request.headers,request.body);
      const affected=removal?lifecycle.registeredRepositories(removal.installation_id)
        .filter(id=>!removal.repository_ids||removal.repository_ids.includes(id)):[];
      const receipt=removal&&affected.length?await lifecycle.recordRemoval(removal,affected):"IGNORED";
      return reply.code(202).send({receipt});
    }
    const delivery = parsePullRequestDelivery(secret, request.headers, request.body);
    if (!delivery || !isInstalledProject(delivery.installation_id, delivery.repository_id))
      return reply.code(202).send({ receipt: "IGNORED" });
    const receipt = await inbox.recordDelivery(delivery);
    return reply.code(202).send({ receipt });
  });
}
