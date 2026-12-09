import type {FastifyInstance,FastifyRequest} from "fastify";
import type {WordingReviewStore} from "./wording-reviews.js";
import {ReviewError} from "./types.js";

/** 使用 Workbench 已验证的本机身份与 CSRF。请求仅提交原包摘要、决定和理由。 */
export function registerWordingReviewRoutes(app:FastifyInstance,store:WordingReviewStore){
  const root="/api/v1/wording-reviews";
  function actor(request:FastifyRequest){
    if(!request.reviewActor)throw new ReviewError("UNAUTHENTICATED",401);
    return request.reviewActor;
  }
  function reviewId(request:FastifyRequest){
    const id=(request.params as {id?:unknown}).id;
    if(typeof id!=="string"||!/^[a-f0-9]{64}$/.test(id))throw new ReviewError("WORDING_REVIEW_NOT_FOUND",404);
    return id;
  }
  app.register(instance=>{
    instance.setErrorHandler((error,_request,reply)=>{
      const known=error instanceof ReviewError;
      const status=(error as {statusCode?:number}|null)?.statusCode;
      void reply.code(known?error.status:status&&status>=400&&status<500?status:500).send(
        {error_code:known?error.code:"WORDING_REVIEW_UNAVAILABLE"});
    });
    instance.get(root,async request=>({items:await store.list(actor(request))}));
    instance.get(root+"/:id",request=>store.view(reviewId(request),actor(request)));
    instance.post(root+"/:id/decision",request=>store.command(reviewId(request),actor(request),request.body,"decision"));
    instance.post(root+"/:id/revoke",request=>store.command(reviewId(request),actor(request),request.body,"revoke"));
  });
}
