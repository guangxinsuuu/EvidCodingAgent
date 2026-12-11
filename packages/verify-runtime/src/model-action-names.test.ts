import test from "node:test";
import assert from "node:assert/strict";
import {modelActionEncoding,modelActionName,planHandoffModelName,runtimeActionName,expandModelActionNames} from "./model-action-names.js";
import {projectDecisionPrompt} from "./decision-prompt.js";
import {capabilityFirstPrompt} from "./review-profile.js";
import {digest,type Json} from "./types.js";

test("模型别名保留原能力缺口和计划接受的账本动作",()=>{
  assert.equal(modelActionName("NOVEL_CHECK"),"DECLARE_CAPABILITY_GAP");
  assert.equal(runtimeActionName("DECLARE_CAPABILITY_GAP"),"NOVEL_CHECK");
  assert.equal(modelActionName("ACCEPT_PLAN"),planHandoffModelName);
  assert.equal(runtimeActionName(planHandoffModelName),"ACCEPT_PLAN");
  assert.equal(runtimeActionName("ACCEPT_PLAN"),"ACCEPT_PLAN");
  for(const action of ["PLAN_DRAFT","REPORT_FINDING","READ","DECLARE_REPAIR_PERMISSION"]){
    assert.equal(modelActionName(action),action);assert.equal(runtimeActionName(action),action);
  }
});
test("名称反解不改业务字段、模型文字或原文，条件分支可读旧账本名",()=>{
  const wire:Json={action_kind:"DECLARE_CAPABILITY_GAP",payload:{capability_gap:"NOVEL_CHECK is a data string",execution_authorized:true},
    rationale:"DECLARE_CAPABILITY_GAP",decision_frame:{outcome_branches:[{next_action:"DECLARE_CAPABILITY_GAP",observation:"NOVEL_CHECK"},
      {next_action:planHandoffModelName}]}};
  const before=digest(wire),full=expandModelActionNames(wire);
  assert.equal(full.action_kind,"NOVEL_CHECK");assert.deepEqual(full.payload,wire.payload);assert.equal(full.rationale,wire.rationale);
  assert.equal((((full.decision_frame as Json).outcome_branches as Json[])[0]!).next_action,"NOVEL_CHECK");
  assert.equal((((full.decision_frame as Json).outcome_branches as Json[])[0]!).observation,"NOVEL_CHECK");
  assert.equal((((full.decision_frame as Json).outcome_branches as Json[])[1]!).next_action,"ACCEPT_PLAN");
  assert.equal(digest(wire),before,"显式非法权限字段保留给共享 Schema 拒绝，不偷偷移除后接受");
});
test("畸形结构不被名称适配器补齐成合法提案",()=>{
  for(const frame of [null,[],42,{outcome_branches:"wrong"},{outcome_branches:[null,42]}]){
    assert.deepEqual(expandModelActionNames({action_kind:"READ",decision_frame:frame}),{action_kind:"READ",decision_frame:frame});
  }
});
test("完整/局部 Prompt 与原生名称一致；版本外输入不悄悄启用别名",()=>{
  const view={allowed_actions:["DECLARE_CAPABILITY_GAP","READ","STOP"],model_action_encoding:modelActionEncoding};
  const p=projectDecisionPrompt(capabilityFirstPrompt,view);
  assert.equal(p.receipt.status,"ACTION_SCOPED");assert.equal(p.receipt.action_name_encoding,modelActionEncoding);
  assert.ok(p.receipt.included_sections.includes("capability_gap"));assert.match(p.text,/DECLARE_CAPABILITY_GAP requires/);assert.doesNotMatch(p.text,/NOVEL_CHECK/);
  const changed=capabilityFirstPrompt+"\nUnrecognized mandatory section about NOVEL_CHECK.";
  const fallback=projectDecisionPrompt(changed,view);
  assert.equal(fallback.receipt.status,"FULL_POLICY_FALLBACK");
  assert.equal(fallback.text,changed.replaceAll("NOVEL_CHECK","DECLARE_CAPABILITY_GAP").replaceAll("ACCEPT_PLAN",planHandoffModelName));
  const legacy=projectDecisionPrompt(capabilityFirstPrompt,{allowed_actions:["NOVEL_CHECK","STOP"]});
  assert.match(legacy.text,/NOVEL_CHECK requires/);assert.equal(legacy.receipt.action_name_encoding,null);
});
