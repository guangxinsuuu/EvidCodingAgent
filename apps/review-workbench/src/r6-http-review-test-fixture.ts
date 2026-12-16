import {randomUUID} from "node:crypto";
import {httpReplayKind} from "@egap/contracts";
import {digest,httpCases,httpReplayScope,keyStages} from "@egap/verify-runtime/review-inputs";

type Variant="NEW"|"CONTROL"|"INHERITED"|"HEALTHY";
export const rowId=(stage:number,caseIndex:number)=>keyStages[stage]+"."+httpCases[caseIndex];
/** 合成协议样本可移动退化位置或使控制失效，防止门禁把公开案例的一行写成答案。 */
export function httpReviewFixture(variant:Variant="NEW",introducedAt=2){
  const cases=keyStages.flatMap((stage,i)=>httpCases.map((_,j)=>{
    function arm(candidate:boolean){
      const expected=["J1","J1","OPERATION_KEY_CONFLICT","UNAUTHORIZED"][j]!;
      let observed=expected;
      if(j===1&&i===0&&variant!=="HEALTHY")observed="J2";
      if(j===0&&i===introducedAt&&candidate&&(variant==="NEW"||variant==="CONTROL"))observed="OTHER_J2";
      const controlLost=variant==="CONTROL"&&j===3&&i===1&&candidate;
      return {http_status:[202,202,409,401][j]!,observed,identity_checks:j===3?0:1,
        product_lookups:controlLost?1:j===3?0:1,receipt_sha256:digest({stage,j,candidate,variant})};
    }
    return {row_ref:rowId(i,j),baseline:arm(false),candidate:arm(true)};
  }));
  const raw={kind:httpReplayKind,scope:httpReplayScope,identity_source:"INJECTED_TEST_IDENTITY",plan_run_id:randomUUID(),plan_binding_sha256:"1".repeat(64),
    method_intake_run:randomUUID(),method_read_ref:"read:"+randomUUID(),method_result_sha256:"2".repeat(64),plan_sha256:"3".repeat(64),result_sha256:"4".repeat(64),
    baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),cases,full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  return {...raw,material_sha256:digest(raw)};
}
