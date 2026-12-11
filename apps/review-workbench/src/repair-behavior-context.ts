import {digest,projectReevaluationAdmission,type Json,type ReleaseBundle} from "@egap/verify-runtime/review-inputs";
import {usesCheckedScopeAdapter} from "./repair-scope-request.js";

export const observedContractRepairAdapter="codex-local-stdio.v5";
export const observedContractRepairContext="VERSIONED_OBSERVED_CONTRACT_V1";
export const usesVerifiedRepairBehavior=(adapter?:string)=>
  adapter===observedContractRepairAdapter||usesCheckedScopeAdapter(adapter);
const record=(value:unknown):value is Json=>!!value&&typeof value==="object"&&!Array.isArray(value);
function requireThat(value:unknown,code:string):asserts value {if(!value)throw new Error(code);}

/** 仅从已重验的坏图片 Finding 投影规则和已观察终态。编码器需要业务预期与实际差异，
 * 但不会收到原实验参数、Job ID、Redis 身份、异常原文或独立检查程序。 */
export function buildInvalidImageRepairContext(bundle:ReleaseBundle,materialRefs:readonly string[],evidenceDigest:string) {
  const pick=(ref:string,kind:string)=>{
    const row=bundle.materials.find(item=>item.material_ref===ref&&item.kind===kind&&materialRefs.includes(ref));
    requireThat(row,"REPAIR_BRIEF_BEHAVIOR_ORIGINAL_REQUIRED");
    return row;
  };
  const rule=pick("rule:ML.INVALID_IMAGE","REGISTERED_RULE_EXCERPT");
  requireThat(rule.content.length>0&&Buffer.byteLength(rule.content)<=4000,"REPAIR_BRIEF_BEHAVIOR_RULE_LIMIT");
  const side=(which:"baseline"|"candidate")=>{
    const row=pick(`phase-result:${evidenceDigest}:${which}-qa`,"CURRENT_PHASE_RESULT");
    const qa:unknown=JSON.parse(row.content);
    requireThat(record(qa)&&record(qa.observation)&&record(qa.observation.facts)&&
      digest(qa.observation.facts)===qa.facts_digest,"REPAIR_BRIEF_BEHAVIOR_QA_MISMATCH");
    const facts=qa.observation.facts;
    const observed=(role:"invalid"|"valid")=>{
      const entry=facts[role];
      requireThat(record(entry)&&record(entry.observed),"REPAIR_BRIEF_BEHAVIOR_OBSERVATION_REQUIRED");
      const {status,error_present,prediction_count,entry_pending,entry_present}=entry.observed;
      requireThat((status==="failed"||status==="done"||status==="queued"||status==="processing")&&
        typeof error_present==="boolean"&&typeof entry_pending==="boolean"&&typeof entry_present==="boolean"&&
        (prediction_count===null||typeof prediction_count==="number"&&Number.isSafeInteger(prediction_count)&&prediction_count>=0&&prediction_count<=100),
        "REPAIR_BRIEF_BEHAVIOR_OBSERVATION_INVALID");
      return {status,error_present,prediction_count,entry_pending,entry_present};
    };
    return {qa_material_ref:row.material_ref,qa_sha256:row.sha256,invalid_input:observed("invalid"),valid_control:observed("valid")};
  };
  return {kind:"READ_ONLY_SCOPED_REPAIR_BEHAVIOR" as const,rule:{material_ref:rule.material_ref,sha256:rule.sha256,excerpt:rule.content},
    baseline:side("baseline"),candidate:side("candidate")};
}

/** 只交给 Codex 受理义务和两侧现象；完整客户、Job、沙盒许可及判定原件继续留在独立域。 */
export function buildSaasAdmissionRepairContext(bundle:ReleaseBundle,materialRefs:readonly string[],witness:Json) {
  const rule=bundle.materials.find(row=>row.material_ref==="rule:R6"&&row.kind==="REGISTERED_RULE_EXCERPT"&&
    materialRefs.includes(row.material_ref));
  requireThat(rule&&rule.content.length>0&&Buffer.byteLength(rule.content)<=4000,"REPAIR_BRIEF_BEHAVIOR_ORIGINAL_REQUIRED");
  const {observations}=projectReevaluationAdmission(witness);
  requireThat(Array.isArray(observations)&&observations.length===4,"REPAIR_BRIEF_BEHAVIOR_OBSERVATION_REQUIRED");
  const side=(name:string)=>observations.filter((row:Json)=>row.side===name).map((row:Json)=>{
    const {role,scenario,source_state,retry_returned_original_job,reevaluation_returned_original_job,
      reevaluation_linked_new_job,reevaluation_read_back_same_snapshot}=row;
    return {role,scenario,source_state,retry_returned_original_job,reevaluation_returned_original_job,
      reevaluation_linked_new_job,reevaluation_read_back_same_snapshot};
  });
  return {kind:"READ_ONLY_SCOPED_REEVALUATION_BEHAVIOR" as const,
    rule:{material_ref:rule.material_ref,sha256:rule.sha256,excerpt:rule.content},
    baseline:side("baseline"),candidate:side("candidate")};
}

export interface SaasReplayRepairBehavior {
  kind: "READ_ONLY_SCOPED_R6_REPLAY_BEHAVIOR";
  rule: { material_ref: string; sha256: string; excerpt: string };
  baseline: readonly ReplayTimingCase[];
  candidate: readonly ReplayTimingCase[];
}
interface ReplayTimingCase {
  case: string;
  before_reevaluation: boolean;
  after_reevaluation: boolean;
}

export type ScopedRepairBehavior=ReturnType<typeof buildInvalidImageRepairContext>|ReturnType<typeof buildSaasAdmissionRepairContext>|
  SaasReplayRepairBehavior;
