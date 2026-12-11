import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {digest,installedBusinessPack} from "@egap/verify-runtime";
import {advisoryReport} from "./advisory-report.js";
import type {FrozenReviewInputs} from "./review-assembly.js";
import type {RegisteredPullRequestReview} from "./review-store.js";

function fixture() {
  // 使用实际安装合同。固定回执覆盖公开摘要的准入，避免在展示层重新运行模型或候选。
  const contract=JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/commercial-decision.v1.json",
    import.meta.url),"utf8"));
  const baseline="a".repeat(40),candidate="b".repeat(40);
  const review:RegisteredPullRequestReview={run_id:"11111111-1111-4111-8111-111111111111",revision:1,
    pr_key:"11:22:3",scope_sha256:"f".repeat(64),profile_sha256:"e".repeat(64),
    snapshot:{installation_id:"11",repository_id:"22",source_repository_id:"22",pull_request:3,state:"open",draft:false,
      candidate_sha:candidate,target_sha:baseline,target_ref:"refs/heads/main"}};
  const bundle:FrozenReviewInputs["bundle"]={schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",
    input_provenance:"CALIBRATION_SYNTHETIC",goal:"核对已接受的发票计划摘要",baseline_sha:baseline,candidate_sha:candidate,
    catalog_commit:"d".repeat(40),catalog_basis_commit:"e".repeat(40),requirement_refs:["R4"],
    changes:[{path:contract.entrypoint.path,diff_material_ref:"diff:commercial"}],planning_contracts:[contract],
    materials:[],catalog:{},gaps:[],current_candidate_coverage:[],evaluation_status:"NOT_RUN"};
  const inputs:FrozenReviewInputs={bundle,task:{schema_version:2,mode:"ADVISORY_PLANNING",tenant_id:"lab:test",project_id:"evid-support",
    source:{kind:"GITHUB_PULL_REQUEST",installation_id:"11",repository_id:"22",pull_request:3,target_ref:"refs/heads/main",target_commit:baseline},
    request:{id:"review:invoice",revision:1,sha256:"d".repeat(64)},comparison:{basis:"PULL_REQUEST_MERGE_BASE",
      baseline:{commit:baseline,tree:"c".repeat(40)},candidate:{commit:candidate,tree:"d".repeat(40)}},
    business_pack:installedBusinessPack("saas-support","local-advisory.v5"),bundle_sha256:digest(bundle)}};
  const payload={capability_ref:contract.capability_ref,scenario_ref:contract.scenario_ref,
    objective:"PRIVATE_MODEL_OBJECTIVE",check_spec:{stage_ref:contract.stage_ref,binding:{contract_ref:contract.id,fixture_ref:contract.fixture.id},
      inputs:[{name:"commercial_source.invoice_link.native_invoice_kind",value:"PRIVATE_FIXTURE_VALUE"}],
      observations:[{id:"primary",field:"decision.eligibility"}],
      change_relation:{requirement_ref:"R4",diff_ref:"diff:commercial"}}};
  const draft={ref:"plan:original",digest:"c".repeat(64),status:"BOUND_PLAN",
    compiled:{action_kind:"CHECK_INTENT",requirement_refs:["R4"],payload}};
  const accepted={status:"COMPLETED",action_kind:"ACCEPT_PLAN",result:{
    status:"PLAN_ACCEPTED_FOR_REVIEW",draft_ref:draft.ref,draft_digest:draft.digest,experiment_executed:false,compiled_check:structuredClone(payload)}};
  const projection={run_id:review.run_id,status:"PLANNED",stop_reason:"SCOPED_PLAN_ACCEPTED",
    task_identity:{candidate_sha:candidate,registered_review_task_sha256:digest(inputs.task)},
    current_candidate_coverage:[],final_eligibility:{eligible:false},review_cycle:{accepted_plan_ref:draft.ref,draft},operations:[accepted]};
  return {review,inputs,projection,accepted,payload};
}

test("咨询 Check 能说明已接受组件计划的准确观察，业务未运行",()=>{
  const {review,inputs,projection}=fixture();
  const result=advisoryReport(review,inputs,projection);
  assert.match(result.summary,/component check for `R4` observes `decision\.eligibility` with `probe\.commercial_decision`/);
  assert.match(result.summary,/Business verification `NOT_RUN`/);
  assert.doesNotMatch(result.summary,/PRIVATE_MODEL_OBJECTIVE|PRIVATE_FIXTURE_VALUE/);
});

test("接受原件错配或观察未登记时，咨询 Check 只保留任务状态",()=>{
  const valid=fixture();
  valid.accepted.result.draft_digest="0".repeat(64);
  assert.doesNotMatch(advisoryReport(valid.review,valid.inputs,valid.projection).summary,/component check/);
  const unsupported=fixture();
  unsupported.payload.check_spec.observations[0]!.field="decision.private_observation";
  unsupported.accepted.result.compiled_check=structuredClone(unsupported.payload);
  assert.doesNotMatch(advisoryReport(unsupported.review,unsupported.inputs,unsupported.projection).summary,
    /component check|private_observation/);
});
