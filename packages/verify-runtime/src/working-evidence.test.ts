import assert from "node:assert/strict";
import {test} from "node:test";
import {reviewWorkingEvidence,verifiedReadReceipt,workingEvidenceBytes} from "./working-evidence.js";
import {contextView,contextRef} from "./context.js";
import {reviewPlanBasis,reviewObservationBasis,expandReviewModelBody} from "./review-profile.js";
import {investigationReadCatalog} from "./investigation-reading.js";
import {sha,digest,type Json,type Material,type ReleaseBundle,type RunState} from "./types.js";

/** 精确的合成原件与回执：不执行被测产品，也不将这份输入当成模型质量评测。 */
function fixture() {
  const material=(ref:string,kind:string,content:string):Material=>({material_ref:ref,kind,title:ref,path:ref,
    git_commit:kind==="REGISTERED_RULE_EXCERPT" ? "c".repeat(40) : "b".repeat(40),content,sha256:sha(content)});
  const rule=material("rule:R6","REGISTERED_RULE_EXCERPT","规则原文必须保留，不允许模型重写。"),
    first=material("candidate:first","CANDIDATE_SOURCE","# first\n"+"a".repeat(9300)),
    second=material("candidate:second","CANDIDATE_SOURCE","# second\n"+"b".repeat(9300));
  const materials=[rule,first,second];
  const bundle:ReleaseBundle={schema_version:2,task_mode:"RELEASE_VERIFICATION",scope:"LOCAL_SYNTHETIC_PLANNING",
    input_provenance:"CALIBRATION_SYNTHETIC",goal:"协议测试",baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
    catalog_commit:"c".repeat(40),catalog_basis_commit:"c".repeat(40),requirement_refs:["R6"],changes:[],materials,
    catalog:{status:"DRAFT",requirements:[{id:"R6",material_ref:rule.material_ref}],capabilities:[],scenarios:[],sources:[]},
    gaps:[],current_candidate_coverage:[],evaluation_status:"NOT_RUN"};
  const receipt=(m:Material,index:number):Json=>({status:"COMPLETED",receipt_ref:"read:"+index,material_ref:m.material_ref,
    candidate_epoch:1,git_commit:m.git_commit,source_sha256:m.sha256,fragment_sha256:m.sha256,
    start_line:1,end_line:m.content.split("\n").length,content:m.content,proves_current_business_behavior:false});
  const state:RunState={run_id:"11111111-1111-4111-8111-111111111111",candidate_epoch:1,status:"ACTIVE",stop_reason:null,
    config_digest:"test",event_seq:0,decision_basis_revision:4,model_calls_used:4,reads_used:3,no_progress:0,
    limits:{model_calls:10,reads:4,no_progress:3,plan_repairs:2},hypotheses:[],latest_feedback:null,
    review_planning_mode:"CAPABILITY_FIRST",read_receipts:materials.map(receipt)};
  return {bundle,state,rule,first,second,receipt};
}

test("工作证据保留规则和最近原文，只分页可精确回放的旧正文；不改账本/观察依据",()=>{
  const f=fixture(),before=digest(f),basis=reviewPlanBasis(f.bundle,f.state),observation=reviewObservationBasis(f.bundle,f.state);
  const view=reviewWorkingEvidence(f.bundle,f.state);
  assert.equal(view.receipts[0]!.content,f.rule.content);assert.equal(view.receipts[2]!.content,f.second.content);
  assert.equal(view.receipts[1]!.content,undefined);assert.equal(view.receipts[1]!.body_status,"OMITTED_RECALL_AVAILABLE");
  assert.equal(view.recall_windows.length,1);assert.equal(view.recall_windows[0]!.receipt_ref,"read:1");
  assert.ok(Number(view.memory!.retained_body_receipt_bytes)<=workingEvidenceBytes);
  assert.equal(digest(f),before);assert.equal(reviewPlanBasis(f.bundle,f.state),basis);assert.equal(reviewObservationBasis(f.bundle,f.state),observation);
});

test("明确回看在后续决策中保持焦点，换正文不产生新观察或改变计划依据",()=>{
  const f=fixture(),oldBasis=reviewPlanBasis(f.bundle,f.state),oldContext=contextRef(f.bundle,f.state);
  f.state.working_evidence_focus="read:1";
  const view=reviewWorkingEvidence(f.bundle,f.state);
  assert.equal(view.receipts[1]!.content,f.first.content);assert.equal(view.receipts[2]!.content,undefined);
  assert.equal(reviewPlanBasis(f.bundle,f.state),oldBasis);assert.notEqual(contextRef(f.bundle,f.state),oldContext);
  f.state.latest_feedback={status:"CAPABILITY_SELECTED"};
  assert.equal(reviewWorkingEvidence(f.bundle,f.state).memory!.active_receipt_ref,"read:1");
  f.state.working_evidence_focus="read:unavailable";
  assert.equal(reviewWorkingEvidence(f.bundle,f.state).memory!.active_receipt_ref,"read:2");
});

test("UNKNOWN、错候选、错摘要/坐标/重复回执不得被隐藏或开放回看",()=>{
  for(const mutate of [
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts[1]!.status="UNKNOWN";},
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts[1]!.candidate_epoch=2;},
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts[1]!.source_sha256="0".repeat(64);},
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts[1]!.fragment_sha256="0".repeat(64);},
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts[1]!.start_line=2;},
    (f:ReturnType<typeof fixture>)=>{f.first.content+=" changed";},
    (f:ReturnType<typeof fixture>)=>{f.state.read_receipts.push({...f.state.read_receipts[1]});},
  ]) {
    const f=fixture();mutate(f);const view=reviewWorkingEvidence(f.bundle,f.state);
    assert.equal(verifiedReadReceipt(f.bundle,f.state,f.state.read_receipts[1]!),undefined);
    assert.equal(view.receipts[1]!.content,f.state.read_receipts[1]!.content);
    assert.ok(!view.recall_windows.some(w=>w.receipt_ref==="read:1"));
  }
});

test("规则与当前业务观察超过软预算仍完整保留，明确报告溢出而不暗删依据",()=>{
  const f=fixture();f.first.kind="REGISTERED_RULE_EXCERPT";f.second.kind="CURRENT_PHASE_RESULT";
  const view=reviewWorkingEvidence(f.bundle,f.state);
  assert.equal(view.recall_windows.length,0);assert.ok(view.receipts.every(r=>typeof r.content==="string"));
  assert.equal(view.memory!.status,"PINNED_BODIES_EXCEED_SOFT_LIMIT");
  assert.equal(view.memory!.limit_kind,"SOFT_RECEIPT_VIEW_BYTES_NOT_TOKEN_CONTEXT_LIMIT");
});

test("回看菜单与原生生成/接收共用精确引用，不能跨 Run/epoch/B/C/原件或夹带坐标",()=>{
  const f=fixture(),w=investigationReadCatalog(f.bundle,f.state,[]).find(w=>w.purpose==="RECALL_RECEIPT")!;
  const body={action_kind:"READ",payload:{window_ref:w.window_ref}},before=digest(body);
  assert.deepEqual(expandReviewModelBody(body,f.bundle,f.state,[]).payload,{material_ref:f.first.material_ref,start_line:1,end_line:2});
  assert.equal(digest(body),before);
  // 此最小任务没有真实要求授权，原生工具动作可关闭；引用仍绝不扩大窗口范围。
  for(const mutate of [
    (g:ReturnType<typeof fixture>)=>{g.state.run_id="22222222-2222-4222-8222-222222222222";},
    (g:ReturnType<typeof fixture>)=>{g.state.candidate_epoch++;},
    (g:ReturnType<typeof fixture>)=>{g.bundle.baseline_sha="e".repeat(40);},
    (g:ReturnType<typeof fixture>)=>{g.bundle.candidate_sha="e".repeat(40);},
    (g:ReturnType<typeof fixture>)=>{g.first.sha256="e".repeat(64);},
    (g:ReturnType<typeof fixture>)=>{g.state.working_evidence_focus="read:1";},
  ]) {const g=fixture();mutate(g);assert.deepEqual(expandReviewModelBody(body,g.bundle,g.state,[]).payload,body.payload);}
  const mixed={action_kind:"READ",payload:{window_ref:w.window_ref,start_line:1}};
  assert.deepEqual(expandReviewModelBody(mixed,f.bundle,f.state,[]).payload,mixed.payload);
});

test("缓存回执在反馈中只导航原件，差异/未知反馈不被当作重复正文删除",()=>{
  const f=fixture(),r=f.state.read_receipts[1]!;f.state.working_evidence_focus=String(r.receipt_ref);
  f.state.latest_feedback={status:"CACHE_REUSED",original_operation_id:"op:1",result:r};
  let feedback=contextView(f.bundle,f.state).latest_feedback as Json;
  assert.equal(feedback.result,undefined);assert.equal(feedback.receipt_ref,r.receipt_ref);assert.equal(feedback.new_evidence,false);
  f.state.latest_feedback={...f.state.latest_feedback,result:{...r,content:"different"}};
  feedback=contextView(f.bundle,f.state).latest_feedback as Json;
  assert.equal((feedback.result as Json).content,"different");
});

test("历史 DIRECT_DRAFT 不启用正文分页或回看协议",()=>{
  const f=fixture();f.state.review_planning_mode="DIRECT_DRAFT";
  const view=reviewWorkingEvidence(f.bundle,f.state);
  assert.equal(view.memory,null);assert.equal(view.recall_windows.length,0);assert.ok(view.receipts.every(r=>typeof r.content==="string"));
});
