import {bindInstalledAssertion,planningForBundle} from "../capability-authority.js";
import {installedBusinessPack} from "../registered-review.js";
import {digest,type Json,type ReleaseBundle} from "../types.js";
import {mlPhaseQaOriginal} from "./ml-lease-recovery-finding.js";

export const mlInvalidImageResultProfile="ml-invalid-image-v1" as const;
const policy={
  id:"ml-invalid-image-finding.v1",result_profile:mlInvalidImageResultProfile,
  capability_ref:"experiment.ml_invalid_image_settlement",
  main_case:"accepted_invalid_image",control_case:"valid_image_after_invalid",
  failed_check:"malformed_image_terminal_and_queue_settlement",
  operations:["ml.prepare","ml.submit.original","ml.worker.start","ml.witness","ml.submit.control","ml.observe.pair"],
};
export const mlInvalidImageFindingPolicyDigest=digest(policy);
const record=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);

/** 仅把 v2 的原生坏图片观察交给公共 Finding 门禁，保留与租约恢复不同的对照语义。 */
export function bindMlInvalidImageFinding(bundle:ReleaseBundle,plan:Json,comparison:Json) {
  if(comparison.result_profile!==policy.result_profile)return;
  const contract=planningForBundle(bundle).forTask(bundle).find(row=>row.contract.capability_ref===policy.capability_ref)?.contract;
  const pack=installedBusinessPack("ml-inference","local-advisory.v2");
  if(!contract||bundle.catalog_commit!==pack.knowledge.revision||plan.fixture_digest!==digest(contract.fixture)||
    plan.main_case!==policy.main_case||plan.control_case!==policy.control_case)return;
  const bound=bindInstalledAssertion(bundle,policy.capability_ref,String(plan.requirement_ref),String(plan.observation_field));
  if(bound.status!=="BOUND")return;
  const reviewer=pack.acceptance.publisher_ref;
  return {contract,assertion:bound.assertion,profiles:[policy.main_case,policy.control_case],
    failedChecks:[policy.failed_check],reviewer,policyDigest:mlInvalidImageFindingPolicyDigest,allowsSettlementWitness:false,
    readQa(follow:Json) {
      // 该原件的事实字段只含整数时间戳、布尔状态和字符串身份，可按同一规范比对摘要。
      if(!record(follow.observation)||!record(follow.observation.facts)||digest(follow.observation.facts)!==follow.facts_digest)return;
      return mlPhaseQaOriginal(follow,reviewer,policy.operations);
    },
    matchesPair(paired:Json,values:{main:boolean;control:boolean}[]) {
      return values[0]?.main===true&&values.every(row=>row.control===true)&&
        paired.independent_verdict===(values[1]?.main===false?"SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION":
          "SCOPED_INVALID_IMAGE_BEHAVIOR_PRESERVED");
    }};
}
