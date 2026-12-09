import Fastify,{type FastifyRequest} from "fastify";
import { DecisionProposalError } from "@egap/contracts";
import { Runtime } from "./runtime.js";
import { RuntimeError, requireThat } from "./types.js";

/** 独立的 V0.1 Runtime 入口；不把原 control-plane 骨架的 ready 改成业务已通过。 */
export function createVerifyServer(runtime: Runtime) {
  const app = Fastify({ logger: false, disableRequestLogging: true, trustProxy: false,
    bodyLimit: 24_576, requestTimeout: 200_000, connectionTimeout: 200_000 });
  const inFlight=new Set<Promise<unknown>>();
  // Graph 私有 bearer 中的租约由 Runtime 解析校验。传到事务门禁，不进入模型动作或上下文。
  const executionLeases=new WeakMap<FastifyRequest,string>();
  let closing=false;
  /**
   * Graph 退出会关闭客户端连接，但已接收的 Runtime handler 仍可能等待模型。
   * Node server.close() 只等待连接，不能保证这些异步工作已结算。单独追踪 handler，
   * 使启动器 await app.close() 后才安全关闭 Store；迟到原文/费用不得因断连丢失。
   */
  const tracked=<T>(work:()=>Promise<T>):Promise<T>=>{
    requireThat(!closing,"RUNTIME_SHUTTING_DOWN",503);
    const pending=Promise.resolve().then(work);inFlight.add(pending);
    void pending.then(()=>inFlight.delete(pending),()=>inFlight.delete(pending));
    return pending;
  };
  app.addHook("onClose",async()=>{
    closing=true;
    while(inFlight.size)await Promise.allSettled([...inFlight]);
  });
  app.addHook("preHandler", async request => {
    const params = request.params as { id?: string };
    requireThat(params.id, "ROUTE_NOT_FOUND", 404);
    const header = request.headers.authorization ?? "";
    requireThat(header.startsWith("Bearer "), "ACCESS_DENIED", 403);
    const lease=await tracked(()=>runtime.authorize(params.id!,header.slice(7)));
    if(lease)executionLeases.set(request,lease);
  });
  app.get<{ Params: { id: string } }>("/runs/:id", request =>
    tracked(()=>runtime.projection(request.params.id,{executionLease:executionLeases.get(request)})));
  app.post<{ Params: { id: string }; Body: { command_id: string; based_on_decision_revision: number } }>("/runs/:id/decide", request => {
    requireThat(request.body && Object.keys(request.body).length === 2, "INVALID_DECISION_COMMAND", 400);
    return tracked(()=>runtime.decide(request.params.id,request.body,executionLeases.get(request)));
  });
  app.post<{ Params: { id: string } }>("/runs/:id/proposals", request =>
    tracked(()=>runtime.submit(request.params.id,request.body,executionLeases.get(request))));
  app.get<{ Params: { id: string; operationId: string } }>("/runs/:id/operations/:operationId", request => tracked(()=>runtime.operation(request.params.id, request.params.operationId)));
  // 调用者可停止本次调查，不能通过同一 token 开新 run、改候选、改预算或提交运行回执。
  app.post<{ Params: { id: string } }>("/runs/:id/cancel", request =>
    tracked(()=>runtime.cancel(request.params.id,executionLeases.get(request))));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RuntimeError) return reply.code(error.statusCode).send({ error_code: error.code });
    if (error instanceof DecisionProposalError) return reply.code(400).send({ error_code: error.error_code });
    const status = error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
    return reply.code(status >= 400 && status < 500 ? status : 500).send({ error_code: status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR" });
  });
  return app;
}
