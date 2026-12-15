import {randomUUID} from "node:crypto";
import {digest,replayCaseScope} from "@egap/verify-runtime/review-inputs";
import {reviewRunId} from "./native-replay-run-id.js";

type Stages=readonly [boolean|null,boolean|null];
export interface ForecastVariant {
  seed:string;baseline:readonly [Stages,Stages];candidate:readonly [Stages,Stages];
  verdicts:readonly [string,string];
}
/** 带两个工况和具体阶段的测试原件。unmatched 模拟修复比较要求 C0，而执行只含 B。 */
export function forecastFixture(unmatched=false,variant?:ForecastVariant){
  const hex=(n:string)=>digest(variant?[variant.seed,n]:n),git=(n:string)=>hex(n).slice(0,40);
  const id=(label:string)=>variant?reviewRunId("forecast-test",variant.seed,label):randomUUID();
  const row=(label:string,before:boolean|null,after:boolean|null)=>({case:label,before_reevaluation:before,after_reevaluation:after,
    early_job_role:before===null?null:before?"J1":"J2",observed_job_role:after===null?null:after?"J1":"J2",
    status:after===null?"INCOMPLETE":before&&after?"SCOPED_PRESERVED":"SCOPED_COUNTEREXAMPLE",gaps:after===null?["observe.j2"]:[],
    receipt_set_sha256:digest([label,before,after]),failed_checks:[...(before===false?["early_retry_reuses_original_job"]:[]),
      ...(after===false?["ordinary_retries_reuse_original_job"]:[])]});
  const side=(name:string,observations:ReturnType<typeof row>[])=>({commit:git(name),tree:git(name+"-tree"),trial_id:"r6-replay-"+hex(name).slice(0,24),
    observations,recorded_executor_sha256:hex("runner"),scenario_specs_sha256:hex("cases"),originals_sha256:digest(observations)});
  const b=side("B",[row("late_usage",...(variant?.baseline[0]??[null,null])),row("post_claim_usage",...(variant?.baseline[1]??[true,true]))]);
  const c=side("C1",[row("late_usage",...(variant?.candidate[0]??[true,false])),row("post_claim_usage",...(variant?.candidate[1]??[false,false]))]);
  const previous={commit:git("C0"),tree:git("C0-tree")};
  const raw={schema_version:1,status:"SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS",scope:replayCaseScope,run_id:id("source"),sides:{baseline:b,candidate:c},
    repair_input:previous,repair_subject_sha256:hex("repair"),baseline_sha:b.commit,candidate_sha:c.commit,
    case_verdicts:{late_usage:variant?.verdicts[0]??"INCONCLUSIVE",post_claim_usage:variant?.verdicts[1]??"COUNTEREXAMPLE"},source_approval_sha256:hex("approval"),
    source_finding:"replay-finding:"+hex("finding"),original_comparison_sha256:hex("comparison"),accepted_plan_binding_sha256:hex("previous plan"),
    execution_permit_id:id("permit"),execution_permit_binding_sha256:hex("permit"),execution_permission_now:"REVOKED",
    release_authorized:false,current_candidate_coverage:[],final_eligible:false};
  const source={...raw,readback_sha256:digest(raw)};
  const baseline=unmatched?previous:{commit:b.commit,tree:b.tree};
  const binding={run_id:id("plan"),baseline_sha:baseline.commit,candidate_sha:c.commit,
    product_binding:{product_id:"evid-support",baseline,candidate:{tree:c.tree,commit:c.commit}},
    plan:{requirement_ref:"R6",main_case:"after_reevaluation",control_case:"before_reevaluation",observation_field:"original_job_reused",
      required_predecessor_stage:"observe.j2",normative_assertion:{expected_value:"true"},expected_baseline:"false",expected_candidate:"true",control_relation:"SAME"}};
  const review={status:"POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION",binding_digest:digest(binding),binding,execution_authorized:false,release_authorized:false};
  const installation={mode:"FROZEN_READBACK" as const,file:"/installation/archive",run_id:raw.run_id,execution_permit_id:raw.execution_permit_id,
    readback_sha256:source.readback_sha256,repair_subject_sha256:raw.repair_subject_sha256};
  return {review,source,installation};
}
