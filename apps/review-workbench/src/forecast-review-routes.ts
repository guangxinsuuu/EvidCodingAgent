import {isAbsolute} from "node:path";
import type {FastifyInstance} from "fastify";
import {evidenceReviewDigest as digest} from "@egap/contracts";
import type {Actor} from "./types.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {projectForecastHandoff} from "./r6-forecast-handoff.js";
import {attachHistoryHandoff} from "./r6-history-handoff.js";
import {attachKeyProbeHandoff} from "./r6-key-probe-handoff.js";
import {projectHttpReviewHandoff} from "./r6-http-review-handoff.js";
import {readAdmissionEvidence} from "./r6-admission-readback.js";

const person=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
type FrozenDetail=ReturnType<typeof projectForecastHandoff>&{history_supplement?:ReturnType<typeof attachHistoryHandoff>;
  method_supplement?:ReturnType<typeof attachKeyProbeHandoff>;http_supplement?:ReturnType<typeof projectHttpReviewHandoff>;
  admission_supplement?:Awaited<ReturnType<typeof readAdmissionEvidence>>};
export interface FrozenForecastSource {
  tenant_id:string;reviewer_actor_id:string;run_id:string;read():Promise<FrozenDetail>;
}
export function visibleForecast(actor:Actor|null,s:FrozenForecastSource) {
  return actor?.role==="QA"&&actor.tenant_id===s.tenant_id&&actor.id===s.reviewer_actor_id;
}

/** 浏览器只持冻结交接文件的受限来源。配置、分配人、原件摘要均须保持，移除安装后不再交付。 */
export async function loadFrozenForecastSource(path:string):Promise<FrozenForecastSource> {
  const installed=await readPhasePrivateFile(path,8192),v=JSON.parse(installed.toString("utf8"));
  const admission=v?.schema_version===5,http=v?.schema_version===4||admission,method=v?.schema_version===3||http,supplement=v?.schema_version===2||method;
  const fields=["packet_file","packet_sha256","reviewer_actor_id","run_id","schema_version","tenant_id",
    ...(supplement?["history_file","history_sha256"]:[]),...(method?["method_file","method_sha256"]:[]),...(http?["http_file","http_sha256"]:[]),
    ...(admission?["admission_plan_sha256","admission_result_sha256"]:[])].sort();
  const pinned=(path:unknown,hash:unknown)=>typeof path==="string"&&isAbsolute(path)&&typeof hash==="string"&&/^[a-f0-9]{64}$/.test(hash);
  if(!v||![1,2,3,4,5].includes(v.schema_version)||Object.keys(v).sort().join()!==fields.join()||(http&&!pinned(v.http_file,v.http_sha256))||
    (admission&&![v.admission_plan_sha256,v.admission_result_sha256].every(p=>typeof p==="string"&&/^[a-f0-9]{64}$/.test(p)))||
    !pinned(v.packet_file,v.packet_sha256)||(supplement&&!pinned(v.history_file,v.history_sha256))||(method&&!pinned(v.method_file,v.method_sha256))||
    typeof v.tenant_id!=="string"||!person.test(v.tenant_id)||typeof v.reviewer_actor_id!=="string"||!person.test(v.reviewer_actor_id))
    throw new Error("FORECAST_REVIEW_REGISTRATION_INVALID");
  async function read():Promise<FrozenDetail>{
    const raw=JSON.parse((await readPhasePrivateFile(v.packet_file,65_536)).toString("utf8"));
    if(digest(raw)!==v.packet_sha256)throw new Error("FORECAST_REVIEW_PACKET_CHANGED");
    const view=projectForecastHandoff(raw);
    if(view.run_id!==v.run_id)throw new Error("FORECAST_REVIEW_REGISTRATION_CHANGED");
    // 两份原件各自有摘要，保留原调查当时的认识。移除安装或替换补件时一起停止交付。
    let history:FrozenDetail["history_supplement"],probe:FrozenDetail["method_supplement"],ingress:FrozenDetail["http_supplement"],tx:FrozenDetail["admission_supplement"];
    if(supplement){
      const extra=JSON.parse((await readPhasePrivateFile(v.history_file,65_536)).toString("utf8"));
      if(digest(extra)!==v.history_sha256)throw new Error("FORECAST_REVIEW_PACKET_CHANGED");
      history=attachHistoryHandoff(view,extra);
      if(method){
        const pair=JSON.parse((await readPhasePrivateFile(v.method_file,65_536)).toString("utf8"));
        if(digest(pair)!==v.method_sha256)throw new Error("FORECAST_REVIEW_PACKET_CHANGED");
        probe=attachKeyProbeHandoff(view,extra,pair);
        if(http){
          const packet=JSON.parse((await readPhasePrivateFile(v.http_file,65_536)).toString("utf8"));
          if(digest(packet)!==v.http_sha256)throw new Error("FORECAST_REVIEW_PACKET_CHANGED");
          ingress=projectHttpReviewHandoff(probe,v.method_sha256,packet);
          if(admission)tx=await readAdmissionEvidence(ingress,v.http_sha256,v.method_sha256,v.admission_plan_sha256,v.admission_result_sha256);
        }
      }
    }
    if(!installed.equals(await readPhasePrivateFile(path,8192)))throw new Error("FORECAST_REVIEW_REGISTRATION_CHANGED");
    return {...view,...(history?{history_supplement:history}:{}),...(probe?{method_supplement:probe}:{}),
      ...(ingress?{http_supplement:ingress}:{}),...(tx?{admission_supplement:tx}:{})};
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
        candidate_sha:v.candidate_sha,comparison_scope:v.comparison_scope,as_of:v.as_of,
        ...(v.history_supplement?{has_baseline_history:true}:{}),...(v.method_supplement?{has_matched_method:true}:{}),...(v.http_supplement?{has_http_responses:true}:{})});}catch{continue;}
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
