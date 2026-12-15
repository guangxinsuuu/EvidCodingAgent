import {baselineHistoryKind,parseForecastReviewInput,type ForecastReviewInput} from "@egap/contracts";
import {digest,requireThat,sha,type Json,type RunState} from "../types.js";

/** 独立的只读取证身份。历史模型 Run 保留它实际读过的材料与花费。 */
export const baselineHistoryProfile="R6_BASELINE_HISTORY_INTAKE_V1";
const git=/^[a-f0-9]{40}$/,hash=/^[a-f0-9]{64}$/,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const trial=/^r6-replay-[a-f0-9]{24}$/,date=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const labels=["late_usage","post_claim_usage"];
const inputs=new Set(["period_start","tenant_id","claim_offset_seconds","contract_kind","lifecycle","payment","payment_currency",
  "usage_events","distractor_units","send_during_prepare","OTHER_INPUT_FIELDS"]);
const obj=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const matches=(v:unknown,r:RegExp):v is string=>typeof v==="string"&&r.test(v);
const valid=(b:unknown)=>requireThat(b,"BASELINE_HISTORY_INPUT_INVALID",400);
const keys=(o:Json,names:string[])=>Object.keys(o).length===names.length&&names.every(k=>Object.hasOwn(o,k));
function version(v:unknown):v is Json{
  return obj(v)&&keys(v,["commit","tree","run_id","trial_id","permit_id","readback_sha256","scenario_sha256","executor_sha256"])&&
    matches(v.commit,git)&&matches(v.tree,git)&&matches(v.run_id,uuid)&&matches(v.trial_id,trial)&&matches(v.permit_id,uuid)&&
    [v.readback_sha256,v.scenario_sha256,v.executor_sha256].every(h=>matches(h,hash));
}

/** Runtime 从受信装配器收到单份有摘要的历史对照。逐字段验证，禁止扩张成配对通过或放入自由文本。 */
export function baselineHistoryFacts(raw:Json) {
  const {history_sha256:fingerprint,...body}=raw,b=body.requested_baseline,c=body.repair_candidate;
  valid(keys(body,["schema_version","kind","scope","plan_run_id","plan_binding_sha256","forecast_review_sha256","requested_baseline","repair_candidate",
    "same_executor","identical_scenarios","rows","requested_pair_executed","current_candidate_coverage","final_eligible","execution_authorized","release_authorized"]));
  requireThat(body.schema_version===1&&body.kind===baselineHistoryKind&&body.scope==="SEPARATE_NATIVE_RUNS"&&matches(fingerprint,hash)&&digest(body)===fingerprint&&
    matches(body.plan_run_id,uuid)&&matches(body.plan_binding_sha256,hash)&&matches(body.forecast_review_sha256,hash)&&version(b)&&version(c)&&
    b.commit!==c.commit&&b.run_id!==c.run_id&&b.trial_id!==c.trial_id&&b.permit_id!==c.permit_id&&b.readback_sha256!==c.readback_sha256&&
    ![b.run_id,c.run_id].includes(body.plan_run_id)&&body.same_executor===(b.executor_sha256===c.executor_sha256)&&
    body.identical_scenarios===(b.scenario_sha256===c.scenario_sha256)&&body.requested_pair_executed===false&&
    Array.isArray(body.current_candidate_coverage)&&!body.current_candidate_coverage.length&&body.final_eligible===false&&
    body.execution_authorized===false&&body.release_authorized===false&&Array.isArray(body.rows)&&body.rows.length===2,"BASELINE_HISTORY_INPUT_INVALID",400);
  const ops=new Set<string>();
  const rows=body.rows.map((row:unknown,i:number)=>{
    requireThat(obj(row)&&keys(row,["case","changed_input_fields","prior_period_start","repair_period_start","prior_baseline","repair_candidate"])&&
      row.case===labels[i]&&matches(row.prior_period_start,date)&&matches(row.repair_period_start,date)&&
      Array.isArray(row.changed_input_fields)&&row.changed_input_fields.every(s=>typeof s==="string"&&inputs.has(s))&&
      new Set(row.changed_input_fields).size===row.changed_input_fields.length&&
      row.changed_input_fields.includes("period_start")===(row.prior_period_start!==row.repair_period_start),"BASELINE_HISTORY_INPUT_INVALID",400);
    const prior=row.prior_baseline,repair=row.repair_candidate;
    requireThat(obj(prior)&&obj(repair)&&keys(prior,["before","after","early_operation_ref","late_operation_ref","early_receipt_sha256","late_receipt_sha256"])&&
      keys(repair,["before","after","receipt_set_sha256"])&&typeof prior.before==="boolean"&&typeof prior.after==="boolean"&&
      matches(prior.early_operation_ref,hash)&&matches(prior.late_operation_ref,hash)&&matches(prior.early_receipt_sha256,hash)&&
      matches(prior.late_receipt_sha256,hash)&&matches(repair.receipt_set_sha256,hash)&&
      [repair.before,repair.after].every(v=>v===null||typeof v==="boolean"),"BASELINE_HISTORY_INPUT_INVALID",400);
    ops.add(prior.early_operation_ref);ops.add(prior.late_operation_ref);
    return {case:String(row.case),changed_input_fields:row.changed_input_fields as string[],prior_period_start:row.prior_period_start,
      repair_period_start:row.repair_period_start,prior_before:prior.before,prior_after:prior.after,
      repair_before:repair.before as boolean|null,repair_after:repair.after as boolean|null};
  });
  valid(ops.size===4&&body.identical_scenarios===rows.every(r=>r.changed_input_fields.length===0));
  return {history_sha256:fingerprint,plan_run_id:body.plan_run_id,plan_binding_sha256:body.plan_binding_sha256,
    requested_baseline_sha:String(b.commit),candidate_sha:String(c.commit),historical_run_id:String(b.run_id),repair_run_id:String(c.run_id),
    prior_readback_sha256:String(b.readback_sha256),repair_readback_sha256:String(c.readback_sha256),forecast_review_sha256:body.forecast_review_sha256,
    same_executor:body.same_executor,identical_scenarios:body.identical_scenarios,rows,requested_pair_executed:false,current_candidate_coverage:[],
    final_eligible:false,execution_authorized:false,release_authorized:false};
}

export function buildBaselineHistoryTask(raw:Json):ForecastReviewInput {
  const f=baselineHistoryFacts(raw),ref="baseline-history:"+f.history_sha256,content=JSON.stringify(raw),bytes=sha(content);
  const target={tenant_id:"egap-local-forecast",historical_run_id:f.plan_run_id,experiment_id:"history-"+f.history_sha256.slice(0,32),
    accepted_binding_sha256:f.plan_binding_sha256,subject_sha256:f.forecast_review_sha256,evidence_sha256:f.history_sha256};
  const items=[{item_id:"read-requested-baseline-history",kind:baselineHistoryKind,target,required:true,acceptance_criteria:["核对两次实验的版本、阶段及输入差异。"]}];
  const request=digest({target,bytes});
  return parseForecastReviewInput({schema_version:2,task_mode:"EVIDENCE_REVIEW",scope:"LOCAL_PLAN_FORECAST_REVIEW",tenant_id:target.tenant_id,
    candidate_sha:f.candidate_sha,historical_run_id:f.plan_run_id,request_id:"history:"+request,request_spec_revision:1,request_spec_sha256:request,
    case_id:target.experiment_id,case_scope_revision:1,task_id:"history:"+request,obligation_id:"R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION",
    source_bundle_id:f.plan_run_id,source_bundle_sha256:f.history_sha256,goal:"补充指定历史基线的观察，保留当前成对复验义务。",
    reviewed_policy:{policy_id:baselineHistoryProfile,policy_version:"1",sha256:sha(baselineHistoryProfile)},
    authorized_manifest:{manifest_id:ref,manifest_version:"1",sha256:f.history_sha256},request_items:items,materials:[{
      material_ref:ref,kind:baselineHistoryKind,title:"C0 的原请求重放与修复试验的输入差异",content,sha256:bytes,
      provenance:{...target,candidate_sha:f.candidate_sha,source_ref:ref,source_sha256:bytes}}]});
}

/** 取得同一操作的完整 MCP 回执后才让主图看到逐案对照。读过历史原件不改变新计划的覆盖。 */
export function observedBaselineHistory(bundle:ForecastReviewInput,state:RunState) {
  if(bundle.reviewed_policy.policy_id!==baselineHistoryProfile||bundle.materials.length!==1)return;
  const m=bundle.materials[0]!,receipt=state.read_receipts[0];
  if(state.read_receipts.length!==1||!receipt||receipt.status!=="COMPLETED"||receipt.transport!=="MCP_BASELINE_HISTORY"||
    receipt.material_ref!==m.material_ref||receipt.candidate_epoch!==state.candidate_epoch||receipt.start_line!==1||receipt.end_line!==1||
    receipt.source_sha256!==m.sha256||receipt.fragment_sha256!==m.sha256||receipt.content!==m.content||
    receipt.proves_scoped_execution_observations!==false||typeof receipt.receipt_ref!=="string"||!matches(receipt.receipt_ref.slice(5),uuid)||
    !receipt.receipt_ref.startsWith("read:"))return;
  const raw=JSON.parse(m.content) as Json;
  valid(digest(buildBaselineHistoryTask(raw))===digest(bundle));
  return {receipt_ref:receipt.receipt_ref,...baselineHistoryFacts(raw)};
}
