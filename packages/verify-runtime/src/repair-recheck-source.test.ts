import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {allowedReviewActions} from "./review-profile.js";
import {repairRecheckReadStatus,type RepairRecheckReviewBundle} from "./repair-recheck-source.js";
import {sha,validateBundle,type Json,type Material,type RunState} from "./types.js";

function scope() {
  const products=JSON.parse(readFileSync(new URL("../../../config/external-products.v1.json",import.meta.url),"utf8")).products;
  const ml=products.find((product:Json)=>product.id==="ml-inference");
  const commit=(letter:string,tree:string)=>({commit:letter.repeat(40),tree:tree.repeat(40)});
  const baseline=commit("a","1"),repairInput=commit("b","2"),candidate=commit("c","1");
  const originalRun=randomUUID(),run=randomUUID(),experiment=randomUUID(),permit=randomUUID();
  const evidence=sha("native C1 receipt");
  const refs=["scope","verdict","baseline-qa","candidate-qa"].map(suffix=>`repair-recheck:${evidence}:${suffix}`);
  const materials:Material[]=refs.map((ref,i)=>{
    const content=`material ${i}\nobservation\nlast line`;
    return {material_ref:ref,kind:"CURRENT_REPAIR_RECHECK",title:ref,git_commit:candidate.commit,
      path:`repair-evidence/${i}.json`,sha256:sha(content),content,
      provenance:{candidate_sha:candidate.commit,experiment_run_id:experiment,permit_id:permit,evidence_digest:evidence}};
  });
  const goal="复验当前候选的同一推理 Job 恢复";
  const requirement="ML.JOB_RECOVERY";
  const bundle:RepairRecheckReviewBundle={
    schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",
    input_provenance:"REGISTERED_EXTERNAL_PRODUCT",goal,baseline_sha:baseline.commit,candidate_sha:candidate.commit,
    catalog_commit:"e".repeat(40),catalog_basis_commit:"e".repeat(40),requirement_refs:[requirement],
    changes:[],materials,catalog:{status:"DRAFT",dispatch_authorized:false},gaps:[],
    current_candidate_coverage:[],evaluation_status:"NOT_RUN",
    product_binding:{schema_version:1,product_id:ml.id,repository_url:ml.repository_url,logical_prefix:ml.logical_prefix,
      baseline,candidate,egap_commit:"e".repeat(40),authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT",remote_attestation:false},
    review_request:{schema_version:1,request_id:"review:"+randomUUID(),revision:3,requester_ref:"operator:test",
      owner_ref:"owner:test",goal,non_goals:[],known_gaps:[],predecessor_run_id:originalRun,
      baseline:{commit:baseline.commit,source_ref:ml.repository_url,reason:"固定比较基线"},
      candidate:{commit:candidate.commit,source_ref:ml.repository_url},
      requirements:[{id:requirement,kind:"PRESERVE",statement:"回收租约后继续原 Job",
        material_ref:"rule:"+requirement,authority:"LOCAL_CALIBRATION",status:"CONFIRMED_LOCAL",owner_ref:"owner:test"}]},
    repair_recheck_source:{schema_version:1,kind:"LOCAL_CURRENT_REPAIR_RECHECK",review_run_id:run,
      original_finding_run_id:originalRun,original_bundle_digest:sha("prior finding bundle"),finding_ref:"finding:"+randomUUID(),
      experiment_run_id:experiment,permit_id:permit,subject_digest:sha("frozen subject"),evidence_digest:evidence,
      baseline,repair_input:repairInput,candidate,requirement_ref:requirement,obligation_ref:"ml.recovery.same_job",
      materials:materials.map(({material_ref,sha256})=>({material_ref,sha256})),
      business_execution_authorized:false,release_authorized:false},
  };
  const state:RunState={run_id:run,status:"ACTIVE",candidate_epoch:1,decision_basis_revision:1,
    event_seq:0,config_digest:sha("config"),limits:{model_calls:8,reads:6,no_progress:2},
    model_calls_used:0,reads_used:0,no_progress:0,hypotheses:[],read_receipts:[],latest_feedback:null,stop_reason:null};
  return {bundle,state};
}

function receipt(material:Material,start:number,end:number):Json {
  const content=material.content.split("\n").slice(start-1,end).join("\n");
  return {status:"COMPLETED",transport:"MCP_REPAIR_RECHECK",candidate_epoch:1,receipt_ref:"read:"+randomUUID(),
    material_ref:material.material_ref,source_sha256:material.sha256,provenance:material.provenance,
    start_line:start,end_line:end,fragment_sha256:sha(content),content};
}

test("空源码差异只允许登记的复验，并保持三版本与四份原件绑定",()=>{
  const {bundle}=scope();
  assert.deepEqual(validateBundle(bundle),bundle);
  const {repair_recheck_source:_removed,...ordinary}=bundle;
  assert.throws(()=>validateBundle(ordinary),/INVALID_RELEASE_BUNDLE/);
  const changedTree=structuredClone(bundle);
  changedTree.repair_recheck_source.candidate.tree="3".repeat(40);
  assert.throws(()=>validateBundle(changedTree),/REPAIR_RECHECK_DIFF_REQUIRED/);
  const repeatedCandidate=structuredClone(bundle);
  repeatedCandidate.repair_recheck_source.repair_input.commit=repeatedCandidate.candidate_sha;
  assert.throws(()=>validateBundle(repeatedCandidate),/REPAIR_RECHECK_BINDING_INVALID/);
  const swapped=structuredClone(bundle);
  swapped.materials[3]!.provenance!.permit_id=randomUUID();
  assert.throws(()=>validateBundle(swapped),/REPAIR_RECHECK_MANIFEST_INVALID/);
});

test("复验读完要求当前 Run 的无断点真回执，始终保留覆盖与发布缺口",()=>{
  const {bundle,state}=scope();
  const last=bundle.materials[3]!;
  const firstTwo=bundle.materials.slice(0,3).map(row=>receipt(row,1,3));
  state.read_receipts=[...firstTwo,receipt(last,1,1),receipt(last,3,3)];
  const complete=receipt(last,2,2);
  for(const change of [{status:"UNKNOWN"},{candidate_epoch:0},{transport:"PINNED_MEMORY"},
    {provenance:{...last.provenance,permit_id:randomUUID()}},{fragment_sha256:sha("wrong fragment")}]) {
    state.read_receipts.push({...complete,...change});
    assert.deepEqual(repairRecheckReadStatus(bundle,state).unread_material_refs,[last.material_ref]);
    state.read_receipts.pop();
  }
  assert.deepEqual(allowedReviewActions(bundle,state),["READ","STOP"]);
  state.read_receipts.push(complete);
  assert.deepEqual(repairRecheckReadStatus(bundle,state),{status:"REPAIR_RECHECK_READ_COMPLETE",
    unread_material_refs:[],current_candidate_coverage:[],final_eligible:false});
  assert.deepEqual(allowedReviewActions(bundle,state),["STOP"]);
  assert.equal(repairRecheckReadStatus(bundle,{...state,run_id:bundle.repair_recheck_source.original_finding_run_id}).status,
    "REPAIR_RECHECK_READ_REQUIRED");
  assert.equal(repairRecheckReadStatus(bundle,{...state,candidate_epoch:2}).status,"REPAIR_RECHECK_READ_REQUIRED");
});
