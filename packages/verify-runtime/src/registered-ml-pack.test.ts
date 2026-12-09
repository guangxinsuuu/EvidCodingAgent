import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bindInstalledExperimentContrast,capabilityContract, planningContractView, planningForBundle, validatePlanningAuthority, verifyCapabilitySource } from "./capability-authority.js";
import { assessCapabilitySelection,investigatedCapabilityImpacts,selectableCapabilityDiffs,selectionOptions } from "./capability-selection.js";
import type { DraftProposal } from "./planning-capability-registry.js";
import { installedBusinessPack, ProjectReviewAdmission } from "./registered-review.js";
import { bindMlLeaseFinding,mlLeasePairMatches,mlLeaseQaOriginal } from "./business-packs/ml-lease-recovery-finding.js";
import {bindMlInvalidImageFinding,mlInvalidImageResultProfile} from "./business-packs/ml-invalid-image-finding.js";
import {bindMlQueueCapacityFinding,mlQueueCapacityPreserved,mlQueueCapacityResultProfile} from "./business-packs/ml-queue-capacity-finding.js";
import { bindMlLeaseSettlementFinding,mlLeaseSettlementPolicyDigest } from "./business-packs/ml-lease-settlement-evidence.js";
import type {PhaseResultTaskBinding} from "./phase-result-source.js";
import { digest, sha, type Json, type Material,type ReleaseBundle,type RunState } from "./types.js";

const rulePath = "registry/packs/ml-inference/lease-recovery.txt";
const contract = JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json",
  import.meta.url), "utf8")) as Json;

/** 独立 Git 装配另有回归。这里只改变一项协议权威或实验参数，隔离选测限制。 */
function fixture() {
  const pack = installedBusinessPack("ml-inference");
  const baseline = "a".repeat(40), candidate = "b".repeat(40);
  const path = String((contract.entrypoint as Json).path);
  const requirement = "ML.JOB_RECOVERY", diff = "diff:queue";
  const rule = readFileSync(new URL("../../../" + rulePath, import.meta.url), "utf8");
  const bundle = {
    product_binding: { product_id: pack.pack_id }, planning_contracts: [contract], baseline_sha: baseline,
    candidate_sha: candidate, catalog_commit: pack.knowledge.revision, requirement_refs: [requirement],
    changes: [{ path, diff_material_ref: diff }], catalog: { requirements: [{ id: requirement, material_ref: "rule:" + requirement }] },
    review_request: { requirements: [{ id: requirement, material_ref: "rule:" + requirement, authority: "LOCAL_CALIBRATION",
      status: "CONFIRMED_LOCAL", kind: "PRESERVE" }], known_gaps: [] },
    materials: [
      { material_ref: "rule:" + requirement, kind: "REGISTERED_RULE_EXCERPT", path: rulePath, git_commit: pack.knowledge.revision,
        sha256: sha(rule), content: rule },
      { material_ref: diff, kind: "UNTRUSTED_DIFF", path, content: "- worker_lease_ms\n+ worker_lease_ms * 60\n" },
    ],
  } as unknown as ReleaseBundle;
  const proposal = {
    requirement_refs: [requirement], evidence_refs: [diff, "rule:" + requirement], payload: { draft: {
      capability_ref: contract.capability_ref, diff_ref: diff, requirement_ref: requirement, changed_fields: ["worker_lease_ms"],
      inputs: [{ name: "case", value: "abandoned_job_recovery" }], control_inputs: [{ name: "case", value: "fresh_job_with_healthy_worker" }],
      observation_field: "accepted_job_completed_by_deadline", expected_value: "true", expected_baseline: "true", expected_candidate: "false",
      phase_stages: contract.stages, operator: "EQUALS", control_relation: "SAME", plan_semantics_version: 2, forecast_relation: "DIFFERENT",
      control_reason: "健康任务经同一 Worker 和模型执行，无须恢复旧租约。",
      change_reason: "过长的空闲时限可能延迟原 Job 的重新领取。",
    } },
  } as unknown as DraftProposal;
  return { bundle, proposal, pack, baseline };
}

test("容量包按准确版本安装。满队列、空队列对照与独立断言都绑定到同一计划",()=>{
  const {bundle,proposal,pack:oldPack}=fixture(),pack=installedBusinessPack("ml-inference","local-queue-capacity.v1");
  const capability=JSON.parse(readFileSync(new URL(
    "../../../protocols/verify-agent/capabilities/ml-queue-capacity-plan.v1.json",import.meta.url),"utf8")) as Json;
  const requirement="ML.QUEUE_CAPACITY",materialRef="rule:"+requirement;
  const path=String((capability.entrypoint as Json).path),rulePath="registry/packs/ml-inference/queue-capacity.txt";
  const content=readFileSync(new URL("../../../"+rulePath,import.meta.url),"utf8");
  const diff="diff:queue";
  Object.assign(bundle,{catalog_commit:pack.knowledge.revision,requirement_refs:[requirement],planning_contracts:[capability],
    changes:[{path,diff_material_ref:diff}],catalog:{requirements:[{id:requirement,material_ref:materialRef}]}});
  Object.assign(bundle.review_request!.requirements[0]!,{id:requirement,material_ref:materialRef});
  Object.assign(bundle.materials[0]!,{material_ref:materialRef,path:rulePath,git_commit:pack.knowledge.revision,content,sha256:sha(content)});
  Object.assign(bundle.materials[1]!,{path,content:"- if depth >= maximum:\n+ if depth > maximum:\n"});
  Object.assign(proposal,{requirement_refs:[requirement],evidence_refs:[diff,materialRef]});
  const draft=proposal.payload.draft;
  Object.assign(draft,{capability_ref:capability.capability_ref,requirement_ref:requirement,changed_fields:["maximum"],
    inputs:[{name:"case",value:"at_configured_capacity"}],control_inputs:[{name:"case",value:"below_configured_capacity"}],
    phase_stages:capability.stages,observation_field:"admission_respects_capacity",
    control_reason:"先提交正常图片并独立读回一个 Job 与流条目",change_reason:"容量等于上限时新的条件有可能继续受理请求"});
  const registry=planningForBundle(bundle);
  validatePlanningAuthority([capability],"ml-inference",pack.knowledge.revision);
  assert.throws(()=>validatePlanningAuthority([capability],"ml-inference",oldPack.knowledge.revision),
    /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  const actual=registry.compile(bundle,proposal);
  assert.equal(actual.status,"BOUND_PLAN");
  assert.equal(actual.dispatch_qualified,false);
  assert.equal(actual.phase_plan?.fixture_digest,digest(capability.fixture));
  assert.equal((actual.phase_plan?.normative_assertion as Json).policy_ref,"ml-queue-capacity-assertions.v1");
  const native=bindMlQueueCapacityFinding(bundle,actual.phase_plan!,{result_profile:mlQueueCapacityResultProfile});
  assert.ok(native);
  const paired={independent_verdict:mlQueueCapacityPreserved,observed_capacity_behavior:{baseline:true,candidate:true}};
  const pass={main:true,control:true},fail={main:false,control:true};
  assert.equal(native.matchesPair(paired,[pass,pass]),true);
  assert.equal(native.matchesPair(paired,[fail,pass]),false);
  assert.equal(native.matchesPair(paired,[pass,{main:true,control:false}]),false);
  assert.equal(native.matchesPair({...paired,observed_capacity_behavior:{baseline:true,candidate:false}},[pass,pass]),false);
  assert.equal(native.matchesPair({independent_verdict:"SCOPED_QUEUE_CAPACITY_REGRESSION",
    observed_capacity_behavior:{baseline:true,candidate:false}},[pass,fail]),true);
  const facts={capacity_preserved:true,first_http_status:202,full_http_status:503};
  const qa={reviewer_ref:native.reviewer,input_digest:"a".repeat(64),facts_digest:digest(facts)};
  const actionId=(i:number)=>"11111111-a1aa-4111-a111-"+String(i).padStart(12,"0");
  const follow={...qa,action_id:actionId(0),output_sha256:digest(qa),observation:{facts},
    source_operations:Object.fromEntries(["ml.prepare","ml.submit.original","ml.witness","ml.submit.control","ml.observe.pair"]
      .map((op,i)=>[op,{action_id:actionId(i+1),source_digest:"b".repeat(64)}]))};
  assert.equal(native.readQa(follow)?.capacity_preserved,true);
  assert.equal(native.readQa({...follow,observation:{facts:{...facts,full_http_status:202}}}),undefined);
  assert.equal(native.readQa({...follow,source_operations:{...follow.source_operations,
    "ml.observe.pair":{action_id:actionId(1),source_digest:"b".repeat(64)}}}),undefined);
  Object.assign(draft,{inputs:[{name:"case",value:"below_configured_capacity"}],
    control_inputs:[{name:"case",value:"at_configured_capacity"}]});
  assert.ok(registry.compile(bundle,proposal).issues.some(issue=>issue.code==="ML_CAPACITY_REQUIRES_FULL_QUEUE_AND_BELOW_LIMIT_CONTROL"));
});

test("同项目版本的三组资产独立，异域能力不能由任务安装", () => {
  const { bundle, pack, baseline } = fixture();
  verifyCapabilitySource("ml-inference");
  validatePlanningAuthority([contract], "ml-inference");
  assert.equal(planningContractView(contract, bundle).capability_ref, "experiment.ml_lease_recovery");
  assert.throws(() => validatePlanningAuthority([contract]), /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  assert.throws(() => validatePlanningAuthority([contract, capabilityContract], "ml-inference"), /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  assert.throws(() => new ProjectReviewAdmission({
    tenant_id: "tenant", project_id: "support", product_id: "evid-support", business_pack: pack,
    repository: { kind: "LOCAL_REGISTERED_GIT", repository_ref: "evid-support" },
    comparison: { basis: "REGISTERED_BASELINE", baseline_commit: baseline },
  }), /REVIEW_PROJECT_PACK_MISMATCH/);
});

test("ML 复用同一阶段编译。规则值、候选预测和真实执行权限各自有来源", () => {
  const { bundle, proposal } = fixture();
  const compile = () => planningForBundle(bundle).compile(bundle, proposal);
  assert.deepEqual(selectableCapabilityDiffs(bundle, contract), ["diff:queue"]);
  const result = compile();
  assert.equal(result.status, "BOUND_PLAN");
  assert.equal((result.phase_plan?.normative_assertion as Json)?.expected_value, "true");
  assert.equal(result.phase_plan?.expected_candidate, "false");
  assert.equal(result.dispatch_qualified, false);

  const { inputs, control_inputs } = proposal.payload.draft;
  Object.assign(proposal.payload.draft, { inputs: control_inputs, control_inputs: inputs });
  assert.ok(compile().issues.some(issue => issue.code === "ML_RECOVERY_REQUIRES_ABANDONED_LEASE"));
  Object.assign(proposal.payload.draft, { inputs, control_inputs });

  const diff = bundle.materials.find(material => material.kind === "UNTRUSTED_DIFF")!;
  const path = "sut/ml-inference/src/inference_service/gateway/app.py";
  diff.path = path;
  bundle.changes[0]!.path = path;
  assert.deepEqual(selectableCapabilityDiffs(bundle, contract), []);
  assert.ok(compile().issues.some(issue => issue.code === "PHASE_CHANGE_OUTSIDE_CAPABILITY_SOURCE"));
});

test("ML 固定主对照由已绑定的验收资产提供，错规则或观察不能给出角色",()=>{
  const {bundle}=fixture(),capability=String(contract.capability_ref),field="accepted_job_completed_by_deadline";
  const roles=bindInstalledExperimentContrast(bundle,capability,"ML.JOB_RECOVERY",field);
  assert.deepEqual(roles,{factor_name:"case",main_case:"abandoned_job_recovery",
    control_case:"fresh_job_with_healthy_worker",policy_ref:"ml-lease-recovery-assertions.v1"});
  assert.equal(bindInstalledExperimentContrast(bundle,capability,"ML.UNKNOWN",field),undefined);
  assert.equal(bindInstalledExperimentContrast(bundle,capability,"ML.JOB_RECOVERY","unknown"),undefined);
  bundle.materials[0]!.content="candidate rewrote its rule";
  assert.equal(bindInstalledExperimentContrast(bundle,capability,"ML.JOB_RECOVERY",field),undefined);
});

test("坏图片验收只绑定 v2 发布的规则，预测失败时仍要求自己的 Job 结清",()=>{
  const {bundle,proposal,pack:legacy}=fixture(),pack=installedBusinessPack("ml-inference","local-advisory.v2");
  const capability=JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/ml-invalid-image-plan.v1.json",
    import.meta.url),"utf8")) as Json;
  const path=String((capability.entrypoint as Json).path),requirement="ML.INVALID_IMAGE";
  const rulePath="registry/packs/ml-inference/invalid-image-settlement.txt",materialRef="rule:"+requirement;
  const rule=readFileSync(new URL("../../../"+rulePath,import.meta.url),"utf8");
  Object.assign(bundle,{catalog_commit:pack.knowledge.revision,planning_contracts:[contract,capability],requirement_refs:[requirement]});
  Object.assign(bundle.review_request!.requirements[0]!,{id:requirement,material_ref:materialRef});
  Object.assign((bundle.catalog.requirements as Json[])[0]!,{id:requirement,material_ref:materialRef});
  Object.assign(bundle.materials[0]!,{path:rulePath,material_ref:materialRef,git_commit:pack.knowledge.revision,sha256:sha(rule),content:rule});
  Object.assign(bundle.changes[0]!,{path});
  Object.assign(bundle.materials[1]!,{path,content:"- JobStatus.FAILED\n+ JobStatus.DONE\n"});
  Object.assign(proposal,{requirement_refs:[requirement],evidence_refs:[materialRef,"diff:queue"]});
  Object.assign(proposal.payload.draft,{requirement_ref:requirement,capability_ref:capability.capability_ref,
    inputs:[{name:"case",value:"accepted_invalid_image"}],control_inputs:[{name:"case",value:"valid_image_after_invalid"}],
    changed_fields:["JobStatus.DONE"],phase_stages:capability.stages,observation_field:"input_handled_and_entry_settled"});
  validatePlanningAuthority(bundle.planning_contracts,"ml-inference",pack.knowledge.revision);
  assert.throws(()=>validatePlanningAuthority(bundle.planning_contracts,"ml-inference",legacy.knowledge.revision),
    /PLANNING_CONTRACT_AUTHORITY_MISMATCH/);
  assert.deepEqual(selectableCapabilityDiffs(bundle,capability),["diff:queue"]);
  const built=planningForBundle(bundle).compile(bundle,proposal);
  assert.equal(built.status,"BOUND_PLAN");
  assert.equal(built.phase_plan?.obligation_ref,"ML.INVALID_IMAGE:FAILED_JOB_AND_HEALTHY_CONTROL");
  assert.equal(built.phase_plan?.expected_value,"true");
  assert.equal(built.phase_plan?.expected_candidate,"false");
  assert.equal(built.dispatch_qualified,false);
  const comparison={result_profile:mlInvalidImageResultProfile,independent_verdict:"SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION"};
  const native=bindMlInvalidImageFinding(bundle,built.phase_plan!,comparison)!;
  assert.equal(native.allowsSettlementWitness,false);
  assert.equal(bindMlLeaseFinding(bundle,built.phase_plan!,comparison),undefined);
  assert.equal(native.matchesPair(comparison,[{main:true,control:true},{main:false,control:true}]),true);
  assert.equal(native.matchesPair(comparison,[{main:true,control:true},{main:false,control:false}]),false);
  const operations=["ml.prepare","ml.submit.original","ml.worker.start","ml.witness","ml.submit.control","ml.observe.pair"];
  const facts={invalid:{http_status:200,elapsed_ms:569},valid:{http_status:200,elapsed_ms:410}};
  const ids=Array.from({length:7},(_,i)=>"11111111-a1aa-4111-a111-"+String(i).padStart(12,"0"));
  const receipt={reviewer_ref:native.reviewer,input_digest:"a".repeat(64),facts_digest:digest(facts)};
  const follow={...receipt,output_sha256:digest(receipt),observation:{facts},action_id:ids[6],
    source_operations:Object.fromEntries(operations.map((key,i)=>[key,{action_id:ids[i],source_digest:"b".repeat(64)}]))};
  assert.ok(native.readQa(follow));
  assert.equal(native.readQa({...follow,observation:{facts:{...facts,invalid:{http_status:200,elapsed_ms:800}}}}),undefined);
  bundle.catalog_commit=legacy.knowledge.revision;
  assert.deepEqual(selectableCapabilityDiffs(bundle,capability),[]);
  assert.equal(planningForBundle(bundle).compile(bundle,proposal).status,"NEEDS_REVISION");
});

test("租约接管提示只用本候选已读语法和 Runner 配置，保留独立判定",()=>{
  const {bundle,proposal}=fixture();
  const diff="diff:queue",window={scope:"Consumer.claim",start_line:34,end_line:55};
  const assign=(arg:string,truncated=false)=>({kind:"ASSIGN",line:41,enclosing:[],expression_truncated:truncated,
    expression:`claimed = r.xautoclaim(QUEUE_KEY, CONSUMER_GROUP, self.name, ${arg}, start_id=self.cursor, count=1)`});
  const material:Material={kind:"STATIC_SOURCE_STRUCTURE",material_ref:"structure:queue",title:"接管分支",
    path:String(bundle.changes[0]!.path),git_commit:bundle.candidate_sha,sha256:"",content:""};
  bundle.changes[0]!.source_structure_material_ref=material.material_ref;
  bundle.materials.push(material);
  const state={candidate_epoch:1,read_receipts:[]} as unknown as RunState;
  const update=(candidate:string,truncated=false)=>{
    const lines=[{schema_version:1},{side:"baseline"},window,assign("settings.worker_lease_ms"),
      {side:"candidate"},{same_baseline_rows:[1,1]},assign(candidate,truncated)];
    material.content=lines.map(row=>JSON.stringify(row)).join("\n");
    material.sha256=sha(material.content);
    state.read_receipts=[{status:"COMPLETED",candidate_epoch:1,receipt_ref:"read:queue",material_ref:material.material_ref,
      source_sha256:material.sha256,fragment_sha256:material.sha256,git_commit:material.git_commit,
      start_line:1,end_line:lines.length,content:material.content}];
    return investigatedCapabilityImpacts(bundle,state,diff);
  };
  const [extended]=update("settings.worker_lease_ms + 60000");
  assert.equal(extended?.capability_ref,contract.capability_ref);
  assert.deepEqual(extended?.baseline,{line:41,expression:"settings.worker_lease_ms",min_idle_ms:750});
  assert.deepEqual(extended?.candidate,{line:41,expression:"settings.worker_lease_ms + 60000",min_idle_ms:60750});
  assert.equal(extended?.fixture_observation_window_ms,15000);
  assert.equal(extended?.candidate_threshold_exceeds_window,true);
  assert.equal(extended?.sets_candidate_forecast,false);
  assert.equal(update("settings.worker_lease_ms * 2")[0]?.candidate_threshold_exceeds_window,false);
  assert.deepEqual(update("settings.worker_lease_ms + jitter()"),[]);
  assert.deepEqual(update("settings.worker_lease_ms - 900"),[]);
  assert.deepEqual(update("settings.worker_lease_ms + 60000",true),[]);
  update("settings.worker_lease_ms + 60000");
  state.read_receipts[0]!.candidate_epoch=0;
  assert.deepEqual(investigatedCapabilityImpacts(bundle,state,diff),[]);
  assert.equal(planningForBundle(bundle).compile(bundle,proposal).dispatch_qualified,false);
});

test("坏图优先观察提示绑定已读异常路径，保留可选的相邻租约实验",()=>{
  const {bundle}=fixture(),pack=installedBusinessPack("ml-inference","local-advisory.v2");
  const capability=JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/ml-invalid-image-plan.v1.json",
    import.meta.url),"utf8")) as Json;
  const path=String((capability.entrypoint as Json).path),diff="diff:queue";
  const call=(line:number,expression:string,branch="EXCEPT_BODY")=>({line,kind:"CHANGED_CALL",expression,expression_truncated:false,
    enclosing:[{line:40,branch}]});
  const functionRow={scope:"run_once",start_line:20,end_line:64};
  const prior=call(45,"owner.update(r, entry_id, key, JobStatus.FAILED.value, 'error', str(exc))");
  const later=call(46,"owner.update(r, entry_id, key, JobStatus.FAILED.value, 'error', type(exc).__name__)");
  const rows=[{schema_version:1},{side:"baseline"},functionRow,prior,{side:"candidate"},{same_baseline_rows:[1,1]},later];
  const content=rows.map(row=>JSON.stringify(row)).join("\n");
  const material:Material={path,kind:"STATIC_SOURCE_STRUCTURE",material_ref:"structure:worker",title:"已装配源码坐标",
    git_commit:bundle.candidate_sha,content,sha256:sha(content)};
  Object.assign(bundle,{catalog_commit:pack.knowledge.revision,planning_contracts:[contract,capability]});
  Object.assign(bundle.changes[0]!,{path,source_structure_material_ref:material.material_ref});
  bundle.materials[1]!.path=path;bundle.materials.push(material);
  const read={status:"COMPLETED",candidate_epoch:1,receipt_ref:"read:worker",source_sha256:material.sha256,
    material_ref:material.material_ref,git_commit:material.git_commit,start_line:1,end_line:rows.length,fragment_sha256:sha(content),content};
  const state={candidate_epoch:1,read_receipts:[]} as unknown as RunState;
  const impacts=()=>investigatedCapabilityImpacts(bundle,state,diff);
  assert.deepEqual(impacts(),[]);
  state.read_receipts=[{...read,candidate_epoch:0}];assert.deepEqual(impacts(),[]);
  const partial=content.split("\n").slice(0,-1).join("\n");
  state.read_receipts=[{...read,end_line:rows.length-1,content:partial,fragment_sha256:sha(partial)}];assert.deepEqual(impacts(),[]);
  state.read_receipts=[read];
  assert.equal(impacts().length,1);
  assert.equal(impacts()[0]!.capability_ref,"experiment.ml_invalid_image_settlement");
  assert.equal(impacts()[0]!.candidate_line,46);
  assert.equal(impacts()[0]!.reachability,"STATIC_SOURCE_SCOPE_ONLY");
  assert.deepEqual(selectableCapabilityDiffs(bundle,contract),[diff]);
  material.content=content.replaceAll("EXCEPT_BODY","TRY_ELSE");
  material.sha256=sha(material.content);
  state.read_receipts=[{...read,content:material.content,source_sha256:material.sha256,fragment_sha256:material.sha256}];
  assert.deepEqual(impacts(),[]);

  const ruleRef="rule:ML.INVALID_IMAGE",pathToRule="registry/packs/ml-inference/invalid-image-settlement.txt";
  const rule=readFileSync(new URL("../../../"+pathToRule,import.meta.url),"utf8");
  bundle.requirement_refs.push("ML.INVALID_IMAGE");
  const originalRequirements=bundle.review_request!.requirements;
  bundle.review_request={...bundle.review_request!,requirements:[...originalRequirements,
    {...originalRequirements[0]!,id:"ML.INVALID_IMAGE",material_ref:ruleRef}]};
  (bundle.catalog.requirements as Json[]).push({id:"ML.INVALID_IMAGE",material_ref:ruleRef});
  bundle.materials.push({kind:"REGISTERED_RULE_EXCERPT",title:"定版坏图片要求",material_ref:ruleRef,path:pathToRule,
    git_commit:bundle.catalog_commit,content:rule,sha256:sha(rule)});
  state.hypotheses=[{id:"H:worker",statement:"核对错误处理结果",status:"OPEN",evidence_refs:[diff]}];
  const rebind=(single:boolean)=>{
    material.content=[rows[0],{side:"baseline",changed_source_lines:single?[45]:[44,45],changes_truncated:false},
      functionRow,prior,{side:"candidate",changed_source_lines:single?[46]:[44,46],changes_truncated:false},
      rows[5],later].map(row=>JSON.stringify(row)).join("\n");
    material.sha256=sha(material.content);
    state.read_receipts=[{...read,content:material.content,source_sha256:material.sha256,fragment_sha256:material.sha256}];
  };
  rebind(true);
  const requirements=["ML.JOB_RECOVERY","ML.INVALID_IMAGE"];
  assert.deepEqual(selectionOptions(bundle,state,["ML.JOB_RECOVERY"]),[]);
  assert.deepEqual(selectionOptions(bundle,state,requirements).map(row=>row.capability_ref),[capability.capability_ref]);
  const leaseProposal={hypothesis_refs:["H:worker"],hypothesis_updates:[],requirement_refs:["ML.JOB_RECOVERY"],evidence_refs:[diff],
    payload:{selection:{capability_ref:contract.capability_ref,requirement_ref:"ML.JOB_RECOVERY",hypothesis_ref:"H:worker",
      diff_ref:diff,observation_field:"accepted_job_completed_by_deadline",changed_fields:["worker_lease_ms"],
      reachability_reason:"Worker 状态更新后还需评估真实租约恢复链路",discrimination_reason:"比较新旧 Worker 领取并结清的观察结果"}}} as unknown as
      Parameters<typeof assessCapabilitySelection>[2];
  assert.ok(assessCapabilitySelection(bundle,state,leaseProposal,requirements,new Set([diff])).issues
    .some(issue=>issue.code==="SELECTION_PRIMARY_SOURCE_OBSERVATION_REQUIRED"));
  rebind(false);
  assert.deepEqual(selectionOptions(bundle,state,requirements).map(row=>row.capability_ref),[contract.capability_ref,capability.capability_ref]);
});

test("ML Finding 绑定原验收身份和主对照角色，拒绝收据重放及对照失败",()=>{
  const {bundle,proposal,pack}=fixture();
  const plan=planningForBundle(bundle).compile(bundle,proposal).phase_plan!;
  const comparison={result_profile:"ml-lease-v1",independent_verdict:"SCOPED_RECOVERY_REGRESSION"};
  const bound=bindMlLeaseFinding(bundle,plan,comparison)!;
  assert.equal(bound.reviewer,pack.acceptance.publisher_ref);
  assert.deepEqual(bound.failedChecks,["same_job_recovery_deadline"]);
  assert.equal(bindMlLeaseFinding(bundle,{...plan,main_case:plan.control_case},comparison),undefined);
  assert.equal(bindMlLeaseFinding(bundle,plan,{...comparison,result_profile:"saas-phase-v1"}),undefined);

  const ids=Array.from({length:8},(_,i)=>"22222222-a2aa-4222-a222-"+String(i).padStart(12,"0"));
  const authority={reviewer_ref:bound.reviewer,input_digest:"1".repeat(64),facts_digest:"2".repeat(64)};
  const operations=["ml.prepare","ml.submit.original","ml.abandon","ml.witness","ml.worker.start","ml.submit.control","ml.observe.pair"];
  const source_operations=Object.fromEntries(operations.map((key,index)=>[key,{action_id:ids[index],source_digest:"3".repeat(64)}]));
  const follow={...authority,action_id:ids[7],output_sha256:digest(authority),source_operations};
  assert.ok(mlLeaseQaOriginal(follow,bound.reviewer));
  assert.equal(mlLeaseQaOriginal({...follow,action_id:ids[0]},bound.reviewer),undefined);
  assert.equal(mlLeaseQaOriginal({...follow,facts_digest:"4".repeat(64)},bound.reviewer),undefined);
  const observed=[{main:true,control:true},{main:false,control:true}];
  assert.ok(mlLeasePairMatches(comparison,observed));
  assert.equal(mlLeasePairMatches(comparison,[observed[0]!,{main:false,control:false}]),false);
  assert.equal(mlLeasePairMatches(comparison,[{main:false,control:true},observed[1]!]),false);
});

test("ML 结清见证只在原配对未定且原条目超过时限时支撑限定反例",()=>{
  const {bundle,proposal}=fixture(),plan=planningForBundle(bundle).compile(bundle,proposal).phase_plan!;
  const source={parent_run_id:"parent",permit_id:"permit",baseline_sha:bundle.baseline_sha,candidate_sha:bundle.candidate_sha,
    plan_binding_digest:"9".repeat(64),evidence_digest:"1".repeat(64)} as PhaseResultTaskBinding;
  const paired={status:"INCOMPLETE_PAIR",independent_verdict:"INCONCLUSIVE"};
  const base={fresh_done:true,fresh_labels:["a","b","c","d","e"],original_job_status:"done",observed_seconds_after_loss:2,
    recovered_same_job:true,original_entry_pending:false,queue_entries_after:0};
  const c={...base,recovered_same_job:false,original_entry_pending:true,queue_entries_after:1,observed_seconds_after_loss:15.01};
  const qa=[{original_ref:"qa:baseline",observation:{facts:base}},{original_ref:"qa:candidate",observation:{facts:c}}];
  const witness={schema_version:1,status:"SCOPED_SETTLEMENT_VIOLATION_SUPPORTED",policy_ref:"ml-lease-settlement-review.v1",
    policy_digest:mlLeaseSettlementPolicyDigest,observation_kind:"ORIGINAL_JOB_DONE_WITH_ORIGINAL_ENTRY_PENDING_AT_DEADLINE",
    obligation_ref:plan.obligation_ref,run_id:source.parent_run_id,permit_id:source.permit_id,baseline_sha:source.baseline_sha,
    candidate_sha:source.candidate_sha,plan_binding_digest:source.plan_binding_digest,original_result_digest:"5".repeat(64),
    original_qa_verdict:paired.independent_verdict,original_qa_refs:{baseline:"qa:baseline",candidate:"qa:candidate"},
    deadline_seconds:15,healthy_controls_agree:true,baseline_settled:true,original_entry_pending_at_candidate_deadline:true,
    failure_attribution:"NOT_ESTABLISHED",full_requirement_verified:false,repair_authorized:false,release_authorized:false,final_eligible:false};
  const evaluate=(body:Json)=>bindMlLeaseSettlementFinding(source,plan,{...body,witness_digest:digest(body)},paired,qa,contract.fixture);
  assert.equal(evaluate(witness)?.original_qa_verdict,"INCONCLUSIVE");
  assert.equal(evaluate({...witness,candidate_sha:"c".repeat(40)}),undefined);
  assert.equal(evaluate({...witness,original_qa_refs:{baseline:"qa:baseline",candidate:"qa:elsewhere"}}),undefined);
  c.observed_seconds_after_loss=14.99;assert.equal(evaluate(witness),undefined);
  c.observed_seconds_after_loss=15.01;c.original_entry_pending=false;assert.equal(evaluate(witness),undefined);
});
