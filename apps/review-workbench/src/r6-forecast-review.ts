import {isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import pg from "pg";
import {digest,buildPostReplayPlanReview,readPhasePreviewSnapshot,projectNativeReplayEvidence,replayCaseProfile,replayCaseScope,
  type Json} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {loadNativeReplayComparison} from "./native-replay-comparison-source.js";
import {buildNativeReplayTask} from "./native-replay-result-review.js";

const sha=/^[a-f0-9]{64}$/,commit=/^[a-f0-9]{40}$/,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const cases=["late_usage","post_claim_usage"] as const;
const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
function check(v:unknown,code:string):asserts v {if(!v)throw new Error(code);}
const keys=(o:Json,expected:string[])=>Object.keys(o).length===expected.length&&expected.every(k=>Object.hasOwn(o,k));
type SourceMode="FROZEN_READBACK"|"LIVE_READBACK";
type ExpectedPlan={run_id:string;bundle_digest:string;baseline_sha:string;candidate_sha:string};
type Settings={schema_version:1;ledger_dsn_file:string;plan:ExpectedPlan;source:{
  mode:SourceMode;file:string;readback_sha256:string;run_id:string;execution_permit_id:string;repair_subject_sha256:string}};
type Observation={case:string;before_reevaluation:boolean|null;after_reevaluation:boolean|null;gaps:string[];receipt_set_sha256:string};
type Side={commit:string;tree:string;trial_id:string;originals_sha256:string;observations:Observation[]};
type Compared="CONFIRMED"|"CONTRADICTED"|"UNOBSERVED"|"VERSION_NOT_TESTED";

function installed(value:unknown):Settings {
  check(record(value)&&keys(value,["schema_version","ledger_dsn_file","plan","source"])&&value.schema_version===1&&
    typeof value.ledger_dsn_file==="string"&&isAbsolute(value.ledger_dsn_file),"FORECAST_CONFIG_INVALID");
  const p=value.plan,s=value.source;
  check(record(p)&&keys(p,["run_id","bundle_digest","baseline_sha","candidate_sha"])&&uuid.test(String(p.run_id))&&
    sha.test(String(p.bundle_digest))&&commit.test(String(p.baseline_sha))&&commit.test(String(p.candidate_sha))&&p.baseline_sha!==p.candidate_sha&&
    record(s)&&keys(s,["mode","file","readback_sha256","run_id","execution_permit_id","repair_subject_sha256"])&&
    (s.mode==="FROZEN_READBACK"||s.mode==="LIVE_READBACK")&&typeof s.file==="string"&&isAbsolute(s.file)&&sha.test(String(s.readback_sha256))&&
    uuid.test(String(s.run_id))&&s.run_id!==p.run_id&&uuid.test(String(s.execution_permit_id))&&sha.test(String(s.repair_subject_sha256)),
    "FORECAST_CONFIG_INVALID");
  return value as unknown as Settings;
}
function compare(expected:boolean,observed:boolean|null,applicable:boolean):Compared {
  if(!applicable)return "VERSION_NOT_TESTED";
  if(observed===null)return "UNOBSERVED";
  return observed===expected?"CONFIRMED":"CONTRADICTED";
}

/**
 * 已重编的计划 + 独立试验原件 → 逐案核验模型预测。相同 C1 可以同时有 B→C1 与 C0→C1 两份计划；
 * 历史 B 的回执只能回答第一份计划的基线问题。任何缺阶段、缺版本都保留，原许可不会转成新计划的许可。
 */
export function compareR6Forecast(review:Json,source:Json,installation:Settings["source"]) {
  const binding=review.binding;
  check(review.status==="POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION"&&record(binding)&&digest(binding)===review.binding_digest&&
    review.execution_authorized===false&&review.release_authorized===false,"FORECAST_PLAN_NOT_REVALIDATED");
  const product=binding.product_binding,plan=binding.plan;
  check(record(plan)&&record(product)&&product.product_id==="evid-support"&&record(product.baseline)&&record(product.candidate)&&
    plan.requirement_ref==="R6"&&plan.observation_field==="original_job_reused"&&plan.main_case==="after_reevaluation"&&
    plan.control_case==="before_reevaluation"&&plan.required_predecessor_stage==="observe.j2"&&record(plan.normative_assertion)&&
    plan.normative_assertion.expected_value==="true"&&["true","false"].includes(String(plan.expected_baseline))&&
    ["true","false"].includes(String(plan.expected_candidate))&&["SAME","DIFFERENT"].includes(String(plan.control_relation)),
    "FORECAST_SCOPE_CHANGED");
  check(source.readback_sha256===installation.readback_sha256&&source.run_id===installation.run_id&&source.run_id!==binding.run_id&&
    source.execution_permit_id===installation.execution_permit_id&&source.repair_subject_sha256===installation.repair_subject_sha256&&
    source.scope===replayCaseScope&&source.execution_permission_now==="REVOKED","FORECAST_ORIGINAL_NOT_BOUND");
  // 复用 Verify Agent 接收原件时的同一套验证，包括逐案重算、双方实验身份及内容摘要。
  const task=buildNativeReplayTask(source,installation.repair_subject_sha256,replayCaseProfile);
  const facts=projectNativeReplayEvidence(source,task);
  check(facts&&record(source.sides)&&record(facts.case_verdicts),"FORECAST_ORIGINAL_NOT_BOUND");
  const sides=source.sides as Record<"baseline"|"candidate",Side>;
  check(binding.candidate_sha===product.candidate.commit&&binding.baseline_sha===product.baseline.commit&&
    sides.candidate.commit===product.candidate.commit&&sides.candidate.tree===product.candidate.tree,"FORECAST_CANDIDATE_CHANGED");
  const paired=sides.baseline.commit===product.baseline.commit;
  check(!paired||sides.baseline.tree===product.baseline.tree,"FORECAST_BASELINE_TREE_CHANGED");
  const fields={baseline:plan.expected_baseline==="true",candidate:plan.expected_candidate==="true",control_relation:String(plan.control_relation)};
  const reports=cases.map((label,i)=>{
    function side(role:"baseline"|"candidate"){
      const recorded=sides[role],row=recorded.observations[i],applicable=role==="candidate"||paired;
      check(row?.case===label&&sha.test(row.receipt_set_sha256),"FORECAST_CASE_RECEIPT_CHANGED");
      return {expected_after:fields[role],observed_before:applicable?row.before_reevaluation:null,observed_after:applicable?row.after_reevaluation:null,
        after_forecast:compare(fields[role],row.after_reevaluation,applicable),gaps:applicable?row.gaps:["matching_baseline_trial"],
        receipt:applicable?{trial_id:recorded.trial_id,originals_sha256:recorded.originals_sha256,receipt_set_sha256:row.receipt_set_sha256}:null};
    }
    const baseline=side("baseline"),candidate=side("candidate");
    const before=candidate.observed_before,after=candidate.observed_after;
    return {case:label,baseline,candidate,control_relation_forecast:before===null||after===null?"UNOBSERVED":
      compare(fields.control_relation==="SAME",before===after,true),
      paired_business_observation:paired?(facts.case_verdicts as Json)[label]:"VERSION_NOT_TESTED"};
  });
  const body={schema_version:1,status:"R6_PLAN_FORECAST_REVIEWED",source_mode:installation.mode,
    plan_run_id:binding.run_id,plan_binding_sha256:review.binding_digest,plan_baseline_sha:binding.baseline_sha,candidate_sha:binding.candidate_sha,
    source_run_id:source.run_id,source_plan_binding_sha256:source.accepted_plan_binding_sha256,source_baseline_sha:sides.baseline.commit,
    source_readback_sha256:installation.readback_sha256,source_execution_permit_id:source.execution_permit_id,
    comparison_scope:paired?"SAME_BASELINE_AND_CANDIDATE":"SAME_CANDIDATE_ONLY",forecasts:fields,cases:reports,
    executed_by_this_plan:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  return {...body,review_sha256:digest(body)};
}

/** 操作员入口。规划使用真实 PG 只读快照。归档模式必须显式指定独立摘要；实时模式没有降级回退。 */
export async function readR6ForecastSources(filename:string) {
  const config=await readPhasePrivateFile(filename,16_384),settings=installed(JSON.parse(config.toString("utf8")));
  const credential=await readPhasePrivateFile(settings.ledger_dsn_file,16_384),dsn=credential.toString("utf8").trim();
  assertLocalDatabase(dsn);
  const db=new pg.Client({connectionString:dsn,connectionTimeoutMillis:3000,statement_timeout:10000});
  let plan:Json;
  await db.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    plan=buildPostReplayPlanReview(await readPhasePreviewSnapshot(db,settings.plan.run_id),settings.plan);
    await db.query("COMMIT");
  } finally {await db.end();}
  const s=settings.source;
  const original:Json=s.mode==="FROZEN_READBACK"?JSON.parse((await readPhasePrivateFile(s.file,65_536)).toString("utf8")):
    await (await loadNativeReplayComparison(s.file,s.readback_sha256)).read();
  const result=compareR6Forecast(plan,original,s);
  check(config.equals(await readPhasePrivateFile(filename,16_384))&&credential.equals(await readPhasePrivateFile(settings.ledger_dsn_file,16_384)),
    "FORECAST_INSTALLATION_CHANGED");
  return {plan,original,comparison:result};
}

/** 常规预测审核只交付本次比较；需要追溯修复输入的安装者可用同一核验入口读取两项绑定来源。 */
export async function reviewR6Forecast(filename:string) {
  return (await readR6ForecastSources(filename)).comparison;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void (async()=>{
    check(process.argv.length===3&&isAbsolute(process.argv[2]!),"ABSOLUTE_FORECAST_CONFIGURATION_REQUIRED");
    process.stdout.write(JSON.stringify(await reviewR6Forecast(process.argv[2]!))+"\n");
  })().catch(error=>{
    const code=error instanceof Error&&/^[A-Z][A-Z0-9_]{2,100}$/.test(error.message)?error.message:"FORECAST_REVIEW_UNAVAILABLE";
    process.stderr.write(code+"\n");process.exitCode=2;
  });
}
