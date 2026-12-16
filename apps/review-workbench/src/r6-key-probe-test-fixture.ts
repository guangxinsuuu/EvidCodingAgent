import {randomUUID} from "node:crypto";
import {digest,keyExpected,keyInputs,keyStages} from "@egap/verify-runtime/review-inputs";
import type {readHistoryPair} from "./r6-history-handoff.js";
import {projectKeyProbe} from "./r6-key-probe-source.js";

/** 只用于测试的可控方法回执。调用方可绑定自己的历史材料，用于验证误挂到另一计划会被拒绝。 */
export function keyProbeFixture(source:Awaited<ReturnType<typeof readHistoryPair>>={
  kind:"R6_HISTORY_QUERY_PROBE_INPUT",packet_sha256:digest("history packet"),history_sha256:digest("history"),receipt_ref:"read:"+randomUUID(),
  intake_run_id:randomUUID(),plan_run_id:randomUUID(),plan_binding_sha256:digest("plan"),
  baseline:{commit:"1".repeat(40),tree:"2".repeat(40)},candidate:{commit:"3".repeat(40),tree:"4".repeat(40)},requires_paired_service_recheck:true,
}){
  const scope={protocol:"R6_SAME_INPUT_KEY_LOOKUP_V1",scope:"PRODUCT_METHOD_AND_POSTGRES_ONLY",full_service_dispatched:false,
    current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  const version=(side:"baseline"|"candidate")=>({...source[side],method_sha256:digest("method "+side),
    query_sha256:[digest("key"),digest("job "+side)]});
  const versions={baseline:version("baseline"),candidate:version("candidate")};
  const plan={...scope,source,versions,method:"IntegrationStore.operation",input_scope:"ONE_SYNTHETIC_TENANT",max_method_calls:24,max_product_selects:36,
    stages:keyStages,inputs:keyInputs,expected_by_input:Object.fromEntries(keyInputs.map((k,i)=>[k,keyExpected[i]]))};
  const fixture_observations=keyStages.map(stage=>({stage,before_sha256:digest(stage),after_sha256:digest(stage)}));
  const rows=keyStages.flatMap(stage=>(["baseline","candidate"] as const).flatMap(side=>keyInputs.map((input,i)=>{
    const flip=stage==="OTHER_TICKET_REEVALUATED"&&side==="candidate"&&input==="ORIGINAL_KEY",expected=keyExpected[i]!,observed=flip?"OTHER_J2":expected;
    const queries=versions[side].query_sha256.slice(0,i<2?2:1).map((query_sha256,j)=>({query_sha256,row_count:i===2||i===1&&j===1?0:1}));
    return {stage,side,input,expected,observed,matched:observed===expected,fixture_sha256:digest(stage),queries};
  })));
  const planSha=digest(plan),result={...scope,source,versions,plan_sha256:planSha,fixture_observations,rows,postgres_version_num:"160016",rollback_confirmed:true};
  const resultSha=digest(result),raw=projectKeyProbe(source,plan,result,planSha,resultSha);
  return {source,plan,result,planSha,resultSha,raw};
}
