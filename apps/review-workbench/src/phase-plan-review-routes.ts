import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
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
function response(handler:(request:FastifyRequest)=>Promise<unknown>) {
  return async (request:FastifyRequest,reply:FastifyReply)=>{
    try{return await handler(request);}
    catch(error) {
      const known=error instanceof ReviewError;
      return reply.code(known?error.status:500).send({error_code:known?error.code:"PHASE_PLAN_REVIEW_UNAVAILABLE"});
    }
  };
}

/** 复用同源会话与 CSRF。端点只录入人工决定，没有 Runtime token 或执行许可的接口。 */
export function registerPhasePlanReviewRoutes(app:FastifyInstance,store:PhasePlanReviewStore) {
  const root="/api/v1/phase-plan-reviews";
  app.get(root,response(async request=>({items:await store.list(identity(request))})));
  app.get(root+"/:id",response(request=>store.view(reviewId(request),identity(request))));
  app.post(root+"/:id/decision",response(request=>store.command(reviewId(request),identity(request),request.body,"DECISION")));
  app.post(root+"/:id/revoke",response(request=>store.command(reviewId(request),identity(request),request.body,"REVOCATION")));
}
