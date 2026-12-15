import {randomUUID} from "node:crypto";
import {evidenceReviewDigest as digest} from "@egap/contracts";

/** 结构化协议夹具，供工作台投影与真实 PostgreSQL 恢复测试共用。 */
export function lookupReceiptFixture(){
  const parent=randomUUID(),c="a".repeat(40),obligation="R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION",cell=(job:string)=>({returned_job:job,new_key_has_no_result:true,changed_fingerprint_conflicts:true});
  const side=(name:string,after:string)=>({side:name,process_status:"OBSERVED",receipt_sha256:digest(name),stages:{original_only:cell("J1"),new_revision_present:cell(after)}});
  const table=(present_jobs:string[])=>({saved_key_job:"J1",saved_operation_job:"J1",outbox_rows:0,present_jobs,row_set_sha256:digest(present_jobs)});
  const body={status:"LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED",scope:"ISOLATED_SYNTHETIC_POSTGRES_COMPONENT",parent_run_id:parent,trial_id:digest("trial"),
    parent_readback_sha256:digest("parent"),repair_subject_sha256:digest("subject"),plan_sha256:digest("plan"),original_result_sha256:digest("result"),baseline_sha:"b".repeat(40),
    candidate_sha:c,requirement_ref:"R6",expected_job:"J1",assertion:{id:obligation,obligation_ref:obligation,operator:"EQUALS",expected_value:"true",observation_field:"original_job_reused",
      authority_scope:"LOCAL_CALIBRATION",coverage_claim:"SCOPED_OBSERVATION_ONLY",policy_digest:digest("p"),source_fragment_sha256:digest("s")},
    full_product_reexecuted:false,business_dispatched:false,release_authorized:false,sides:{baseline:side("baseline","J1"),candidate:side("candidate","J2")},
    storage:{original_only:table(["J1"]),new_revision_present:table(["J1","J2"])}};
  return {...body,readback_sha256:digest(body)};
}
