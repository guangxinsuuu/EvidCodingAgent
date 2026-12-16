import Fastify from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import type { EvidenceMaterial, EvidenceObjectTarget } from "@egap/contracts";
import {evidenceReviewDigest} from "@egap/contracts";
import type {McpReadWitness} from "./mcp-read-journal.js";

const VERSION = "2025-06-18";
const digest = (v: string): string => createHash("sha256").update(v).digest("hex");
const readScopes={
  baseline_history:{name:"egap-r6-baseline-history",list:"forecast.list_baseline_history",read:"forecast.read_baseline_history"},
  key_probe:{name:"egap-r6-matched-key-probe",list:"component.list_key_probe",read:"component.read_key_probe"},
  http_replay:{name:"egap-r6-http-replay",list:"component.list_http_replay",read:"component.read_http_replay"},
  forecast:{name:"egap-r6-plan-forecast",list:"forecast.list_registered",read:"forecast.read_comparison"},
  archive:{name:"egap-registered-archive",list:"evidence.list_registered",read:"evidence.read_registered"},
  phase_result:{name:"egap-paired-phase-results",list:"phase.results.list",read:"phase.results.read"},
  repair_recheck:{name:"egap-repair-recheck-results",list:"repair.recheck.list",read:"repair.recheck.read"},
  post_replay:{name:"egap-r6-post-replay-originals",list:"repair.replay.list",read:"repair.replay.read"},
  component_result:{name:"egap-commercial-component-results",list:"component.results.list",read:"component.results.read"},
  native_replay_result:{name:"egap-r6-native-replay-comparison",list:"native.replay.results.list",read:"native.replay.results.read"},
  native_job_gap:{name:"egap-r6-waiting-job-observer",list:"native.replay.job_gap.list",read:"native.replay.job_gap.read"},
  job_followup:{name:"egap-original-job-service-observations",list:"native.job.followup.list",read:"native.job.followup.read"},
} as const;
type ReadScope=keyof typeof readScopes;
type ReadTool=(typeof readScopes)[ReadScope]["read"];
export interface ArchiveRead {
  run_id: string; operation_id: string; material_ref: string; sha256: string; start_line: number; end_line: number;
}
export interface ArchiveReadResult {
  material_ref: string; sha256: string; start_line: number; end_line: number; content: string; segment_sha256: string;
}
/** 数据源可以同步读冻结归档，也可以异步重验当前来源 ACL；HTTP 层不签发读取范围。 */
export interface BoundedReadRegistry {
  list(runId:string):object[]|Promise<object[]>;
  read(input:ArchiveRead):ArchiveReadResult|Promise<ArchiveReadResult>;
  /** 仅具备独立持久回执的软件安装才声明此端口。模型的可选动作仍是 READ。 */
  lookupReceipt?(input:ArchiveRead):Promise<McpReadWitness>;
}
const readSchema = { type: "object", additionalProperties: false,
  required: ["run_id", "operation_id", "material_ref", "sha256", "start_line", "end_line"], properties: {
    run_id: { type: "string" }, operation_id: { type: "string" }, material_ref: { type: "string" },
    sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 },
  } };

/**
 * Worker 仅登记已由 Workbench 授权的冻结 Run 材料；MCP 不读任意路径，也不写审查决定。
 * 缓存按材料字节/范围而非模型自选 nonce；不把工作流状态混进永不过期的材料缓存。
 */
export class RegisteredArchive {
  private readonly scopes = new Map<string, Map<string, EvidenceMaterial<EvidenceObjectTarget>>>();
  private readonly cache = new Map<string, ArchiveReadResult>();
  register(runId: string, materials: EvidenceMaterial<EvidenceObjectTarget>[]): void {
    const next = new Map(materials.map(m => [m.material_ref, structuredClone(m)]));
    if (next.size !== materials.length || materials.some(m => digest(m.content) !== m.sha256)) throw new Error("INVALID_ARCHIVE_REGISTRATION");
    const prior = this.scopes.get(runId);
    if (prior && JSON.stringify([...prior]) !== JSON.stringify([...next])) throw new Error("ARCHIVE_SCOPE_CONFLICT");
    this.scopes.set(runId, next);
  }
  list(runId: string): object[] {
    const materials = this.scopes.get(runId);
    if (!materials) throw new Error("ARCHIVE_SCOPE_DENIED");
    return [...materials.values()].map(({ content, ...m }) => ({ ...m, line_count: content.split("\n").length }));
  }
  read(input: ArchiveRead): ArchiveReadResult {
    const keys = ["run_id", "operation_id", "material_ref", "sha256", "start_line", "end_line"];
    if (!input || typeof input !== "object" || Object.keys(input).length !== keys.length || keys.some(k => !(k in input)) ||
      typeof input.run_id !== "string" || typeof input.operation_id !== "string" || !input.operation_id || typeof input.material_ref !== "string" ||
      typeof input.sha256 !== "string" || !Number.isSafeInteger(input.start_line) || !Number.isSafeInteger(input.end_line)) throw new Error("INVALID_READ_ARGUMENTS");
    const m = this.scopes.get(input.run_id)?.get(input.material_ref);
    if (!m || m.sha256 !== input.sha256) throw new Error("ARCHIVE_SCOPE_DENIED");
    const lines = m.content.split("\n");
    if (input.start_line < 1 || input.end_line < input.start_line || input.end_line > lines.length || input.end_line - input.start_line >= 200) throw new Error("ARCHIVE_RANGE_REJECTED");
    const key = `${m.material_ref}/${m.sha256}/${input.start_line}/${input.end_line}`;
    const cached = this.cache.get(key);
    if (cached) return structuredClone(cached);
    const content = lines.slice(input.start_line - 1, input.end_line).join("\n");
    if (Buffer.byteLength(content) > 65_536) throw new Error("ARCHIVE_RANGE_TOO_LARGE");
    const result = { material_ref: m.material_ref, sha256: m.sha256, start_line: input.start_line,
      end_line: input.end_line, content, segment_sha256: digest(content) };
    this.cache.set(key, result); return structuredClone(result);
  }
}

/**
 * 受限 MCP Streamable HTTP 服务：initialize / tools/list / tools/call；JSON 响应、无 SSE。
 * MCP 不是授权来源；仅受信 Worker 的 bearer 可读取其登记范围，浏览器凭据不兼容。
 * Agent READ → Runtime outbox → McpArchiveReader → 本服务 → Runtime 收据；没有人工接受工具。
 */
export function createArchiveMcpServer(registry: RegisteredArchive, token: string) {
  return createBoundedReadMcpServer(registry,token,"archive");
}

/**
 * 固定只读工具共用鉴权、协议与字节边界。scope 由服务端启动器指定，
 * MCP 参数不能安装工具、登记材料、切换作用域或取得执行/审查决定权限。
 */
export function createBoundedReadMcpServer(registry:BoundedReadRegistry,token:string,scope:ReadScope) {
  if (token.length < 32) throw new Error("MCP_PRIVATE_TOKEN_REQUIRED");
  if(!Object.hasOwn(readScopes,scope)) throw new Error("MCP_SCOPE_INVALID");
  const {name,list:listTool,read:readTool}=readScopes[scope];
  const app = Fastify({ logger: false, bodyLimit: 16_384, requestTimeout: 10_000 });
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!/^127\.0\.0\.1:\d+$/.test(host) || (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`)) {
      return reply.code(403).send({ error: "ORIGIN_REJECTED" });
    }
    const actual = createHash("sha256").update(request.headers.authorization ?? "").digest();
    const expected = createHash("sha256").update(`Bearer ${token}`).digest();
    if (!timingSafeEqual(actual, expected)) return reply.code(403).send({ error: "ACCESS_DENIED" });
    reply.header("cache-control", "no-store");
  });
  app.get("/mcp", async (_request, reply) => reply.code(405).header("allow", "POST").send());
  app.post("/mcp", async (request, reply) => {
    const msg = request.body as { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> } | null;
    const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
    if (!msg || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return reply.code(400).send(error(-32600, "Invalid Request"));
    if (msg.id === undefined) {
      if (msg.method === "notifications/initialized") return reply.code(202).send();
      return reply.code(400).send(error(-32600, "Unsupported notification"));
    }
    if (msg.method !== "initialize" && request.headers["mcp-protocol-version"] !== VERSION) return reply.code(400).send(error(-32600, "Protocol version required"));
    let result: unknown;
    if (msg.method === "initialize") {
      result = { protocolVersion: VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name, version: "0.1.0" } };
    } else if (msg.method === "ping") result = {};
    else if (msg.method === "tools/list") result = { tools: [
      { name: listTool, description: "列出该 Run 已登记且当前允许读取的材料；不扩展来源范围。", inputSchema: {
        type: "object", additionalProperties: false, required: ["run_id"], properties: { run_id: { type: "string" } } }, annotations: { readOnlyHint: true, openWorldHint: false } },
      { name: readTool, description: "读取已绑定材料的确切行范围，返回字节摘要；不执行实验或授予 PASS。", inputSchema: readSchema, annotations: { readOnlyHint: true, openWorldHint: false } },
      ...(registry.lookupReceipt?[{name:readTool+".receipt",description:"查询原读取操作是否已封存，返回已登记的摘要。",inputSchema:readSchema,
        annotations:{readOnlyHint:true,openWorldHint:false}}]:[]),
    ] };
    else if (msg.method === "tools/call") {
      try {
        const args = msg.params?.arguments as Record<string, unknown> | undefined;
        let body: unknown;
        if (msg.params?.name === readTool) body = await registry.read(args as unknown as ArchiveRead);
        else if(registry.lookupReceipt&&msg.params?.name===readTool+".receipt")body=await registry.lookupReceipt(args as unknown as ArchiveRead);
        else if (msg.params?.name === listTool && args && Object.keys(args).length === 1 && typeof args.run_id === "string") body = { materials: await registry.list(args.run_id) };
        else return error(-32602, "Unknown tool or arguments");
        result = { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: false };
      } catch (e) { result = { content: [{ type: "text", text: e instanceof Error && /^[A-Z][A-Z0-9_]{2,100}$/.test(e.message)
          ? e.message : "MCP_READ_FAILED" }], isError: true }; }
    } else return error(-32601, "Method not found");
    return { jsonrpc: "2.0", id: msg.id, result };
  });
  return app;
}

/** Runtime 的真实 HTTP read port；重定向拒绝、有界超时，失败由 Runtime 记账，不隐式派生新 Run。 */
export class McpArchiveReader {
  private sequence = 0;
  private ready: Promise<void> | undefined;
  constructor(private readonly endpoint: string, private readonly token: string, private readonly timeoutMs = 5_000,
    private readonly readTool:ReadTool="evidence.read_registered") {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp" || url.username || url.password || url.search || url.hash) throw new Error("LOCAL_MCP_REQUIRED");
    if(!Object.values(readScopes).some(scope=>scope.read===readTool)) throw new Error("MCP_SCOPE_INVALID");
  }
  private async call(method: string, params: object): Promise<Record<string, unknown>> {
    const id = ++this.sequence;
    const response = await fetch(this.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": VERSION },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    if (!response.ok) throw new Error("MCP_TRANSPORT_FAILED");
    // 该适配器绑定自有 JSON-only server，不宣称是可接任意 SSE 服务的通用 MCP SDK。
    const reader = response.body?.getReader();
    if (!reader) throw new Error("MCP_EMPTY_RESPONSE");
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 131_072) { await reader.cancel(); throw new Error("MCP_RESPONSE_TOO_LARGE"); }
      chunks.push(part.value);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const value = JSON.parse(raw) as { id: number; error?: unknown; result?: Record<string, unknown> };
    if (value.id !== id || value.error || !value.result) throw new Error("MCP_PROTOCOL_FAILED");
    return value.result;
  }
  private async initialize():Promise<void> {
    this.ready ??= (async () => {
      const init = await this.call("initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "egap-runtime", version: "0.1.0" } });
      if (init.protocolVersion !== VERSION) throw new Error("MCP_VERSION_MISMATCH");
      const notified = await fetch(this.endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": VERSION },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
      if (notified.status !== 202) throw new Error("MCP_INITIALIZATION_FAILED");
    })().catch(e => { this.ready = undefined; throw e; });
    await this.ready;
  }
  async read(input: ArchiveRead): Promise<ArchiveReadResult> {
    await this.initialize();
    const result = await this.call("tools/call", { name: this.readTool, arguments: input });
    if (result.isError || !result.structuredContent) throw new Error("MCP_READ_REJECTED");
    const read = result.structuredContent as ArchiveReadResult;
    if (read.material_ref !== input.material_ref || read.sha256 !== input.sha256 || read.start_line !== input.start_line ||
      read.end_line !== input.end_line || typeof read.content !== "string" || digest(read.content) !== read.segment_sha256) throw new Error("MCP_READ_BINDING_MISMATCH");
    return read;
  }

  /** Runtime 以原 operation_id 精确对账；此调用没有后备 READ 路径。 */
  async lookupReceipt(input:ArchiveRead):Promise<McpReadWitness> {
    await this.initialize();
    const result=await this.call("tools/call",{name:this.readTool+".receipt",arguments:input});
    const r=result.structuredContent as McpReadWitness|undefined;
    if(result.isError||!r||r.protocol!=="MCP_READ_RECEIPT_V1"||r.run_id!==input.run_id||r.operation_id!==input.operation_id||
      !/^[a-f0-9]{64}$/.test(r.binding_sha256)||r.request_sha256!==evidenceReviewDigest(input)||
      !["CONFIRMED","NOT_OBSERVED","UNCONFIRMED"].includes(r.state)||
      !Object.keys(r).every(k=>["protocol","run_id","operation_id","binding_sha256","request_sha256","state","segment_sha256"].includes(k))||
      (r.state==="CONFIRMED"?!/^[a-f0-9]{64}$/.test(r.segment_sha256??""):Object.hasOwn(r,"segment_sha256")))
      throw new Error("MCP_RECEIPT_LOOKUP_UNVERIFIED");
    return r;
  }
}
