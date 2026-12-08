import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import {repairApprovalId,type RepairApprovalStore} from "./repair-approvals.js";
import {ReviewError,type Actor} from "./types.js";

function actor(request:FastifyRequest):Actor {
  if(!request.reviewActor)throw new ReviewError("UNAUTHENTICATED",401);
  return request.reviewActor;
}
function id(request:FastifyRequest):string {
  const value=(request.params as {id?:unknown}).id;
  if(typeof value!=="string"||!repairApprovalId.test(value))throw new ReviewError("REPAIR_REVIEW_NOT_FOUND",404);
  return value;
}
function safe(handler:(request:FastifyRequest)=>Promise<unknown>) {
  return async(request:FastifyRequest,reply:FastifyReply)=>{
    try{return await handler(request);}catch(error) {
      if(error instanceof ReviewError)return reply.code(error.status).send({error_code:error.code});
      return reply.code(500).send({error_code:"REPAIR_REVIEW_UNAVAILABLE"});
    }
  };
}
/** 复用会话、访问范围和 CSRF 钩子。保留/派发路径只在受信执行器一侧可用。 */
export function registerRepairReviewRoutes(app:FastifyInstance,store:RepairApprovalStore):void {
  app.get("/api/v1/repair-approvals",safe(async request=>({items:await store.list(actor(request))})));
  app.get("/api/v1/repair-approvals/:id",safe(request=>store.view(id(request),actor(request))));
  app.post("/api/v1/repair-approvals/:id/decision",safe(request=>store.decide(id(request),actor(request),request.body)));
  app.post("/api/v1/repair-approvals/:id/revoke",safe(request=>store.revoke(id(request),actor(request),request.body)));
}
