import {readFileSync} from "node:fs";
import {bindInstalledAssertion,planningForBundle} from "../capability-authority.js";
import {installedBusinessPack} from "../registered-review.js";
import type {PhaseResultTaskBinding} from "../phase-result-source.js";
import {digest,type Json,type ReleaseBundle} from "../types.js";

const nativeProfile={
  id:"ml-lease-recovery-finding.v1",result_profile:"ml-lease-v1",capability_ref:"experiment.ml_lease_recovery",
  main_case:"abandoned_job_recovery",control_case:"fresh_job_with_healthy_worker",failed_check:"same_job_recovery_deadline",
  source_operations:["ml.prepare","ml.submit.original","ml.abandon","ml.witness","ml.worker.start","ml.submit.control","ml.observe.pair"],
};
export const mlLeaseFindingPolicyDigest=digest(nativeProfile);
const object=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const hash=(value:unknown):boolean=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const uuid=(value:unknown):boolean=>typeof value==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const settlementPolicy=JSON.parse(readFileSync(new URL("../../../../protocols/verify-agent/assertions/ml-lease-settlement-review.v1.json",
  import.meta.url),"utf8")) as Json;
export const mlLeaseSettlementPolicyDigest=digest(settlementPolicy);

/** 通用 Finding 门禁从已装 ML 能力取得断言及原生业务失败映射。 */
export function bindMlLeaseFinding(bundle:ReleaseBundle,plan:Json,comparison:Json) {
  const contract=planningForBundle(bundle).forTask(bundle).find(row=>row.contract.capability_ref===nativeProfile.capability_ref)?.contract;
  if(!contract||comparison.result_profile!==nativeProfile.result_profile||
    plan.main_case!==nativeProfile.main_case||plan.control_case!==nativeProfile.control_case||
    plan.fixture_digest!==digest(contract.fixture))return undefined;
  const binding=bindInstalledAssertion(bundle,nativeProfile.capability_ref,String(plan.requirement_ref),String(plan.observation_field));
  if(binding.status!=="BOUND")return undefined;
  return {contract,assertion:binding.assertion,profiles:[nativeProfile.main_case,nativeProfile.control_case],
    failedChecks:[nativeProfile.failed_check],reviewer:installedBusinessPack("ml-inference").acceptance.publisher_ref};
}

/**
 * Python 只读 Oracle 已按原生 PostgreSQL/Redis/HTTP 回执判定；此处确认其独立签发者、
 * 结构和原动作链，避免用新的投影覆盖原裁决。原件中的小数摘要由 Python 核验。
 */
export function mlLeaseQaOriginal(follow:Json,reviewer:string):Json|undefined {
  const {reviewer_ref,input_digest,facts_digest,action_id,source_operations}=follow;
  if(reviewer_ref!==reviewer||!hash(input_digest)||!hash(facts_digest)||!uuid(action_id)||
    follow.output_sha256!==digest({reviewer_ref,input_digest,facts_digest})||
    !object(source_operations)||Object.keys(source_operations).length!==nativeProfile.source_operations.length)return undefined;
  const links=nativeProfile.source_operations.map(key=>source_operations[key]);
  if(!links.every(row=>object(row)&&uuid(row.action_id)&&hash(row.source_digest))||
    new Set([action_id,...links.map(row=>(row as Json).action_id)]).size!==links.length+1)return undefined;
  return {reviewer_ref,action_id,source_operations,input_digest,facts_digest};
}

/** 两组健康新请求只用于控制 Worker 可用性，且基线恢复是此限定回归的必要条件。 */
export function mlLeasePairMatches(paired:Json,values:{main:boolean;control:boolean}[]):boolean {
  return values[0]?.main===true&&values.every(row=>row.control===true)&&paired.independent_verdict===
    (values[1]?.main===true?"SCOPED_RECOVERY_PRESERVED":"SCOPED_RECOVERY_REGRESSION");
}

/**
 * 原 ML 验收保留 INCONCLUSIVE。只有新的独立见证、已重验原 QA 身份与原观察同时满足
 * 相同版本的业务义务，才在限定范围认定候选没有及时结清原条目。
 */
export function bindMlLeaseSettlementFinding(source:PhaseResultTaskBinding,plan:Json,witness:unknown,
  pair:Json,qa:readonly Json[],fixture:unknown):Json|undefined {
  if(!object(witness)||!object(fixture)||qa.length!==2||pair.status!=="INCOMPLETE_PAIR"||pair.independent_verdict!=="INCONCLUSIVE")return;
  const {witness_digest:fingerprint,...body}=witness;
  const [baselineQa,candidateQa]=qa as [Json,Json];
  const refs={baseline:baselineQa.original_ref,candidate:candidateQa.original_ref};
  const deadline=Number(fixture.observation_seconds);
  if(!Number.isSafeInteger(deadline)||deadline<1||deadline>120||witness.schema_version!==1||
    fingerprint!==digest(body)||witness.status!=="SCOPED_SETTLEMENT_VIOLATION_SUPPORTED"||
    witness.policy_ref!==settlementPolicy.id||witness.policy_digest!==mlLeaseSettlementPolicyDigest||
    witness.observation_kind!==settlementPolicy.observation_kind||witness.obligation_ref!==settlementPolicy.obligation_ref||
    witness.obligation_ref!==plan.obligation_ref||witness.run_id!==source.parent_run_id||witness.permit_id!==source.permit_id||
    witness.baseline_sha!==source.baseline_sha||witness.candidate_sha!==source.candidate_sha||
    witness.plan_binding_digest!==source.plan_binding_digest||!hash(witness.original_result_digest)||
    witness.original_result_digest===source.evidence_digest||witness.original_qa_verdict!==pair.independent_verdict||
    witness.failure_attribution!=="NOT_ESTABLISHED"||witness.full_requirement_verified!==false||
    witness.repair_authorized!==false||witness.final_eligible!==false||witness.release_authorized!==false||
    witness.deadline_seconds!==deadline||digest(witness.original_qa_refs??null)!==digest(refs))return;
  const rawFacts=(follow:Json)=>object(follow.observation)&&object(follow.observation.facts)?follow.observation.facts:undefined;
  const b=rawFacts(baselineQa),c=rawFacts(candidateQa);
  if(!b||!c||!Array.isArray(b.fresh_labels)||b.fresh_labels.length!==5||
    b.fresh_done!==true||c.fresh_done!==true||digest(b.fresh_labels)!==digest(c.fresh_labels??null)||
    b.original_job_status!=="done"||b.recovered_same_job!==true||b.original_entry_pending!==false||b.queue_entries_after!==0||
    typeof b.observed_seconds_after_loss!=="number"||b.observed_seconds_after_loss<0||b.observed_seconds_after_loss>deadline||
    c.original_job_status!=="done"||c.recovered_same_job!==false||c.original_entry_pending!==true||c.queue_entries_after!==1||
    typeof c.observed_seconds_after_loss!=="number"||c.observed_seconds_after_loss<deadline||c.observed_seconds_after_loss>deadline+5||
    witness.healthy_controls_agree!==true||witness.baseline_settled!==true||witness.original_entry_pending_at_candidate_deadline!==true)return;
  return witness;
}
