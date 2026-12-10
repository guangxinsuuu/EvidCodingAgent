import {readFileSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {digest,type Json,type ReleaseBundle,type RunState} from "@egap/verify-runtime/review-inputs";
import {fixture,parentBundle} from "./phase-result-test-fixtures.js";
import {assemblePhaseResultTask,phaseResultRunId} from "./phase-result-task.js";

const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
const installed=(file:string):Json=>JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/"+file,import.meta.url),"utf8"));

/**
 * 协议测试专用：构造完整但合成的 R6 配对观察，不修改旧最小夹具、不执行 SUT。
 * 调用者先改 original 再 assemble，模拟合法来源里可能出现的矛盾/缺项。
 */
export function findingFixture(field="new_job_created",baseline=true,candidate=false) {
  const parent=parentBundle(),policy=installed("assertions/phase-r6.v1.json"),contract=installed("capabilities/phase-review-plan.v2.json");
  parent.review_request={...parent.review_request!,request_id:"review:finding:"+randomUUID(),requirements:[{
    ...parent.review_request!.requirements[0]!,status:"CONFIRMED_LOCAL"}]};
  Object.assign(parent.materials[1]!,{content:policy.source_fragment,sha256:policy.source_fragment_sha256});
  parent.planning_contracts=[contract];
  const f=fixture(digest(parent));
  const grant={...f.grant,review_run_id:phaseResultRunId(f.grant.parent_run_id,f.grant.permit_id)};
  f.registry.register(grant);
  const assertion:Json={...(policy.assertions as Json[]).find(r=>r.observation_field===field)!,policy_ref:policy.id,policy_digest:digest(policy),
    source_material_ref:policy.material_ref,source_fragment_sha256:policy.source_fragment_sha256,authority_scope:policy.authority_scope,
    applies_to_profiles:policy.applies_to_profiles,coverage_claim:"SCOPED_OBSERVATION_ONLY"};
  const plan={baseline_sha:parent.baseline_sha,candidate_sha:parent.candidate_sha,contract_ref:contract.id,contract_digest:digest(contract),
    requirement_ref:"R6",diff_ref:"diff:change",observation_field:field,operator:"EQUALS",expected_value:"true",
    obligation_ref:assertion.id,normative_assertion:assertion,stages:contract.stages,main_case:"late_usage",control_case:"post_claim_usage",
    expected_baseline:"false",expected_candidate:"true"};
  const evidence=f.original.evidence as Json;
  evidence.plan=plan;
  const actual:Json={},assertions:Json={};
  for(const [name,value] of [["baseline",baseline],["candidate",candidate]] as const) {
    const side=(evidence.sides as Json)[name] as Json,follow=(evidence.qa_follow_up as Json)[name] as Json;
    actual[name]={main:value,control:true};
    assertions[name]={expected:"true",satisfied:value,authority:"VERSION_BOUND_RULE_ASSERTION",obligation_ref:assertion.id,complete_requirement_coverage:false};
    side.gaps=[];side.scoped_result=value?"PASS_SCOPED_DETERMINISTIC_CHECKS":"FAIL";
    side.plan_observations={status:"OBSERVED",observation_field:field,actual:actual[name],assertion:assertions[name],
      forecast:{baseline:"false",candidate:"true",qualification:"MODEL_PREDICTIONS_NOT_ACCEPTANCE_CRITERIA"}};
    const names:Record<string,string>={new_job_created:"reevaluation_new_job_and_parent",retry_reused:"ordinary_retries_reuse_original_job",old_context_unchanged:"old_snapshot_immutable"};
    follow.failed_checks=value?[]:[{label:"late_usage",stage:"transition",name:names[field],status:"FAIL",evidence:{actual:value}}];
  }
  evidence.comparison={status:"OBSERVED_PAIR",actual,assertion_results:assertions,forecast_matches:{baseline:false,candidate:false},
    full_requirement_verified:false,failure_attribution:"NOT_ESTABLISHED"};
  return {...f,grant,parent,assemble:()=>assemblePhaseResultTask(parent,grant,f.registry)};
}

/** 把 R6 夹具扩展为具备封存、重试和显式重评回执的合成受理反例。 */
export function saasAdmissionOriginals(f:ReturnType<typeof findingFixture>,parent:ReleaseBundle) {
  const original=structuredClone(f.original),evidence=original.evidence as Json,plan=evidence.plan as Json;
  const policy=installed("assertions/saas-reevaluation-admission.v1.json");
  const main="post_claim_usage",control="late_usage";
  const actual=(evidence.comparison as Json).actual;
  evidence.parent_bundle_digest=digest(parent);
  plan.main_case=main;plan.control_case=control;
  const sides:Json={};
  for(const side of ["baseline","candidate"] as const) {
    const follow=(evidence.qa_follow_up as Json)[side] as Json,failed=side==="candidate";
    const failures=failed?(policy.required_transition_failures as string[]).map(name=>({stage:"transition",name})):[];
    follow.failed_checks=failures.map(check=>({...check,label:main,status:"FAIL"}));
    const observe=(label:string,reused:boolean,checks:typeof failures)=>({case:label,new_fact_sequence_observed:true,
      old_snapshot_preserved:true,reevaluation_read_back_same_snapshot:reused,retry:{returned_original_job:true},
      reevaluation:{returned_original_job:reused,reused_marked:reused,new_job_links_original:!reused},
      source_barrier:{status:"SEALED_BEFORE_REQUEST",expected_events:1,sent_events:1,received_events:1,seal_precedes_request:true},
      sequence_receipts:["observe.j1.1","dispatch","seal","retry","reevaluate"].map(step=>({operation_key:`${label}.${step}`,
        operation_id:sha(`${side}.${label}.${step}`),evidence_refs_digest:sha(step)})),qa_failed_checks:checks});
    sides[side]={candidate_sha:evidence[side+"_sha"],qa_original_ref:follow.original_ref,qa_output_sha256:follow.output_sha256,
      main:observe(main,failed,failures),control:observe(control,false,[])};
  }
  const witness={schema_version:1,status:"SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED",policy_ref:policy.id,
    policy_digest:digest(policy),obligation_ref:plan.obligation_ref,observation_field:plan.observation_field,
    run_id:evidence.run_id,permit_id:evidence.permit_id,baseline_sha:evidence.baseline_sha,candidate_sha:evidence.candidate_sha,
    plan_binding_digest:evidence.plan_binding_digest,original_result_digest:sha("synthetic unscoped original"),sides,actual,
    full_requirement_verified:false,failure_attribution:"NOT_ESTABLISHED",repair_authorized:false,final_eligible:false,release_authorized:false};
  evidence.transition_review={...witness,witness_digest:digest(witness)};
  return original;
}

/** 模拟已验证 READ 的纯门禁输入；PG 集成测试必须经真实 MCP 取得这些回执。 */
export function readFindingState(bundle:ReleaseBundle):RunState {
  const state={run_id:bundle.phase_result_source!.review_run_id,status:"ACTIVE",candidate_epoch:1,decision_basis_revision:1,
    event_seq:0,config_digest:"f".repeat(64),limits:{model_calls:12,reads:8,no_progress:3,plan_repairs:2},model_calls_used:0,reads_used:0,
    no_progress:0,hypotheses:[],read_receipts:[],latest_feedback:null,stop_reason:null,review_planning_mode:"CAPABILITY_FIRST",
    review_cycle:{directions:[],decisions_completed:0,repair_calls_used:0,closure_calls_used:0}} as RunState;
  for(const m of bundle.materials.filter(m=>m.kind==="CURRENT_PHASE_RESULT"||m.kind==="REGISTERED_RULE_EXCERPT")) {
    const lines=m.content.split("\n");
    for(let start=1;start<=lines.length;start+=100) {
      const end=Math.min(start+99,lines.length),content=lines.slice(start-1,end).join("\n");
      state.read_receipts.push({receipt_ref:"read:"+randomUUID(),status:"COMPLETED",candidate_epoch:1,material_ref:m.material_ref,
        source_sha256:m.sha256,...(m.kind==="CURRENT_PHASE_RESULT"?{provenance:m.provenance}:{git_commit:m.git_commit}),
        fragment_sha256:sha(content),content,start_line:start,end_line:end,
        transport:m.kind==="CURRENT_PHASE_RESULT"?"MCP_PHASE_RESULT":"PINNED_MEMORY"});
    }
  }
  return state;
}
