import {bindInstalledAssertion,planningForBundle} from "../capability-authority.js";
import {installedBusinessPack} from "../registered-review.js";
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
/** 通用 Finding 门禁从已装 ML 能力取得断言及原生业务失败映射。 */
export function bindMlLeaseFinding(bundle:ReleaseBundle,plan:Json,comparison:Json) {
  const contract=planningForBundle(bundle).forTask(bundle).find(row=>row.contract.capability_ref===nativeProfile.capability_ref)?.contract;
  if(!contract||comparison.result_profile!==nativeProfile.result_profile||
    plan.main_case!==nativeProfile.main_case||plan.control_case!==nativeProfile.control_case||
    plan.fixture_digest!==digest(contract.fixture))return undefined;
  const binding=bindInstalledAssertion(bundle,nativeProfile.capability_ref,String(plan.requirement_ref),String(plan.observation_field));
  if(binding.status!=="BOUND")return undefined;
  const reviewer=installedBusinessPack("ml-inference").acceptance.publisher_ref;
  return {contract,assertion:binding.assertion,profiles:[nativeProfile.main_case,nativeProfile.control_case],
    failedChecks:[nativeProfile.failed_check],reviewer,readQa:(follow:Json)=>mlLeaseQaOriginal(follow,reviewer),
    matchesPair:mlLeasePairMatches,policyDigest:mlLeaseFindingPolicyDigest,allowsSettlementWitness:true};
}

/**
 * Python 只读 Oracle 已按原生 PostgreSQL/Redis/HTTP 回执判定；此处确认其独立签发者、
 * 结构和原动作链，避免用新的投影覆盖原裁决。原件中的小数摘要由 Python 核验。
 */
export function mlLeaseQaOriginal(follow:Json,reviewer:string):Json|undefined {
  return mlPhaseQaOriginal(follow,reviewer,nativeProfile.source_operations);
}

/** 各 ML 业务义务复用同一签发者、动作链与原件摘要校验，操作集合由安装侧传入。 */
export function mlPhaseQaOriginal(follow:Json,reviewer:string,operations:readonly string[]):Json|undefined {
  const {reviewer_ref,input_digest,facts_digest,action_id,source_operations}=follow;
  if(reviewer_ref!==reviewer||!hash(input_digest)||!hash(facts_digest)||!uuid(action_id)||
    follow.output_sha256!==digest({reviewer_ref,input_digest,facts_digest})||
    !object(source_operations)||Object.keys(source_operations).length!==operations.length)return undefined;
  const links=operations.map(key=>source_operations[key]);
  if(!links.every(row=>object(row)&&uuid(row.action_id)&&hash(row.source_digest))||
    new Set([action_id,...links.map(row=>(row as Json).action_id)]).size!==links.length+1)return undefined;
  return {reviewer_ref,action_id,source_operations,input_digest,facts_digest};
}

/** 两组健康新请求只用于控制 Worker 可用性，且基线恢复是此限定回归的必要条件。 */
export function mlLeasePairMatches(paired:Json,values:{main:boolean;control:boolean}[]):boolean {
  return values[0]?.main===true&&values.every(row=>row.control===true)&&paired.independent_verdict===
    (values[1]?.main===true?"SCOPED_RECOVERY_PRESERVED":"SCOPED_RECOVERY_REGRESSION");
}
