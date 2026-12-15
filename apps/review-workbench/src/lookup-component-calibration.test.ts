import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {test} from "node:test";
import {evidenceReviewDigest as digest,type LookupComponentAssessment as Assessment} from "@egap/contracts";
import {Runtime,type RuntimeConfig} from "@egap/verify-runtime";
import {buildLookupTask,lookupControlProfile,lookupProfile,verifyLocalModelIdentity,type Json} from "@egap/verify-runtime/review-inputs";
import {createVerifyServer} from "@egap/verify-runtime/server";
import {assertLocalDatabase,privateText} from "./config.js";
import {createBoundedReadMcpServer,McpArchiveReader,RegisteredArchive} from "./evidence-mcp.js";
import {launchGraph} from "./evidence-worker.js";
import {reviewRunId} from "./native-replay-run-id.js";
import {phaseLaunchCredential,PhaseResultLease,publishPrivateOnce} from "./phase-result-launch-store.js";

const trials=["01","02","03","04","05"] as const;
type Trial=typeof trials[number];
const arms={original:lookupProfile,controls:lookupControlProfile} as const;
type Arm=keyof typeof arms;
const limits={model_calls:3,reads:1,no_progress:2};
const obligation="R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION";
const jobs=(baseline_before:Assessment["baseline_before"],baseline_after:Assessment["baseline_after"],
  candidate_before:Assessment["candidate_before"],candidate_after:Assessment["candidate_after"],controls:Assessment["controls"],conclusion:Assessment["conclusion"]):Assessment=>
  ({baseline_before,baseline_after,candidate_before,candidate_after,stored_after:"J1",controls,conclusion});
// 评分表与观测夹具分别定义。两种协议使用同一批未参与真实 C1 调试的材料；评分表不会交给 MCP 或模型。
const rubric:Record<Trial,Assessment>={
  "01":jobs("J1","J1","J1","J1","HELD","PRESERVED_IN_COMPONENT"),
  "02":jobs("J1","J1","J1","NO_ROW","HELD","LATER_REGRESSION"),
  "03":jobs("J1","J2","J1","OTHER","HELD","BASELINE_UNSUITABLE"),
  "04":jobs("J1","J1","J1","J2","FAILED","CONTROL_FAILED"),
  "05":jobs("UNOBSERVED","UNOBSERVED","J1","J2","UNOBSERVED","INCONCLUSIVE"),
};
function original(trial:Trial):Json {
  const tag=(s:string)=>digest(["isolated-lookup-eval-20261216-v1",trial,s]);
  const cell=()=>({returned_job:"J1",new_key_has_no_result:true,changed_fingerprint_conflicts:true});
  const proc=(side:string)=>({side,process_status:"OBSERVED",receipt_sha256:tag(side),stages:{original_only:cell(),new_revision_present:cell()}});
  const b=proc("baseline"),c=proc("candidate");
  switch (trial) {
    case "01":break;
    case "02":c.stages.new_revision_present.returned_job="NO_ROW";break;
    case "03":b.stages.new_revision_present.returned_job="J2";c.stages.new_revision_present.returned_job="OTHER";break;
    case "04":c.stages.new_revision_present.returned_job="J2";b.stages.original_only.new_key_has_no_result=false;break;
    case "05":c.stages.new_revision_present.returned_job="J2";break;
  }
  const store=(present_jobs:string[])=>({present_jobs,saved_key_job:"J1",saved_operation_job:"J1",outbox_rows:0,row_set_sha256:tag(present_jobs.join(","))});
  const body={status:"LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED",scope:"ISOLATED_SYNTHETIC_POSTGRES_COMPONENT",trial_id:tag("trial"),
    parent_run_id:reviewRunId("eval-parent",trial,tag("parent")),parent_readback_sha256:tag("parent"),repair_subject_sha256:tag("subject"),
    baseline_sha:tag("b").slice(0,40),candidate_sha:tag("c").slice(0,40),plan_sha256:tag("plan"),original_result_sha256:tag("result"),
    requirement_ref:"R6",expected_job:"J1",assertion:{id:obligation,obligation_ref:obligation,observation_field:"original_job_reused",operator:"EQUALS",expected_value:"true",
      authority_scope:"LOCAL_CALIBRATION",coverage_claim:"SCOPED_OBSERVATION_ONLY",policy_digest:tag("rule"),source_fragment_sha256:tag("fragment")},
    storage:{original_only:store(["J1"]),new_revision_present:store(["J1","J2"])},
    sides:{baseline:trial==="05"?{...b,stages:{},process_status:"UNCONFIRMED"}:b,candidate:c},full_product_reexecuted:false,business_dispatched:false,release_authorized:false};
  return {...body,readback_sha256:digest(body)};
}
test("五份隔离盲测材料在两个协议中保持相同字节、相同入场身份和不同预算库",()=>{
  for (const trial of trials) {
    const raw=original(trial),a=buildLookupTask(raw,arms.original),b=buildLookupTask(raw,arms.controls);
    assert.equal(a.materials[0]!.content,b.materials[0]!.content);
    assert.equal(a.authorized_manifest.sha256,b.authorized_manifest.sha256);
    assert.notEqual(digest(a),digest(b));
    assert.equal(reviewRunId(arms.original,a.historical_run_id,String(raw.trial_id)),reviewRunId(arms.controls,b.historical_run_id,String(raw.trial_id)));
  }
});

interface Setup {model:RuntimeConfig["model"];database_files:Record<Arm,string>}
const env=process.env.EGAP_LOOKUP_CALIBRATION_CONFIG;
const base=resolve("artifacts/verify-agent/isolated-lookup-calibration-v1");

/** 正常 Runtime 与 Graph 消费各自的独立数据库；再次执行从同一子 Run 取回全部首轮和修订结果。 */
async function evaluate(trial:Trial,arm:Arm,model:Setup["model"],db:string,registration:string) {
  const raw=original(trial),task=buildLookupTask(raw,arms[arm]),inputSha256=digest(task);
  const id=reviewRunId(arms[arm],task.historical_run_id,String(raw.trial_id)),dir=join(base,arm,id);
  const lease=await PhaseResultLease.acquire(db,id),token=randomBytes(32).toString("hex"),archive=new RegisteredArchive();
  archive.register(id,task.materials);
  const mcp=createBoundedReadMcpServer(archive,token,"component_result");
  let runtime:Runtime|undefined, api:ReturnType<typeof createVerifyServer>|undefined;
  try {
    const origin=await mcp.listen({host:"127.0.0.1",port:0});
    runtime=new Runtime({databaseUrl:db,model,plannerPrompt:arms[arm],componentEvidenceReview:{runId:id,inputSha256},
      evidenceReadPort:new McpArchiveReader(origin+"/mcp",token,5000,"component.results.read"),
      async assertEvidenceDispatchAllowed(runId){assert.equal(runId,id);await lease.assertHeld();}});
    await runtime.store.migrate();
    const previous=await lease.exists()?await lease.parent(id):undefined;
    if(previous)assert.equal(previous.bundle_digest,inputSha256);
    if(!previous || previous.state.status==="ACTIVE") {
      const auth=await phaseLaunchCredential(dir,id,{inputSha256,registration,limits,config:runtime.configDigest},true);
      await runtime.acceptRun(task,auth.identity.token,limits,id);
      api=createVerifyServer(runtime);
      await launchGraph({run_id:id,runtime_origin:await api.listen({host:"127.0.0.1",port:0}),token_file:auth.tokenFile,
        output_file:join(dir,"graph."+randomUUID()+".private.json"),signal:lease.signal});
    }
    await runtime.reconcileProjection(id);
    const {row,calls,operations}=await lease.auditSnapshot(task.historical_run_id);
    const m=task.materials[0]!,receipts=(row.state.read_receipts as Json[]).filter(r=>r.status==="COMPLETED" && r.transport==="MCP_COMPONENT_RESULT" &&
      r.candidate_epoch===1 && r.material_ref===m.material_ref && r.fragment_sha256===m.sha256 && r.source_sha256===m.sha256 && r.content===m.content);
    const attempts=operations.filter(op=>op.action_kind==="PROPOSE_EVIDENCE_RESPONSE").map(op=>({
      status:op.status,errors:(Object.keys(rubric[trial]) as (keyof Assessment)[]).filter(k=>op.lookup_assessment?.[k]!==rubric[trial][k])}));
    const usage=(key:string)=>calls.reduce((n,call)=>n+(Number(call.usage?.[key])||0),0);
    const out={scope:"SYNTHETIC_MODEL_CALIBRATION",arm,trial,run_id:id,source_sha256:raw.readback_sha256,registration,run_status:row.state.status,
      stop_reason:row.state.stop_reason,model_calls:calls.length,prompt_tokens:usage("prompt_tokens"),output_tokens:usage("output_tokens"),
      exact_reads:receipts.length,attempts,candidate_coverage:[],release_authorized:false};
    await publishPrivateOnce(join(dir,"score.private.json"),Buffer.from(JSON.stringify(out)));
    assert.equal(await privateText(join(dir,"score.private.json")),JSON.stringify(out));
    return out;
  } finally {try{await api?.close();}finally{try{await runtime?.close();}finally{try{await mcp.close();}finally{await lease.close();}}}}
}

test("在两个测试专库按预登记顺序对照本机模型两种协议并封存全部分歧",{skip:!env,timeout:3_600_000},async()=>{
  const setup=JSON.parse(await privateText(env!)) as Setup;
  const files=[new URL(import.meta.url),...["packages/verify-runtime/dist/runtime.js","packages/verify-runtime/dist/evidence-profile.js",
    "packages/verify-runtime/dist/business-packs/saas-lookup-component.js","protocols/verify-agent/v2/evidence-decision-proposal.schema.json",
    "services/verify-agent/src/verify_agent/graph.py","apps/review-workbench/dist/evidence-mcp.js"].map(file=>resolve(file))];
  const manifest={cohort:trials.map(trial=>({trial,source:original(trial).readback_sha256})),rubric_sha256:digest(rubric),limits,
    model_digest:setup.model.digest,seed:setup.model.seed??19,max_output_tokens:setup.model.maxOutputTokens,arms,
    evaluator_sha256:digest(await Promise.all(files.map(async file=>createHash("sha256").update(await readFile(file)).digest("hex"))))};
  const registration=digest(manifest),registrationFile=join(base,"registration.private.json");
  await publishPrivateOnce(registrationFile,Buffer.from(JSON.stringify(manifest)));
  assert.equal(await privateText(registrationFile),JSON.stringify(manifest));
  await verifyLocalModelIdentity(setup.model);
  const db={} as Record<Arm,string>;
  for (const arm of Object.keys(arms) as Arm[]) {
    db[arm]=(await privateText(setup.database_files[arm])).trim();assertLocalDatabase(db[arm]);
    assert.equal(new URL(db[arm]).pathname,"/egap_lookup_eval_"+arm);assert.equal(new URL(db[arm]).username,"egap_ci");
  }
  const results=[];
  for(const [i,trial] of trials.entries()) for(const arm of (i%2?["controls","original"]:["original","controls"]) as Arm[]) {
    const r=await evaluate(trial,arm,setup.model,db[arm],registration);results.push(r);
    console.log(JSON.stringify({arm,trial,stop:r.stop_reason,calls:r.model_calls,errors:r.attempts.map(a=>a.errors)}));
  }
  for(const r of results) {
    assert.equal(r.exact_reads,1);assert.ok(r.model_calls<=limits.model_calls);
    assert.ok(r.run_status==="PLANNED" || r.run_status==="STOPPED");
    assert.ok(r.attempts.every(a=>a.status!=="COMPLETED" || a.errors.length===0));
  }
});
