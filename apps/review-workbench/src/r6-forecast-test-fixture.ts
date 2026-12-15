import {randomUUID} from "node:crypto";
import {digest,replayCaseScope} from "@egap/verify-runtime/review-inputs";

const hex=(n:string)=>digest(n),git=(n:string)=>hex(n).slice(0,40);
/** 带两个工况和具体阶段的测试原件。unmatched 模拟修复比较要求 C0，而执行只含 B。 */
export function forecastFixture(unmatched=false){
  const row=(label:string,before:boolean|null,after:boolean|null)=>({case:label,before_reevaluation:before,after_reevaluation:after,
    early_job_role:before===null?null:before?"J1":"J2",observed_job_role:after===null?null:after?"J1":"J2",
    status:after===null?"INCOMPLETE":before&&after?"SCOPED_PRESERVED":"SCOPED_COUNTEREXAMPLE",gaps:after===null?["observe.j2"]:[],
    receipt_set_sha256:digest([label,before,after]),failed_checks:[...(before===false?["early_retry_reuses_original_job"]:[]),
      ...(after===false?["ordinary_retries_reuse_original_job"]:[])]});
  const side=(name:string,observations:ReturnType<typeof row>[])=>({commit:git(name),tree:git(name+"-tree"),trial_id:"r6-replay-"+hex(name).slice(0,24),
    observations,recorded_executor_sha256:hex("runner"),scenario_specs_sha256:hex("cases"),originals_sha256:digest(observations)});
  const b=side("B",[row("late_usage",null,null),row("post_claim_usage",true,true)]);
  const c=side("C1",[row("late_usage",true,false),row("post_claim_usage",false,false)]);
  const previous={commit:git("C0"),tree:git("C0-tree")};
  const raw={schema_version:1,status:"SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS",scope:replayCaseScope,run_id:randomUUID(),sides:{baseline:b,candidate:c},
    repair_input:previous,repair_subject_sha256:hex("repair"),baseline_sha:b.commit,candidate_sha:c.commit,
    case_verdicts:{late_usage:"INCONCLUSIVE",post_claim_usage:"COUNTEREXAMPLE"},source_approval_sha256:hex("approval"),
    source_finding:"replay-finding:"+hex("finding"),original_comparison_sha256:hex("comparison"),accepted_plan_binding_sha256:hex("previous plan"),
    execution_permit_id:randomUUID(),execution_permit_binding_sha256:hex("permit"),execution_permission_now:"REVOKED",
    release_authorized:false,current_candidate_coverage:[],final_eligible:false};
  const source={...raw,readback_sha256:digest(raw)};
  const baseline=unmatched?previous:{commit:b.commit,tree:b.tree};
  const binding={run_id:randomUUID(),baseline_sha:baseline.commit,candidate_sha:c.commit,
    product_binding:{product_id:"evid-support",baseline,candidate:{tree:c.tree,commit:c.commit}},
    plan:{requirement_ref:"R6",main_case:"after_reevaluation",control_case:"before_reevaluation",observation_field:"original_job_reused",
      required_predecessor_stage:"observe.j2",normative_assertion:{expected_value:"true"},expected_baseline:"false",expected_candidate:"true",control_relation:"SAME"}};
  const review={status:"POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION",binding_digest:digest(binding),binding,execution_authorized:false,release_authorized:false};
  const installation={mode:"FROZEN_READBACK" as const,file:"/installation/archive",run_id:raw.run_id,execution_permit_id:raw.execution_permit_id,
    readback_sha256:source.readback_sha256,repair_subject_sha256:raw.repair_subject_sha256};
  return {review,source,installation};
}
