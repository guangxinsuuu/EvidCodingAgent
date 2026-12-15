import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {test} from "node:test";
import type {ForecastFollowup} from "@egap/contracts";
import {Runtime,type RuntimeConfig} from "@egap/verify-runtime";
import {buildForecastTask,digest,forecastCatalogProfile,forecastProfile,verifyLocalModelIdentity,type Json} from "@egap/verify-runtime/review-inputs";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {assertLocalDatabase,privateText} from "./config.js";
import {createBoundedReadMcpServer,McpArchiveReader,RegisteredArchive} from "./evidence-mcp.js";
import {launchGraph} from "./evidence-worker.js";
import {McpReadJournal} from "./mcp-read-journal.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {phaseLaunchCredential,phasePrivateDirectory,PhaseResultLease,publishPrivateOnce} from "./phase-result-launch-store.js";
import {compareR6Forecast} from "./r6-forecast-review.js";
import {forecastFixture,type ForecastVariant} from "./r6-forecast-test-fixture.js";

const profiles={original:forecastProfile,catalog:forecastCatalogProfile},limits={model_calls:3,reads:1,no_progress:2};
type Arm=keyof typeof profiles;
type Stage=ForecastVariant["baseline"][0];
type Model=RuntimeConfig["model"];
const held=[true,true] as const,missing=[null,null] as const,changed=[true,false] as const,failed=[false,false] as const;
function sample(seed:string,baseline:readonly [Stage,Stage],candidate:readonly [Stage,Stage],verdicts:ForecastVariant["verdicts"],unmatched=false){
  const {review,source,installation}=forecastFixture(unmatched,{seed:"isolated-r6-actions-v1-"+seed,baseline,candidate,verdicts});
  return compareR6Forecast(review,source,installation);
}
// 前四项各有一类有用行动，第五项允许模型自己取舍。单独的判分表不进入 MCP 或提示词。
const cases=[
  {label:"paired-preservation",data:()=>sample("one",[held,held],[held,held],["PRESERVED","PRESERVED"]),actions:["REVIEW_PAIRED_CASE"]},
  {label:"both-baseline-gaps",data:()=>sample("two",[missing,missing],[held,held],["INCONCLUSIVE","INCONCLUSIVE"]),actions:["COMPLETE_MISSING_OBSERVATION"]},
  {label:"unfit-baselines",data:()=>sample("three",[failed,failed],[changed,failed],["INCONCLUSIVE","INCONCLUSIVE"]),actions:["TRACE_CANDIDATE_RETURN"]},
  {label:"different-baseline",data:()=>sample("four",[failed,held],[missing,held],["INCONCLUSIVE","PRESERVED"],true),actions:["OBTAIN_MATCHING_BASELINE"]},
  {label:"multiple-open-questions",data:()=>sample("five",[held,held],[missing,changed],["INCONCLUSIVE","COUNTEREXAMPLE"]),
   actions:["COMPLETE_MISSING_OBSERVATION","TRACE_CANDIDATE_RETURN","REVIEW_PAIRED_CASE"]},
];
const env=process.env.EGAP_FORECAST_CALIBRATION_CONFIG,base=resolve("artifacts/verify-agent/isolated-forecast-action-cohort-v1");
test("两种协议在五个独立工况中读取完全相同的材料",()=>{
  const ids=new Set();
  for(const c of cases){
    const r=c.data(),a=buildForecastTask(r,profiles.original),b=buildForecastTask(r,profiles.catalog);
    assert.equal(a.materials[0]!.content,b.materials[0]!.content);assert.notEqual(digest(a),digest(b));assert.deepEqual(r,c.data());ids.add(r.review_sha256);
  }
  assert.equal(ids.size,cases.length);
});

/** 正常 Runtime、HTTP MCP 与 Python Graph 使用各自试验专库。再次执行只取回原来已用的额度与结果。 */
async function evaluate(c:typeof cases[number],arm:Arm,db:string,model:Model,registration:string) {
  const report=c.data(),task=buildForecastTask(report,profiles[arm]),inputSha256=digest(task);
  const id=reviewRunId(forecastProfile,task.historical_run_id,task.source_bundle_sha256),dir=join(base,arm,id);
  const lease=await PhaseResultLease.acquire(db,id),bearer=randomBytes(32).toString("hex");
  let journal:McpReadJournal|undefined,mcp:ReturnType<typeof createBoundedReadMcpServer>|undefined;
  let runtime:Runtime|undefined,server:ReturnType<typeof createVerifyServer>|undefined;
  try {
    await phasePrivateDirectory(dir);
    journal=new McpReadJournal(dir,id,inputSha256,task.materials,1,()=>lease.assertHeld());
    const archive=new RegisteredArchive();archive.register(id,task.materials);
    mcp=createBoundedReadMcpServer(journal.wrap(archive),bearer,"forecast");
    const url=await mcp.listen({host:"127.0.0.1",port:0});
    runtime=new Runtime({databaseUrl:db,model,plannerPrompt:profiles[arm],forecastEvidenceReview:{runId:id,inputSha256},
      evidenceReadPort:new McpArchiveReader(url+"/mcp",bearer,8000,"forecast.read_comparison"),async assertEvidenceDispatchAllowed(run){assert.equal(run,id);await lease.assertHeld();}});
    await runtime.store.migrate();
    const launch=await phaseLaunchCredential(dir,id,{registration,inputSha256,limits,runtime_config:runtime.configDigest},true);
    await runtime.acceptRun(task,launch.identity.token,limits,id);
    if((await runtime.reconcileProjection(id)).status==="ACTIVE"){
      server=createVerifyServer(runtime);
      await launchGraph({runtime_origin:await server.listen({host:"127.0.0.1",port:0}),run_id:id,token_file:launch.tokenFile,
        output_file:join(dir,"graph."+randomUUID()+".private.json"),signal:lease.signal});
    }
    const {row,calls,operations}=await lease.auditSnapshot(task.historical_run_id),m=task.materials[0]!;
    const reads=(row.state.read_receipts as Json[]).filter(r=>r.transport==="MCP_PLAN_FORECAST"&&r.content===m.content&&
      r.source_sha256===m.sha256&&r.fragment_sha256===m.sha256&&r.proves_scoped_execution_observations===false);
    const attempts=operations.filter(op=>op.action_kind==="PROPOSE_FOLLOWUP").map(op=>{
      const p=op.forecast_payload as unknown as ForecastFollowup,[label,side]=p.row_ref.split(".");
      const src=report.cases.find(r=>r.case===label),cell=src&&(side==="baseline"||side==="candidate")?src[side]:null;
      const after=!cell?null:cell.after_forecast==="VERSION_NOT_TESTED"?"VERSION_NOT_TESTED":cell.observed_after===null?"UNOBSERVED":cell.observed_after?"REUSED":"DID_NOT_REUSE";
      return {status:op.status,code:op.error_code,step:p.next_step,row:p.row_ref,correct_step:c.actions.includes(p.next_step),
        correct_after:after===p.observed_after,exact_read:reads.some(r=>r.receipt_ref===p.receipt_ref)};
    });
    const sum=(k:string)=>calls.reduce((n,call)=>n+Number(call.usage?.[k]??0),0),accepted=attempts.filter(a=>a.status==="COMPLETED");
    assert(accepted.every(a=>a.correct_step&&a.correct_after&&a.exact_read));assert(reads.length<=limits.reads);
    const projection=await runtime.reconcileProjection(id);
    assert(calls.length<=limits.model_calls);assert.deepEqual(projection.current_candidate_coverage,[]);
    const out={label:c.label,arm,registration,run_id:id,source:report.review_sha256,outcome:row.state.stop_reason,accepted:accepted.length,
      calls:calls.length,reads:reads.length,prompt_tokens:sum("prompt_tokens"),output_tokens:sum("output_tokens"),attempts};
    await publishPrivateOnce(join(dir,"score.private.json"),Buffer.from(JSON.stringify(out)));
    assert.deepEqual(JSON.parse(await privateText(join(dir,"score.private.json"))),out);
    return out;
  } finally {try{await server?.close();}finally{try{await mcp?.close();}finally{try{journal?.close();}finally{try{await runtime?.close();}finally{await lease.close();}}}}}
}

test("按冻结顺序对照两种协议，完整保留原响应和费用",{skip:!env,timeout:1_800_000},async()=>{
  const cfg=JSON.parse(await privateText(env!)) as {model:Model;database_files:Record<Arm,string>},db={} as Record<Arm,string>;
  const files=[new URL(import.meta.url),...["apps/review-workbench/dist/r6-forecast-test-fixture.js","apps/review-workbench/dist/r6-forecast-review.js",
    "packages/verify-runtime/dist/runtime.js","packages/verify-runtime/dist/evidence-profile.js","packages/verify-runtime/dist/business-packs/saas-forecast-followup.js",
    "protocols/verify-agent/v2/evidence-decision-proposal.schema.json","services/verify-agent/src/verify_agent/graph.py"].map(f=>resolve(f))];
  const manifest={cases:cases.map(c=>({source:c.data().review_sha256,rubric:digest(c.actions)})),order:"alternating",model:cfg.model.digest,
    seed:cfg.model.seed??19,output_limit:cfg.model.maxOutputTokens,limits,profiles,code:digest(await Promise.all(files.map(async f=>digest((await readFile(f)).toString("utf8")))))};
  const registration=digest(manifest),path=join(base,"registration.private.json");
  await publishPrivateOnce(path,Buffer.from(JSON.stringify(manifest)));assert.deepEqual(JSON.parse(await privateText(path)),manifest);
  await verifyLocalModelIdentity(cfg.model);
  for(const arm of Object.keys(profiles) as Arm[]){
    db[arm]=(await privateText(cfg.database_files[arm])).trim();assertLocalDatabase(db[arm]);assert.equal(new URL(db[arm]).pathname,"/egap_forecast_eval_"+arm);
  }
  for(const [i,c] of cases.entries())for(const arm of (i%2?["catalog","original"]:["original","catalog"]) as Arm[]){
    const r=await evaluate(c,arm,db[arm],cfg.model,registration);
    console.log(JSON.stringify({arm,label:c.label,accepted:r.accepted,calls:r.calls,outcome:r.outcome}));
  }
});
