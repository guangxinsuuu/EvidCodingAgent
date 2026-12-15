import type { FastifyInstance } from "fastify";
import type { NativeReplayReviewSource } from "./native-replay-workbench.js";
import type { Actor } from "./types.js";

/** 人员归属由受信安装和已登录会话共同决定。失败路径不访问账本，也不透露其它人的 Run。 */
export function canReadNativeReplayReview(actor: Actor | null, source: NativeReplayReviewSource): boolean {
  return actor?.role === "QA" && actor.tenant_id === source.tenant_id && actor.id === source.reviewer_actor_id;
}

/** 列表只使用安装索引，详情 GET 独立回读原件。没有模型、派发或人工签字的写入口。 */
export function registerNativeReplayReviewRoutes(app: FastifyInstance, sources: ReadonlyMap<string, NativeReplayReviewSource>) {
  const path = "/api/v1/native-replay-reviews";
  app.get(path, async request => ({ items: [...sources.values()]
    .filter(source => canReadNativeReplayReview(request.reviewActor, source))
    .map(source => ({ run_id: source.run_id, readback_sha256: source.readback_sha256 })) }));
  app.get<{ Params: { run: string } }>(path + "/:run", { exposeHeadRoute: false }, async (request, reply) => {
    const source = sources.get(request.params.run);
    if (!source || !canReadNativeReplayReview(request.reviewActor, source))
      return reply.code(404).send({ error_code: "NATIVE_REPLAY_REVIEW_NOT_FOUND" });
    if (request.url !== path + "/" + source.run_id)
      return reply.code(400).send({ error_code: "NATIVE_REPLAY_REVIEW_ARGUMENTS_DENIED" });
    // Python 比对和 PostgreSQL 读取各自有截止时间，只有通过鉴权的详情使用较长的连接时间。
    reply.raw.socket?.setTimeout?.(42_000);
    try {
      const current=await source.readCurrent();
      return {...current,...(source.jobGaps?.size?{job_gap_investigations:[...source.jobGaps.values()].map(({run_id,side,case_label})=>({run_id,side,case_label}))}:{}),
        ...(source.lookupComponent?{lookup_component_available:true}:{})};
    }
    catch {
      return reply.code(503).send({ error_code: "NATIVE_REPLAY_REVIEW_UNAVAILABLE" });
    }
  });
  app.get<{Params:{run:string}}>(path+"/:run/lookup",{exposeHeadRoute:false},async(request,reply)=>{
    const source=sources.get(request.params.run);
    if (!source || !canReadNativeReplayReview(request.reviewActor,source) || !source.lookupComponent)
      return reply.code(404).send({error_code:"NATIVE_REPLAY_REVIEW_NOT_FOUND"});
    if(request.url!==path+"/"+source.run_id+"/lookup") return reply.code(400).send({error_code:"NATIVE_REPLAY_REVIEW_ARGUMENTS_DENIED"});
    reply.raw.socket?.setTimeout?.(42_000);
    try{return await source.lookupComponent.readCurrent();}
    catch{return reply.code(503).send({error_code:"NATIVE_REPLAY_REVIEW_UNAVAILABLE"});}
  });
  app.get<{ Params:{run:string;child:string} }>(path+"/:run/investigations/:child",{exposeHeadRoute:false},async(request,reply)=>{
    const source=sources.get(request.params.run);
    if (!source || !canReadNativeReplayReview(request.reviewActor,source))
      return reply.code(404).send({error_code:"NATIVE_REPLAY_REVIEW_NOT_FOUND"});
    const child=source.jobGaps?.get(request.params.child);
    if (!child) return reply.code(404).send({error_code:"NATIVE_REPLAY_REVIEW_NOT_FOUND"});
    if (request.url!==path+"/"+source.run_id+"/investigations/"+child.run_id)
      return reply.code(400).send({error_code:"NATIVE_REPLAY_REVIEW_ARGUMENTS_DENIED"});
    reply.raw.socket?.setTimeout?.(42_000);
    try {
      const current=await child.readCurrent();
      return source.jobFollowups?.has(child.run_id)?{...current,service_followup_available:true}:current;
    }
    catch {return reply.code(503).send({error_code:"NATIVE_REPLAY_REVIEW_UNAVAILABLE"});}
  });
  // 固定关系由安装索引选择。URL 不接受单独的 probe、服务名、时间窗或任意数据库标识。
  app.get<{Params:{run:string;child:string}}>(path+"/:run/investigations/:child/followup",{exposeHeadRoute:false},async(request,reply)=>{
    const source=sources.get(request.params.run);
    const followup=source?.jobFollowups?.get(request.params.child);
    if (!source || !canReadNativeReplayReview(request.reviewActor,source) || !source.jobGaps?.has(request.params.child) || !followup)
      return reply.code(404).send({error_code:"NATIVE_REPLAY_REVIEW_NOT_FOUND"});
    if (request.url!==path+"/"+source.run_id+"/investigations/"+request.params.child+"/followup")
      return reply.code(400).send({error_code:"NATIVE_REPLAY_REVIEW_ARGUMENTS_DENIED"});
    reply.raw.socket?.setTimeout?.(42_000);
    try {return await followup.readCurrent();}
    catch {return reply.code(503).send({error_code:"NATIVE_REPLAY_REVIEW_UNAVAILABLE"});}
  });
}
