import { RuntimeError, requireThat, type RuntimeConfig } from "./types.js";

/** 客户端传输观察不包含提示词、原响应、地址或凭据，也不能证明远端是否已经执行/计费。 */
export interface ModelTransportObservation {
  schema_version: 1;
  clock_basis: "CLIENT_MONOTONIC_ELAPSED_MS";
  phase: "VERIFYING_MODEL" | "AWAITING_RESPONSE_HEADERS" | "READING_RESPONSE_BODY" | "RESPONSE_COMPLETE";
  outcome: "COMPLETED" | "FAILED";
  failure_code: string | null;
  identity_check_elapsed_ms: number | null;
  dispatch_started_elapsed_ms: number | null;
  response_headers_elapsed_ms: number | null;
  first_body_byte_elapsed_ms: number | null;
  elapsed_ms: number;
  response_bytes_received: number;
  http_status: number | null;
}

/** 只携带白名单错误代码和阶段数据；Runtime 落账后仍按 UNKNOWN 对账，不自动重试。 */
export class ModelInvocationError extends RuntimeError {
  constructor(readonly observation:ModelTransportObservation) {
    super(observation.failure_code ?? "MODEL_TRANSPORT_ERROR");
  }
}

/** 只有可信启动配置可指定模型地址；本版本只允许本机 Ollama，不自动下载或转云。 */
export function validateModelConfig(model: RuntimeConfig["model"]): void {
  const url = new URL(model.endpoint);
  requireThat(url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash,
  "LOCAL_MODEL_ENDPOINT_REQUIRED", 400);
  requireThat(/^[a-zA-Z0-9._:/-]{1,160}$/.test(model.name) && /^[a-f0-9]{64}$/.test(model.digest), "MODEL_IDENTITY_REQUIRED", 400);
  requireThat(model.serverProfileDigest===undefined||typeof model.serverProfileDigest==="string"&&/^[a-f0-9]{64}$/.test(model.serverProfileDigest),
    "MODEL_SERVER_PROFILE_INVALID",400);
  requireThat(Number.isInteger(model.timeoutMs) && model.timeoutMs >= 50 && model.timeoutMs <= 180_000 &&
    Number.isInteger(model.maxOutputTokens) && model.maxOutputTokens >= 128 && model.maxOutputTokens <= 3000,
  "MODEL_LIMITS_INVALID", 400);
}

/**
 * 结果启动器在建立新 Run 前调用；Runtime 在实际生成请求前再调用一次。
 * GET /api/tags 只验证已装载的模型名称和摘要，使用独立三秒期限，不发送提示词。
 */
export async function verifyLocalModelIdentity(config:RuntimeConfig["model"],cancelled?:AbortSignal):Promise<void> {
  validateModelConfig(config);
  const deadline=AbortSignal.timeout(3000);
  const response=await fetch(new URL("/api/tags",config.endpoint),{redirect:"error",
    signal:cancelled?AbortSignal.any([cancelled,deadline]):deadline});
  const tags=await response.json() as {models?:{name:string;digest:string}[]}|null;
  requireThat(response.ok&&Array.isArray(tags?.models)&&tags.models.some(model=>
    model&&model.name===config.name&&model.digest===config.digest),"MODEL_DIGEST_DRIFT");
}

/**
 * 身份 GET → beforeDispatch 最后复核来源、候选与租约并提交 DISPATCHED → 单次 POST → 原始回执。
 * 准入回调拒绝时保留原错误和未派发状态，网络不在数据库事务内。
 * 返回 HTTP 状态、原响应及单调时钟观察；异常也携带已观察阶段，供 Runtime 独立落账。
 * null 表示未观察到该阶段；开始 POST 仅表示客户端尝试，不能据此断言 Provider 已执行。
 * 不重试、不跟重定向；超时/截断/连接中断不能证明未执行，调用者记 UNKNOWN。
 */
export async function invokeLocalModel(config: RuntimeConfig["model"], requestText: string, cancelled?:AbortSignal,
  beforeDispatch?:()=>Promise<void>): Promise<{
  raw: string; httpStatus: number; observation: ModelTransportObservation;
}> {
  const started=performance.now();
  const elapsed=()=>Math.round((performance.now()-started)*1000)/1000;
  const observation:ModelTransportObservation={schema_version:1,clock_basis:"CLIENT_MONOTONIC_ELAPSED_MS",
    phase:"VERIFYING_MODEL",outcome:"FAILED",failure_code:null,identity_check_elapsed_ms:null,
    dispatch_started_elapsed_ms:null,response_headers_elapsed_ms:null,first_body_byte_elapsed_ms:null,
    elapsed_ms:0,response_bytes_received:0,http_status:null};
  let checkingAdmission=false;
  try {
    await verifyLocalModelIdentity(config,cancelled);
    observation.identity_check_elapsed_ms=elapsed();
    if(beforeDispatch){
      checkingAdmission=true;
      await beforeDispatch();
      checkingAdmission=false;
    }
    observation.phase="AWAITING_RESPONSE_HEADERS";
    observation.dispatch_started_elapsed_ms=elapsed();
    const requestDeadline=AbortSignal.timeout(config.timeoutMs);
    const signal=cancelled?AbortSignal.any([cancelled,requestDeadline]):requestDeadline;
    const response = await fetch(new URL("/api/chat", config.endpoint), {
      method: "POST", headers: { "content-type": "application/json" }, body: requestText,
      redirect: "error", signal,
    });
    observation.response_headers_elapsed_ms=elapsed();observation.http_status=response.status;
    observation.phase="READING_RESPONSE_BODY";
    // HTTP 失败也保留完整原件；HTTP 接收完成与模型提案成功是两回事。
    const reader = response.body?.getReader();
    if (!reader) throw new RuntimeError("MODEL_EMPTY_RESPONSE");
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        if(next.value.byteLength && observation.first_body_byte_elapsed_ms===null)observation.first_body_byte_elapsed_ms=elapsed();
        observation.response_bytes_received += next.value.byteLength;
        if (observation.response_bytes_received > 131_072) {
          await reader.cancel();throw new RuntimeError("MODEL_RESPONSE_TOO_LARGE");
        }
        chunks.push(next.value);
      }
    } catch(error) {
      // fetch 在读 body 时有时仅抛 AbortError；使用本次 signal 原因区分本地期限到达。
      if(signal.aborted)throw signal.reason;
      throw error;
    } finally {reader.releaseLock();}
    observation.phase="RESPONSE_COMPLETE";observation.outcome="COMPLETED";observation.elapsed_ms=elapsed();
    return { raw: Buffer.concat(chunks).toString("utf8"), httpStatus: response.status, observation };
  } catch(error) {
    if(checkingAdmission)throw error;
    observation.elapsed_ms=elapsed();
    // 不序列化 Error.message/cause，避免远端文本、URL 或底层环境进入公共诊断。
    observation.failure_code=error instanceof RuntimeError ? error.code
      : error instanceof Error && error.name==="TimeoutError" ? "MODEL_TRANSPORT_TIMEOUT"
      : error instanceof Error && error.name==="AbortError" ? "MODEL_TRANSPORT_ABORTED" : "MODEL_TRANSPORT_ERROR";
    throw new ModelInvocationError(observation);
  }
}
