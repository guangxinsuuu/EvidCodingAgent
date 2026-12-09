import {bindInstalledAssertion,planningForBundle} from "../capability-authority.js";
import {installedBusinessPack} from "../registered-review.js";
import {digest,type Json,type ReleaseBundle} from "../types.js";
import {mlPhaseQaOriginal} from "./ml-lease-recovery-finding.js";

export const mlQueueCapacityResultProfile="ml-queue-capacity-v1" as const;
export const mlQueueCapacityPreserved="SCOPED_QUEUE_CAPACITY_PRESERVED" as const;
const policy={id:"ml-queue-capacity-finding.v1",result_profile:mlQueueCapacityResultProfile,
  capability_ref:"experiment.ml_queue_capacity",main_case:"at_configured_capacity",control_case:"below_configured_capacity",
  failed_check:"bounded_queue_admission",source_operations:["ml.prepare","ml.submit.original","ml.witness","ml.submit.control","ml.observe.pair"]};
export const mlQueueCapacityFindingPolicyDigest=digest(policy);
const record=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);

/** 公共裁决器调用它核对原生容量语义。主组要求满队列拒绝且无新 Job，对照要求第一条请求成立。 */
export function bindMlQueueCapacityFinding(bundle:ReleaseBundle,plan:Json,comparison:Json) {
  if(comparison.result_profile!==mlQueueCapacityResultProfile)return;
  const contract=planningForBundle(bundle).forTask(bundle).find(row=>row.contract.capability_ref===policy.capability_ref)?.contract;
  const pack=installedBusinessPack("ml-inference","local-queue-capacity.v1");
  if(!contract||bundle.catalog_commit!==pack.knowledge.revision||plan.fixture_digest!==digest(contract.fixture)||
    plan.main_case!==policy.main_case||plan.control_case!==policy.control_case)return;
  const bound=bindInstalledAssertion(bundle,policy.capability_ref,String(plan.requirement_ref),String(plan.observation_field));
  if(bound.status!=="BOUND")return;
  const reviewer=pack.acceptance.publisher_ref;
  return {contract,assertion:bound.assertion,profiles:[policy.main_case,policy.control_case],
    failedChecks:[policy.failed_check],reviewer,policyDigest:mlQueueCapacityFindingPolicyDigest,allowsSettlementWitness:false,
    readQa(follow:Json){
      // 原生事实只有整数、布尔值和 Job 标识，可以按相同序列化复核 QA 摘要。
      if(!record(follow.observation)||!record(follow.observation.facts)||digest(follow.observation.facts)!==follow.facts_digest)return;
      const original=mlPhaseQaOriginal(follow,reviewer,policy.source_operations);
      const preserved=follow.observation.facts.capacity_preserved;
      if(!original||typeof preserved!=="boolean")return;
      return {...original,capacity_preserved:preserved};
    },
    matchesPair(paired:Json,values:{main:boolean;control:boolean}[]){
      return values[0]?.main===true&&values.every(row=>row.control===true)&&
        paired.independent_verdict===(values[1]?.main===true?mlQueueCapacityPreserved:"SCOPED_QUEUE_CAPACITY_REGRESSION")&&
        digest(paired.observed_capacity_behavior??null)===digest({baseline:values[0]?.main,candidate:values[1]?.main});
    }};
}
