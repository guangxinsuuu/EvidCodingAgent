import {isAbsolute} from "node:path";
import type {FastifyInstance} from "fastify";
import {evidenceReviewDigest as digest} from "@egap/contracts";
import type {Actor} from "./types.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {projectForecastHandoff} from "./r6-forecast-handoff.js";

const person=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
export interface FrozenForecastSource {
  tenant_id:string;reviewer_actor_id:string;run_id:string;read():Promise<ReturnType<typeof projectForecastHandoff>>;
}
export function visibleForecast(actor:Actor|null,s:FrozenForecastSource) {
  return actor?.role==="QA"&&actor.tenant_id===s.tenant_id&&actor.id===s.reviewer_actor_id;
}

/** 浏览器只持冻结交接文件的受限来源。配置、分配人、原件摘要均须保持，移除安装后不再交付。 */
export async function loadFrozenForecastSource(path:string):Promise<FrozenForecastSource> {
  const installed=await readPhasePrivateFile(path,8192),v=JSON.parse(installed.toString("utf8"));
  if(!v||Object.keys(v).sort().join()!=="packet_file,packet_sha256,reviewer_actor_id,run_id,schema_version,tenant_id"||
    v.schema_version!==1||typeof v.packet_file!=="string"||!isAbsolute(v.packet_file)||typeof v.packet_sha256!=="string"||!/^[a-f0-9]{64}$/.test(v.packet_sha256)||
    typeof v.tenant_id!=="string"||!person.test(v.tenant_id)||typeof v.reviewer_actor_id!=="string"||!person.test(v.reviewer_actor_id))
    throw new Error("FORECAST_REVIEW_REGISTRATION_INVALID");
  async function read(){
    const raw=JSON.parse((await readPhasePrivateFile(v.packet_file,65_536)).toString("utf8"));
    if(digest(raw)!==v.packet_sha256)throw new Error("FORECAST_REVIEW_PACKET_CHANGED");
    const view=projectForecastHandoff(raw);
    if(view.run_id!==v.run_id||!installed.equals(await readPhasePrivateFile(path,8192)))throw new Error("FORECAST_REVIEW_REGISTRATION_CHANGED");
    return view;
  }
  const view=await read();
  return {tenant_id:v.tenant_id,reviewer_actor_id:v.reviewer_actor_id,run_id:view.run_id,read};
}

export function registerForecastReviewRoutes(app:FastifyInstance,sources:ReadonlyMap<string,FrozenForecastSource>){
  const prefix="/api/v1/forecast-reviews";
  app.get(prefix,async request=>{
    const items=[];
    for(const source of sources.values())if(visibleForecast(request.reviewActor,source)){
      // 安装撤回后，列表与详情都停止交付原候选信息。
      try{const v=await source.read();items.push({run_id:v.run_id,requested_baseline_sha:v.requested_baseline_sha,
        candidate_sha:v.candidate_sha,comparison_scope:v.comparison_scope,as_of:v.as_of});}catch{continue;}
    }
    return {items};
  });
  app.get<{Params:{run:string}}>(prefix+"/:run",{exposeHeadRoute:false},async(req,reply)=>{
    const s=sources.get(req.params.run);
    if(!s||!visibleForecast(req.reviewActor,s))return reply.code(404).send({error_code:"FORECAST_REVIEW_NOT_FOUND"});
    if(req.url!==prefix+"/"+s.run_id)return reply.code(400).send({error_code:"FORECAST_REVIEW_ARGUMENTS_DENIED"});
    try {return await s.read();}catch {return reply.code(503).send({error_code:"FORECAST_REVIEW_UNAVAILABLE"});}
  });
}
