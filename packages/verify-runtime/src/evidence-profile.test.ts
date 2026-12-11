import { test } from "node:test";
import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import { componentObservationKind, evidenceReviewDigest, nativeReplayObservationKind, parseComponentEvidenceReviewInput,
  parseNativeReplayEvidenceReviewInput, parseEvidenceReviewInput, parseEvidenceDecisionProposal } from "@egap/contracts";
import { buildEvidenceResponse, evidenceProposalError, evidenceModelSchema, nativeReplayResponseIssues } from "./evidence-profile.js";
import { contextView } from "./context.js";
import { digest, sha } from "./types.js";
import { nativeReplayPairIdentity } from "./business-packs/saas-native-replay-evidence.js";
import { evidenceFixture, evidenceProposal, evidenceState } from "./evidence-test-fixture.js";

function setup() {
  const b=evidenceFixture(),s=evidenceState(),m=b.materials[0]!;
  s.read_receipts=[{receipt_ref:"read:one",material_ref:m.material_ref,source_sha256:m.sha256,fragment_sha256:sha(m.content),
    candidate_epoch:1,start_line:1,end_line:m.content.split("\n").length,content:m.content}];
  return {b,s,p:evidenceProposal(b,s)};
}
test("EVIDENCE_REVIEW strict input has no fake baseline/diff and validates every provenance identity/hash",()=>{
  const b=evidenceFixture(); assert.deepEqual(parseEvidenceReviewInput(b),b);
  for (const mutate of [ (x:typeof b)=>{(x as unknown as Record<string,unknown>).baseline_sha="a".repeat(40);},
    (x:typeof b)=>{x.materials[0]!.content+="tamper";},(x:typeof b)=>{x.materials[0]!.provenance.tenant_id="wrong";},
    (x:typeof b)=>{x.request_items[0]!.target.historical_run_id="wrong";},(x:typeof b)=>{x.request_items.push(x.request_items[0]!);}]) {
    const changed=structuredClone(b);mutate(changed);assert.throws(()=>parseEvidenceReviewInput(changed));
  }
  const view=contextView(b,evidenceState());assert.equal(JSON.stringify(view).includes("customer_reply_draft"),false);
});
test("组件证据使用试验身份，只有本轮实际 MCP 原件能支持补证提案",()=>{
  const {b,s,p}=setup();
  const target={tenant_id:b.tenant_id,historical_run_id:b.historical_run_id,experiment_id:"isolated-01",
    accepted_binding_sha256:"a".repeat(64),subject_sha256:"b".repeat(64),evidence_sha256:"c".repeat(64)};
  const observations=[{side:"baseline",condition:"primary",observed_value:null},{side:"baseline",condition:"control",observed_value:true},
    {side:"candidate",condition:"primary",observed_value:true},{side:"candidate",condition:"control",observed_value:true}];
  const content=JSON.stringify({status:"CURRENT_COMPONENT_RESULT_RECONSTRUCTED",scope:"ISOLATED_REGISTERED_COMPONENT",
    ...target,parent_run_id:target.historical_run_id,candidate_sha:b.candidate_sha,original_result_sha256:b.authorized_manifest.sha256,
    rule_binding:null,assessment:{field:"decision.usage_within_limit",expectation_source:"MODEL_DRAFT_ASSERTION"},observations});
  const material={material_ref:"component:observed",kind:componentObservationKind,title:"隔离观察",content,sha256:sha(content),
    provenance:{...target,candidate_sha:b.candidate_sha,source_ref:"component:readback",source_sha256:sha(content)}};
  const task={...b,scope:"LOCAL_COMPONENT_OBSERVATION",source_bundle_id:b.historical_run_id,materials:[material],
    request_items:[{...b.request_items[0]!,kind:componentObservationKind,target}]};
  const parsed=parseComponentEvidenceReviewInput(task);
  assert.throws(()=>parseEvidenceReviewInput(task));
  assert.throws(()=>parseComponentEvidenceReviewInput({...task,request_items:[{...task.request_items[0],target:{...target,job_id:"fake"}}]}));
  assert.throws(()=>parseComponentEvidenceReviewInput({...task,materials:[{...material,provenance:{...material.provenance,evidence_sha256:"1".repeat(64)}}]}));
  p.payload.items=[{...p.payload.items[0]!,evidence_refs:[material.material_ref],
    supporting_locations:[{material_ref:material.material_ref,receipt_ref:"read:one",start_line:1,end_line:1}]}];
  s.read_receipts=[{...s.read_receipts[0],material_ref:material.material_ref,source_sha256:material.sha256,
    content,fragment_sha256:sha(content),end_line:1,status:"COMPLETED",transport:"MCP_ARCHIVE"}];
  assert.equal(contextView(parsed,s).observed_component,undefined);
  assert.equal(evidenceProposalError(parsed,s,p),"EVIDENCE_RECEIPT_LOCATION_INVALID");
  s.read_receipts[0]!.transport="MCP_COMPONENT_RESULT";
  assert.equal(evidenceProposalError(parsed,s,p),null);
  const view=contextView(parsed,s);
  assert.deepEqual((view.observed_component as Record<string,unknown>).values,observations);
  assert.equal((view.read_receipts as Record<string,unknown>[])[0]!.content,undefined);
  const response=buildEvidenceResponse(parsed,s,p,"component-op");
  assert.equal(response.qa_acceptance,"NOT_EVALUATED");
  assert.deepEqual(contextView(parsed,s).current_candidate_coverage,[]);
});

test("原生重放证据保留同一对照、候选预测失配及本 Run 的专用 MCP 读取身份",()=>{
  const b = evidenceFixture(), state = evidenceState();
  const side = (commit: string, marker: string, after: boolean) => ({
    commit,tree:marker.repeat(40),trial_id:"r6-replay-"+marker.repeat(24),originals_sha256:marker.repeat(64),
    scenario_specs_sha256:"e".repeat(64),recorded_executor_sha256:"f".repeat(64),
    observations:["late_usage","post_claim_usage"].map(label=>({case:label,before_reevaluation:true,after_reevaluation:after})),
  });
  const sides = {baseline:side("b".repeat(40),"c",true),candidate:side(b.candidate_sha,"d",false)};
  const packet = {schema_version:1,status:"POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS",run_id:b.historical_run_id,
    accepted_plan_binding_sha256:"b".repeat(64),baseline_sha:sides.baseline.commit,candidate_sha:b.candidate_sha,sides,
    scope:"PREEXISTING_NATIVE_TRIALS_FOR_KNOWN_CASE_EVALUATION",before_reevaluation_control_preserved:true,
    forecast_matched:{baseline:true,candidate:false},candidate_control_forecast_matched:false,scoped_counterexample:true,
    executed_by_this_plan:false,release_authorized:false,current_candidate_coverage:[],final_eligible:false};
  const readback = digest(packet);
  const identity = nativeReplayPairIdentity(sides.baseline,sides.candidate,b.source_bundle_sha256);
  const target = {tenant_id:b.tenant_id,historical_run_id:b.historical_run_id,...identity,
    accepted_binding_sha256:packet.accepted_plan_binding_sha256,evidence_sha256:readback};
  const content = JSON.stringify({...packet,readback_sha256:readback}), hash = sha(content);
  const material = {material_ref:"native:comparison",kind:nativeReplayObservationKind,title:"原生重放对照",content,sha256:hash,
    provenance:{...target,candidate_sha:b.candidate_sha,source_ref:"native:comparison",source_sha256:hash}};
  const input = {...b,scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",source_bundle_id:b.historical_run_id,materials:[material],
    authorized_manifest:{...b.authorized_manifest,sha256:readback},
    request_items:[{...b.request_items[0]!,kind:nativeReplayObservationKind,target}]};
  const task = parseNativeReplayEvidenceReviewInput(input);
  assert.throws(()=>parseComponentEvidenceReviewInput(input));
  assert.throws(()=>parseNativeReplayEvidenceReviewInput({...input,materials:[{...material,kind:componentObservationKind}]}));
  state.read_receipts = [{receipt_ref:"read:native",material_ref:material.material_ref,source_sha256:hash,fragment_sha256:hash,
    candidate_epoch:1,status:"COMPLETED",start_line:1,end_line:1,content,transport:"MCP_COMPONENT_RESULT"}];
  const proposal = evidenceProposal(task,state);
  assert.equal(contextView(task,state).observed_native_replay,undefined);
  assert.equal(evidenceProposalError(task,state,proposal),"NATIVE_REPLAY_COMPARISON_NOT_READ");
  state.read_receipts[0]!.transport = "MCP_NATIVE_REPLAY_RESULT";
  const stages = (after: boolean) => ({before_reevaluation:true,after_reevaluation:after});
  proposal.payload.native_replay_assessment = {baseline:{late_usage:stages(true),post_claim_usage:stages(true)},
    candidate:{late_usage:stages(true),post_claim_usage:stages(false)},forecast_matched:{baseline:true,candidate:true},scoped_counterexample:true};
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...modelBody}=proposal;
  const validate = new Ajv2020({strict:true}).compile(evidenceModelSchema(task,state));
  assert.equal(validate(modelBody),true,"格式正确的错误解读必须由独立门禁拒绝");
  assert.equal(evidenceProposalError(task,state,proposal),"NATIVE_REPLAY_ASSESSMENT_MISMATCH");
  assert.deepEqual(nativeReplayResponseIssues(task,state,proposal),[
    {path:"/payload/native_replay_assessment/candidate/late_usage/after_reevaluation",observed:false,proposed:true},
    {path:"/payload/native_replay_assessment/forecast_matched/candidate",observed:false,proposed:true},
  ]);
  proposal.payload.native_replay_assessment.candidate.late_usage.after_reevaluation=false;
  proposal.payload.native_replay_assessment.forecast_matched.candidate=false;
  proposal.payload.summary="模型误写成候选两种时点都复用原 Job。";
  assert.equal(evidenceProposalError(task,state,proposal),null);
  const observed = contextView(task,state).observed_native_replay as Record<string,unknown>;
  assert.equal(observed.scoped_counterexample,true);
  assert.deepEqual(observed.forecast_matched,{baseline:true,candidate:false});
  assert.deepEqual(observed.observations,{baseline:sides.baseline.observations,candidate:sides.candidate.observations});
  assert.deepEqual(contextView(task,state).current_candidate_coverage,[]);
  const response = buildEvidenceResponse(task,state,proposal,"review-op");
  assert.equal(response.qa_acceptance,"NOT_EVALUATED");
  assert.match(response.summary,/候选重评前复用原 Job，重评后未复用原 Job/);
  assert.match(response.summary,/候选预测失配/);
  assert.equal(response.items[0]!.explanation,response.summary);
  assert.doesNotMatch(response.summary,/模型误写/);
});
test("逐项响应保留缺原件且只成为PROPOSED，关联通过不代替QA语义接受",()=>{
  const {b,s,p}=setup(); assert.equal(evidenceProposalError(b,s,p),null);
  assert.deepEqual(parseEvidenceDecisionProposal(p),p);
  const r=buildEvidenceResponse(b,s,p,"op-test"); const {response_sha256,...rest}=r;
  assert.equal(response_sha256,evidenceReviewDigest(rest)); assert.equal(r.status,"PROPOSED");assert.equal(r.qa_acceptance,"NOT_EVALUATED");
  assert.deepEqual(r.items.map(i=>i.validated_disposition),["PROVIDED","UNAVAILABLE"]);
});
test("错误类型、邻近Job、阶段、revision、租户、run及receipt不得冒充所需原件",()=>{
  for (const field of ["job_id","ticket_id","phase","tenant_id","historical_run_id","ticket_revision"] as const) {
    const {b,s,p}=setup(); const provenance=b.materials[0]!.provenance;
    if (field==="ticket_revision") provenance[field]+=1; else provenance[field]+="wrong";
    assert.equal(evidenceProposalError(b,s,p),"EVIDENCE_TARGET_OR_TYPE_MISMATCH",field);
  }
  const {b,s,p}=setup();b.materials[0]!.kind="MODEL_RAW_RESPONSE";assert.equal(evidenceProposalError(b,s,p),"EVIDENCE_TARGET_OR_TYPE_MISMATCH");
  const fresh=setup();fresh.s.read_receipts[0]!.source_sha256="wrong";assert.equal(evidenceProposalError(fresh.b,fresh.s,fresh.p),"EVIDENCE_RECEIPT_LOCATION_INVALID");
});
test("只读标题、跨receipt引用、重复/遗漏item、用未读代替未采集都拒绝",()=>{
  let x=setup();x.p.payload.items[0]!.supporting_locations[0]!.end_line=1;assert.equal(evidenceProposalError(x.b,x.s,x.p),"PROVIDED_REQUIRES_FULL_CAPTURE");
  x=setup();x.p.payload.items[0]!.read_receipt_refs=["read:foreign"];assert.equal(evidenceProposalError(x.b,x.s,x.p),"EVIDENCE_REFERENCES_NOT_EXACT");
  x=setup();x.p.payload.items.pop();assert.equal(evidenceProposalError(x.b,x.s,x.p),"EVIDENCE_ITEMS_NOT_EXACT");
  x=setup();x.p.payload.items[1]=x.p.payload.items[0]!;assert.equal(evidenceProposalError(x.b,x.s,x.p),"EVIDENCE_ITEMS_NOT_EXACT");
  x=setup();Object.assign(x.p.payload.items[0]!,{proposed_disposition:"UNAVAILABLE",unavailable_reason:"NOT_CAPTURED_IN_PINNED_ARCHIVE",evidence_refs:[],read_receipt_refs:[],supporting_locations:[],remaining_gaps:["未读"]});
  assert.equal(evidenceProposalError(x.b,x.s,x.p),"REGISTERED_EVIDENCE_NOT_READ");
});
test("v2生成Schema兼容严格协议，禁止把CHECK/PASS放进证据profile",()=>{
  const {b,s,p}=setup();const validate=new Ajv2020({strict:true}).compile(evidenceModelSchema(b,s));
  const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...body}=p;
  assert.equal(validate(body),true);assert.equal(validate({...body,action_kind:"CHECK_INTENT"}),false);
  assert.throws(()=>parseEvidenceDecisionProposal({...p,action_kind:"PASS"}));
  assert.throws(()=>parseEvidenceDecisionProposal({...p,hypothesis_updates:[]}));
});
test("CONFLICTING须有同对象不同摘要的原件，重复副本或一句冲突主张不能成立",()=>{
  const {b,s,p}=setup();const first=p.payload.items[0]!;
  first.proposed_disposition="CONFLICTING";first.remaining_gaps=["存在互异原件待审。"];
  assert.equal(evidenceProposalError(b,s,p),"CONFLICTING_REQUIRES_DISTINCT_CAPTURES");
  const duplicate=structuredClone(b.materials[0]!);duplicate.material_ref="archive:duplicate";b.materials.push(duplicate);
  s.read_receipts.push({...s.read_receipts[0]!,material_ref:duplicate.material_ref,receipt_ref:"read:two"});
  first.evidence_refs.push(duplicate.material_ref);first.read_receipt_refs.push("read:two");first.supporting_locations.push({...first.supporting_locations[0]!,material_ref:duplicate.material_ref,receipt_ref:"read:two"});
  assert.equal(evidenceProposalError(b,s,p),"CONFLICTING_REQUIRES_DISTINCT_CAPTURES");
  duplicate.content=duplicate.content.replace("合成草稿","不同草稿");duplicate.sha256=sha(duplicate.content);s.read_receipts[1]!.source_sha256=duplicate.sha256;
  assert.equal(evidenceProposalError(b,s,p),null);
  first.proposed_disposition="PROVIDED";first.remaining_gaps=[];
  assert.equal(evidenceProposalError(b,s,p),"CONFLICTING_REGISTERED_CAPTURES");
});
test("交付消息保留原生正整数或字符串ID，零值、错误类型及隐式转换关联均拒绝",()=>{
  function delivered(messageId:unknown) {
    const {b,s,p}=setup(),m=b.materials[0]!;
    m.kind="DELIVERED_PRIVATE_NOTE";b.request_items[0]!.kind=m.kind;
    m.content=JSON.stringify({kind:m.kind,...b.request_items[0]!.target,external_message_id:messageId,private:true,content:"已交付的合成私有备注。"},null,2);
    m.sha256=sha(m.content);Object.assign(s.read_receipts[0]!,{source_sha256:m.sha256,fragment_sha256:sha(m.content),content:m.content,end_line:m.content.split("\n").length});
    p.payload.items[0]!.supporting_locations[0]!.end_line=m.content.split("\n").length;
    return {b,s,p};
  }
  for(const messageId of [52,Number.MAX_SAFE_INTEGER,"message-52"]) {
    const x=delivered(messageId);assert.equal(evidenceProposalError(x.b,x.s,x.p),null,String(messageId));
  }
  for(const messageId of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,"", " ",true,null,{},[]]) {
    const x=delivered(messageId);assert.equal(evidenceProposalError(x.b,x.s,x.p),"DELIVERED_PRIVATE_NOTE_INVALID",JSON.stringify(messageId));
  }
  const {b,s,p}=delivered(52),note=b.materials[0]!;
  const receipt={...structuredClone(note),material_ref:"archive:delivery",kind:"DELIVERY_RECEIPT"};
  const body={kind:receipt.kind,...b.request_items[0]!.target,external_message_id:52 as string|number,delivery_state:"COMPLETE",delivered_note_ref:note.material_ref,delivered_note_sha256:note.sha256};
  const update=()=>{
    receipt.content=JSON.stringify(body,null,2);receipt.sha256=sha(receipt.content);
    s.read_receipts[0]={receipt_ref:"read:delivery",material_ref:receipt.material_ref,source_sha256:receipt.sha256,candidate_epoch:1,start_line:1,end_line:receipt.content.split("\n").length};
    Object.assign(p.payload.items[0]!,{evidence_refs:[receipt.material_ref],read_receipt_refs:["read:delivery"],supporting_locations:[{material_ref:receipt.material_ref,receipt_ref:"read:delivery",start_line:1,end_line:receipt.content.split("\n").length}]});
  };
  b.materials.push(receipt);b.request_items[0]!.kind=receipt.kind;update();
  assert.equal(evidenceProposalError(b,s,p),null);
  body.external_message_id="52";update();assert.equal(evidenceProposalError(b,s,p),"DELIVERY_LINK_MISMATCH");
  body.external_message_id=0;update();assert.equal(evidenceProposalError(b,s,p),"DELIVERY_LINK_MISMATCH");
});
test("动作可行性：未读匹配原件不生成PROPOSE，READ只提供请求匹配材料",()=>{
  const b=evidenceFixture(),s=evidenceState();
  const unrelated=structuredClone(b.materials[0]!);unrelated.material_ref="archive:other-job";unrelated.provenance.job_id="other-job";b.materials.push(unrelated);
  const view=contextView(b,s),schema=evidenceModelSchema(b,s);
  assert.deepEqual(view.allowed_actions,["READ","CLARIFY","STOP"]);
  assert.deepEqual((view.material_index as {material_ref:string}[]).map(m=>m.material_ref),["archive:draft"]);
  assert.equal((view.authorized_archive as {registered_material_count:number}).registered_material_count,2);
  const branches=schema.oneOf as {properties:{action_kind:{const:string};payload:unknown}}[];
  assert.equal(branches.some(b=>b.properties.action_kind.const==="PROPOSE_EVIDENCE_RESPONSE"),false);
  assert.equal(JSON.stringify(branches.find(b=>b.properties.action_kind.const==="READ")).includes("other-job"),false);
  const read={schema_version:2 as const,proposal_id:"c5adfd90-895a-4b74-a84d-000000000001",based_on_decision_revision:1,candidate_epoch:1,context_view_ref:"context:1",
    action_kind:"READ" as const,unresolved_questions:[],rationale:"说明",expected_information:"原件",payload:{material_ref:unrelated.material_ref,start_line:1,end_line:1}};
  assert.equal(evidenceProposalError(b,s,read),"MATERIAL_NOT_RELEVANT_TO_REQUEST");
});
test("固定档案没有请求的原始模型响应：允许直接说明缺口，不提供无关READ",()=>{
  const b=evidenceFixture(),s=evidenceState();b.request_items=b.request_items.filter(i=>i.kind==="MODEL_RAW_RESPONSE");
  const view=contextView(b,s);assert.deepEqual(view.allowed_actions,["CLARIFY","PROPOSE_EVIDENCE_RESPONSE","STOP"]);
  assert.deepEqual(view.material_index,[]);assert.equal(b.materials.length,1);
  const status=(view.request_item_status as {registered_count:number;allowed_dispositions:string[]}[])[0]!;
  assert.equal(status.registered_count,0);assert.deepEqual(status.allowed_dispositions,["UNAVAILABLE"]);
  const p=evidenceProposal(b,s);const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...body}=p;
  const validate=new Ajv2020({strict:true}).compile(evidenceModelSchema(b,s));assert.equal(validate(body),true);
  assert.equal(evidenceProposalError(b,s,p),null);
});
test("已读后逐项Schema绑定当前item、material、receipt及区间，伪造引用不能生成",()=>{
  const {b,s,p}=setup();const {schema_version,proposal_id,based_on_decision_revision,candidate_epoch,context_view_ref,...body}=p;
  const validate=new Ajv2020({strict:true}).compile(evidenceModelSchema(b,s));assert.equal(validate(body),true);
  for(const field of ["evidence_refs","read_receipt_refs"] as const) {
    const changed=structuredClone(body);changed.payload.items[0]![field]=["invented:reference"];assert.equal(validate(changed),false,field);
  }
  const changed=structuredClone(body);changed.payload.items[0]!.supporting_locations[0]!.end_line=1;assert.equal(validate(changed),false);
  const status=(contextView(b,s).request_item_status as {allowed_dispositions:string[]}[])[0]!;
  assert.deepEqual(status.allowed_dispositions,["PROVIDED","PARTIAL"]);
});
test("冲突目录需读完所有匹配原件；人答与旧receipt仅历史导航，不能解锁当前PROPOSE",()=>{
  const {b,s}=setup(),second=structuredClone(b.materials[0]!);second.material_ref="archive:second";second.content+="\n";second.sha256=sha(second.content);b.materials.push(second);
  assert.equal((contextView(b,s).allowed_actions as string[]).includes("PROPOSE_EVIDENCE_RESPONSE"),false);
  s.read_receipts.push({...s.read_receipts[0]!,material_ref:second.material_ref,source_sha256:second.sha256,receipt_ref:"read:second",end_line:second.content.split("\n").length});
  const view=contextView(b,s);assert.equal((view.allowed_actions as string[]).includes("PROPOSE_EVIDENCE_RESPONSE"),true);
  assert.deepEqual((view.request_item_status as {allowed_dispositions:string[]}[])[0]!.allowed_dispositions,["CONFLICTING","PARTIAL"]);
  const old=evidenceFixture(),fresh=evidenceState();old.continuation={predecessor_run_id:s.run_id,predecessor_request_spec_revision:1,
    read_receipt_refs:["read:old-run"],remaining_gaps:["请确认阶段"],human_answer:"请按after阶段核对"};
  const parsed=parseEvidenceReviewInput(old);assert.deepEqual(parsed.continuation,old.continuation);
  assert.equal((contextView(parsed,fresh).allowed_actions as string[]).includes("PROPOSE_EVIDENCE_RESPONSE"),false);
  assert.equal(JSON.stringify(evidenceModelSchema(parsed,fresh)).includes("read:old-run"),false);
  delete old.continuation;const originalDigest=evidenceReviewDigest(old);assert.equal(evidenceReviewDigest(parseEvidenceReviewInput(old)),originalDigest);
});
