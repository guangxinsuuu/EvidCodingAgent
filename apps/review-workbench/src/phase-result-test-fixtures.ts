import {createHash,randomUUID} from "node:crypto";
import type {ReleaseBundle} from "@egap/verify-runtime/review-inputs";
import {RegisteredPhaseResults,type PhaseResultGrant,type FreshPhaseResultPort} from "./phase-result-mcp.js";
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");

/** 合成配对用于权限/协议测试；没有执行业务，也不能当作模型能力或候选 PASS。 */
export function fixture(parentDigest="a".repeat(64)) {
  const grant:PhaseResultGrant={review_run_id:randomUUID(),parent_run_id:randomUUID(),permit_id:randomUUID(),
    config_file:"/private/phase-fixture.json",baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
    plan_binding_digest:"c".repeat(64),permit_binding_digest:"d".repeat(64),evidence_digest:"e".repeat(64),parent_bundle_digest:parentDigest};
  const side=(name:"baseline"|"candidate")=>({schema_version:1,status:"INDEPENDENT_PHASE_RESULT",run_id:grant.parent_run_id,
    permit_id:grant.permit_id,side:name,candidate_sha:grant[name==="baseline"?"baseline_sha":"candidate_sha"],
    plan_binding_digest:grant.plan_binding_digest,qa_binding_digest:"f".repeat(64),
    qa_receipt:{attempt_id:(name==="baseline"?"1":"2").repeat(32),output_sha256:(name==="baseline"?"3":"4").repeat(64)},
    scoped_result:name==="baseline"?"PASS_SCOPED_DETERMINISTIC_CHECKS":"FAIL",semantic_quality_status:"NOT_FULLY_EVALUATED",
    business_reexecuted:false,agent_coverage_updated:false,final_eligible:false,release_authorized:false});
  const followUp=(name:"baseline"|"candidate")=>({original_ref:"qa:"+side(name).qa_receipt.attempt_id,
    output_sha256:side(name).qa_receipt.output_sha256,findings:[{status:"REVIEW_REQUIRED",code:"SEMANTIC_REVIEW"}],
    failed_checks:name==="baseline"?[]:[{code:"NEW_JOB_REQUIRED"}],incomplete_cases:[]});
  const original={status:"PHASE_RESULT_HANDOFF_READY",evidence_digest:grant.evidence_digest,
    original_qa_receipts_revalidated:true,source_access:"REAUTHORIZED_FOR_THIS_READ_ONLY",fresh_business_execution:false,
    execution_permission_current_status:"REVOKED",evidence:{schema_version:1,kind:"PAIRED_PHASE_OBSERVATIONS",
      authority:"LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",run_id:grant.parent_run_id,permit_id:grant.permit_id,
      parent_bundle_digest:grant.parent_bundle_digest,
      baseline_sha:grant.baseline_sha,candidate_sha:grant.candidate_sha,plan_binding_digest:grant.plan_binding_digest,
      permit_binding_digest:grant.permit_binding_digest,qa_binding_digest:"f".repeat(64),
      business_reexecuted:false,agent_coverage_updated:false,final_eligible:false,release_authorized:false,
      comparison:{status:"OBSERVED_PAIR",forecast_matches:{baseline:true,candidate:true},full_requirement_verified:false},
      plan:{observation_field:"new_job_created"},sides:{baseline:side("baseline"),candidate:side("candidate")},
      qa_follow_up:{baseline:followUp("baseline"),candidate:followUp("candidate")}}};
  let reads=0,denied=false;
  const port:FreshPhaseResultPort={async readFresh(){reads++;if(denied)throw new Error("SOURCE_ACCESS_DENIED");return structuredClone(original);}};
  const registry=new RegisteredPhaseResults(port);registry.register(grant);
  return {grant,original,port,registry,reads:()=>reads,deny:()=>{denied=true;}};
}

/** 最小合成父任务：只测新任务身份与规则保留，不伪造一次真实 ACCEPT_PLAN。 */
export function parentBundle():ReleaseBundle {
  const goal="测试输入快照变化",rule="新事实需要重新评估";
  return {schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",input_provenance:"CALIBRATION_SYNTHETIC",
    goal,baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),catalog_commit:"c".repeat(40),catalog_basis_commit:"d".repeat(40),
    requirement_refs:["R6"],changes:[{path:"source.py",diff_material_ref:"diff:change"}],materials:[
      {material_ref:"diff:change",kind:"UNTRUSTED_DIFF",title:"实际语法变化夹具",git_commit:"b".repeat(40),path:"source.py",
        content:"- prior_condition\n+ changed_condition",sha256:sha("- prior_condition\n+ changed_condition")},
      {material_ref:"rule:R6",kind:"REGISTERED_RULE_EXCERPT",title:"规则",git_commit:"c".repeat(40),path:"rules.txt",sha256:sha(rule),content:rule}],
    catalog:{status:"DRAFT",dispatch_authorized:false,requirements:[{id:"R6",material_ref:"rule:R6"}]},gaps:[],
    current_candidate_coverage:[],evaluation_status:"NOT_RUN",review_request:{schema_version:1,request_id:"review:parent",revision:1,
      requester_ref:"lab:operator",owner_ref:"lab:qa",goal,non_goals:[],baseline:{commit:"a".repeat(40),reason:"本地基线",source_ref:"git:baseline"},
      candidate:{commit:"b".repeat(40),source_ref:"git:candidate"},requirements:[{id:"R6",kind:"PRESERVE",statement:rule,
        material_ref:"rule:R6",authority:"LOCAL_CALIBRATION",status:"PENDING",owner_ref:"lab:qa"}],known_gaps:[],predecessor_run_id:null}};
}
