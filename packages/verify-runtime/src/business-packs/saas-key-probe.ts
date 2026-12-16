import {keyProbeKind,parseComponentEvidenceReviewInput,type ComponentEvidenceReviewInput} from "@egap/contracts";
import {digest,requireThat,sha,type Json,type RunState} from "../types.js";

export const keyProbeProfile="R6_MATCHED_KEY_PROBE_INTAKE_V1";
export const keyStages=["ORIGINAL_ONLY","SAME_TICKET_REEVALUATED","OTHER_TICKET_REEVALUATED"] as const;
export const keyInputs=["ORIGINAL_KEY","DUPLICATE_INPUT_ALIAS","ABSENT_KEY","CONFLICTING_FINGERPRINT"] as const;
export const keyExpected=["J1","J1","NO_ROW","CONFLICT"] as const;
const jobs=["J1","J2","OTHER_J1","OTHER_J2","NO_ROW","CONFLICT"];
const git=/^[a-f0-9]{40}$/,hash=/^[a-f0-9]{64}$/,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const obj=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const matches=(v:unknown,re:RegExp):v is string=>typeof v==="string"&&re.test(v);
const keys=(v:Json,names:string[])=>Object.keys(v).length===names.length&&names.every(k=>Object.hasOwn(v,k));
function check(ok:unknown):asserts ok{requireThat(ok,"MATCHED_KEY_PROBE_INVALID",400);}

/** 检查 3 个状态 × 2 个产品版本 × 4 个输入的完整坐标。只把当前工况和该次方法调用给出的事实交给 Graph。 */
export function keyProbeFacts(raw:Json) {
  const {material_sha256,...d}=raw;
  check(keys(d,["kind","scope","prior_plan_run","prior_intake_run","prior_read_ref","history_sha256","accepted_binding_sha256","plan_sha256","result_sha256",
    "baseline","candidate","postgres_version_num","rows","rollback_confirmed","full_service_dispatched","current_candidate_coverage","final_eligible","release_authorized"])&&
    d.kind===keyProbeKind&&d.scope==="PRODUCT_METHOD_AND_POSTGRES_ONLY"&&matches(material_sha256,hash)&&digest(d)===material_sha256&&
    matches(d.prior_plan_run,uuid)&&matches(d.prior_intake_run,uuid)&&d.prior_plan_run!==d.prior_intake_run&&typeof d.prior_read_ref==="string"&&
    d.prior_read_ref.startsWith("read:")&&matches(d.prior_read_ref.slice(5),uuid)&&
    [d.history_sha256,d.accepted_binding_sha256,d.plan_sha256,d.result_sha256].every(x=>matches(x,hash))&&
    typeof d.postgres_version_num==="string"&&/^[0-9]{6}$/.test(d.postgres_version_num)&&
    d.rollback_confirmed===true&&d.full_service_dispatched===false&&Array.isArray(d.current_candidate_coverage)&&d.current_candidate_coverage.length===0&&
    d.final_eligible===false&&d.release_authorized===false&&obj(d.baseline)&&obj(d.candidate)&&Array.isArray(d.rows)&&d.rows.length===24);
  for(const side of [d.baseline,d.candidate])check(keys(side,["commit","tree","method_sha256"])&&matches(side.commit,git)&&matches(side.tree,git)&&matches(side.method_sha256,hash));
  check(d.baseline.commit!==d.candidate.commit&&d.baseline.method_sha256!==d.candidate.method_sha256);
  const stages=new Map<string,string>(),witnesses=new Set<string>();
  const rows=d.rows.map((row:unknown,n:number)=>{
    const stage=keyStages[Math.floor(n/8)]!,side=n%8<4?"baseline":"candidate",input=keyInputs[n%4]!;
    check(obj(row)&&keys(row,["stage","side","input","expected","observed","fixture_sha256","row_sha256","lookup_rows"])&&
      row.stage===stage&&row.side===side&&row.input===input&&row.expected===keyExpected[n%4]&&typeof row.observed==="string"&&jobs.includes(row.observed)&&
      matches(row.fixture_sha256,hash)&&matches(row.row_sha256,hash)&&Array.isArray(row.lookup_rows)&&row.lookup_rows.length===(n%4<2?2:1)&&
      row.lookup_rows[0]===(n%4===2?0:1)&&row.lookup_rows.every(x=>x===0||x===1)&&
      (!stages.has(stage)||stages.get(stage)===row.fixture_sha256)&&!witnesses.has(row.row_sha256));
    stages.set(stage,row.fixture_sha256);witnesses.add(row.row_sha256);
    return {stage,side,input,expected:String(row.expected),observed:row.observed,row_sha256:row.row_sha256,lookup_rows:row.lookup_rows as number[],matched:row.expected===row.observed};
  });
  check(new Set(stages.values()).size===3);
  return {material_sha256,plan_sha256:String(d.plan_sha256),result_sha256:String(d.result_sha256),prior_plan_run:d.prior_plan_run,prior_intake_run:d.prior_intake_run,
    prior_read_ref:d.prior_read_ref,history_sha256:String(d.history_sha256),accepted_binding_sha256:String(d.accepted_binding_sha256),
    baseline_sha:String(d.baseline.commit),candidate_sha:String(d.candidate.commit),rows,method_calls:rows.length,product_selects:rows.reduce((n,r)=>n+r.lookup_rows.length,0),
    matched_controls:rows.filter(r=>["ABSENT_KEY","CONFLICTING_FINGERPRINT"].includes(r.input)&&r.matched).length,
    scoped_counterexamples:rows.filter(r=>!r.matched),full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
}

/** 只读实验原件的子任务。存储原材料与传输指纹分开，结果不借用历史调查的回执。 */
export function buildKeyProbeTask(raw:Json):ComponentEvidenceReviewInput{
  const f=keyProbeFacts(raw),ref="key-probe:"+f.result_sha256,content=JSON.stringify(raw),bytes=sha(content);
  const target={tenant_id:"egap-local-key-probe",historical_run_id:f.prior_plan_run,experiment_id:"probe-"+f.plan_sha256.slice(0,32),
    accepted_binding_sha256:f.accepted_binding_sha256,subject_sha256:f.plan_sha256,evidence_sha256:f.result_sha256};
  const request=digest({target,bytes});
  return parseComponentEvidenceReviewInput({schema_version:2,task_mode:"EVIDENCE_REVIEW",scope:"LOCAL_COMPONENT_OBSERVATION",tenant_id:target.tenant_id,
    candidate_sha:f.candidate_sha,historical_run_id:f.prior_plan_run,request_id:"probe:"+request,request_spec_revision:1,request_spec_sha256:request,
    case_id:target.experiment_id,case_scope_revision:1,task_id:"probe:"+request,obligation_id:"R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION",
    source_bundle_id:f.prior_plan_run,source_bundle_sha256:f.result_sha256,goal:"核对同一输入下 C0/C1 原键、备用键和负对照的真实方法返回。",
    reviewed_policy:{policy_id:keyProbeProfile,policy_version:"1",sha256:sha(keyProbeProfile)},authorized_manifest:{manifest_id:ref,manifest_version:"1",sha256:f.result_sha256},
    request_items:[{item_id:"read-matched-key-methods",kind:keyProbeKind,target,required:true,acceptance_criteria:["按实际阶段及指纹复核 24 次方法调用。"]}],
    materials:[{material_ref:ref,kind:keyProbeKind,title:"C0/C1 同输入查找方法原件",content,sha256:bytes,
      provenance:{...target,candidate_sha:f.candidate_sha,source_ref:ref,source_sha256:bytes}}]});
}
export function observedKeyProbe(bundle:ComponentEvidenceReviewInput,state:RunState){
  if(bundle.reviewed_policy.policy_id!==keyProbeProfile||bundle.materials.length!==1||state.read_receipts.length!==1)return;
  const material=bundle.materials[0]!,r=state.read_receipts[0]!;
  if(r.status!=="COMPLETED"||r.transport!=="MCP_KEY_PROBE"||r.material_ref!==material.material_ref||r.candidate_epoch!==state.candidate_epoch||
    r.start_line!==1||r.end_line!==1||r.source_sha256!==material.sha256||r.fragment_sha256!==material.sha256||r.content!==material.content||
    r.proves_scoped_execution_observations!==true||r.proves_current_business_behavior!==false||typeof r.receipt_ref!=="string"||
    !r.receipt_ref.startsWith("read:")||!matches(r.receipt_ref.slice(5),uuid))return;
  const raw=JSON.parse(material.content);check(digest(buildKeyProbeTask(raw))===digest(bundle));
  return {receipt_ref:r.receipt_ref,...keyProbeFacts(raw)};
}
