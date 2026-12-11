import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import type {GitHubPhaseResultReader} from "./github-phase-result-source.js";
import type {PhasePlanReviewStore} from "./phase-plan-reviews.js";
import {ReviewError} from "./types.js";

function identity(request:FastifyRequest) {
  if(!request.reviewActor)throw new ReviewError("UNAUTHENTICATED",401);
  return request.reviewActor;
}
function reviewId(request:FastifyRequest) {
  const id=(request.params as {id?:unknown}).id;
  if(typeof id!=="string"||!/^[a-f0-9]{64}$/.test(id))throw new ReviewError("PHASE_PLAN_REVIEW_NOT_FOUND",404);
  return id;
}
function response(handler:(request:FastifyRequest,reply:FastifyReply)=>Promise<unknown>) {
  return async (request:FastifyRequest,reply:FastifyReply)=>{
    try{return await handler(request,reply);}
    catch(error) {
      const known=error instanceof ReviewError;
      return reply.code(known?error.status:500).send({error_code:known?error.code:"PHASE_PLAN_REVIEW_UNAVAILABLE"});
    }
  };
}

/** 复用同源会话与 CSRF。端点只录入人工决定，没有 Runtime token 或执行许可的接口。 */
export function registerPhasePlanReviewRoutes(app:FastifyInstance,store:PhasePlanReviewStore,
  results?:ReadonlyMap<string,GitHubPhaseResultReader>) {
  const root="/api/v1/phase-plan-reviews";
  app.get(root,response(async request=>({items:await store.list(identity(request))})));
  // GitHub 来源会在 PG 计划重建前后读取真实 PR。仅为这两条需要读取来源的路由留出连接时间。
  app.get(root+"/:id",{exposeHeadRoute:false},response(async (request,reply)=>{
    reply.raw.socket?.setTimeout?.(33_000);
    const id=reviewId(request),view=await store.view(id,identity(request));
    return results?.has(id)?{...view,native_result_enabled:true}:view;
  }));
  // 使用同一个人审作用域授权。结果读取由 QA 显式触发，页面刷新仍只读计划和决定。
  app.get(root+"/:id/native-result",{exposeHeadRoute:false},response(async (request,reply)=>{
    reply.header("cache-control","no-store");
    reply.raw.socket?.setTimeout?.(70_000);
    const id=reviewId(request);
    if(request.url!==root+"/"+id+"/native-result")throw new ReviewError("PHASE_PLAN_RESULT_ARGUMENTS_DENIED",400);
    const actor=identity(request);
    const read=results?.get(id);
    if(!read)throw new ReviewError("PHASE_PLAN_REVIEW_NOT_FOUND",404);
    const view=await store.view(id,actor);
    if(!view.draft)throw new ReviewError("PHASE_PLAN_RESULT_CURRENT_PLAN_REQUIRED",409);
    return {result:await read(view.draft)};
  }));
  app.post(root+"/:id/decision",response((request,reply)=>{
    reply.raw.socket?.setTimeout?.(33_000);
    return store.command(reviewId(request),identity(request),request.body,"DECISION");
  }));
  app.post(root+"/:id/revoke",response(request=>store.command(reviewId(request),identity(request),request.body,"REVOCATION")));
}
