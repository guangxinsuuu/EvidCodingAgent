import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {test} from "node:test";
import {verifyForecastCall,type ForecastCallRow} from "./forecast-origin-audit.js";

const model="forecast-origins-fixture", context="context:forecast-proof";
function createCall(followup:boolean):ForecastCallRow {
  const body={action_kind:followup?"PROPOSE_FOLLOWUP":"READ",unresolved_questions:["哪一侧有原件？"],expected_information:"受理前与复评后的原键",rationale:"测试私有说明",
    payload:followup?{row_ref:"post_claim_usage.candidate",observed_after:"DID_NOT_REUSE",next_step:"TRACE_CANDIDATE_RETURN",receipt_ref:"read:"+randomUUID()}:
      {material_ref:"fixture:readback",start_line:1,end_line:1}};
  const proposal={...body,schema_version:2,proposal_id:randomUUID(),based_on_decision_revision:2,candidate_epoch:1,context_view_ref:context};
  return {id:randomUUID(),status:"COMPLETED",basis:2,context_ref:context,raw_response:JSON.stringify({model,done:true,
    message:{role:"assistant",content:JSON.stringify(body)},prompt_eval_count:21,eval_count:8}),proposal,
    applied:true,usage:{prompt_tokens:21,output_tokens:8},operation_id:randomUUID(),stored_proposal:structuredClone(proposal),
    operation_status:followup?"REJECTED":"COMPLETED",error_code:followup?"TEST_REJECTION":null};
}
test("原模型字节、服务端身份、实际操作与计量共同绑定；交接只取结构化选择",()=>{
  for(const followup of [false,true]){
    const row=createCall(followup),view=verifyForecastCall(row,model,1);
    assert.equal(view.action_kind,followup?"PROPOSE_FOLLOWUP":"READ");
    assert.equal(view.raw_sha256,createHash("sha256").update(row.raw_response!).digest("hex"));
    assert.equal(view.selection?.next_step??null,followup?"TRACE_CANDIDATE_RETURN":null);
    assert.ok(!JSON.stringify(view).includes("测试私有说明"));
    assert.throws(()=>verifyForecastCall({...row,stored_proposal:{...row.proposal,rationale:"换过"}},model,1));
    assert.throws(()=>verifyForecastCall({...row,usage:{prompt_tokens:20,output_tokens:8}},model,1));
    assert.throws(()=>verifyForecastCall({...row,applied:false},model,1));
    assert.throws(()=>verifyForecastCall({...row,raw_response:null},model,1));
    const edited=JSON.parse(row.raw_response!);
    edited.message.content=JSON.stringify({...JSON.parse(edited.message.content),candidate_epoch:1});
    assert.throws(()=>verifyForecastCall({...row,raw_response:JSON.stringify(edited)},model,1));
  }
});
test("未取得有效提案的费用记录不能继承另一次操作",()=>{
  const row=createCall(false);
  const failed={...row,status:"INVALID",proposal:null,applied:false,operation_id:null,stored_proposal:null,operation_status:null};
  assert.equal(verifyForecastCall(failed,model,1).action_kind,null);
  assert.throws(()=>verifyForecastCall({...failed,operation_id:randomUUID()},model,1));
});
