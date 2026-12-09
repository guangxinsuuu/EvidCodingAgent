import {readFileSync} from "node:fs";
import type {PhaseResultTaskBinding} from "../phase-result-source.js";
import {digest,type Json} from "../types.js";

const object=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);
const hash=(value:unknown):boolean=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const settlementPolicy=JSON.parse(readFileSync(new URL("../../../../protocols/verify-agent/assertions/ml-lease-settlement-review.v1.json",
  import.meta.url),"utf8")) as Json;
export const mlLeaseSettlementPolicyDigest=digest(settlementPolicy);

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
