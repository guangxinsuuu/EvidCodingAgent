import assert from "node:assert/strict";
import {test} from "node:test";
import type {Json} from "@egap/verify-runtime/review-inputs";
import {auditNativePhaseOutcome} from "./phase-outcome-audit.js";
import {findingFixture} from "./phase-finding-test-fixtures.js";

test("评估用原 B/C 比较独立计分两个方向；错预测不会改变规则断言或取得候选覆盖",async()=>{
  const f=findingFixture(),audit=auditNativePhaseOutcome(await f.assemble());
  assert.equal(audit.status,"OBSERVED_PAIR");
  assert.equal(audit.rule_expected_main,true);
  assert.deepEqual(audit.observations,[
    {side:"baseline",main:true,control:true,forecast_main:false,forecast_matches:false,assertion_satisfied:true,
      qa_result:"PASS_SCOPED_DETERMINISTIC_CHECKS"},
    {side:"candidate",main:false,control:true,forecast_main:true,forecast_matches:false,assertion_satisfied:false,qa_result:"FAIL"},
  ]);
  assert.equal(audit.full_requirement_verified,false);
});

test("原证据不完整时，保留已观测侧和缺项，停止预测计分；配对摘要不能覆盖独立 QA 观察",async()=>{
  const f=findingFixture(),evidence=f.original.evidence as Json,comparison=evidence.comparison as Json;
  const candidate=(evidence.sides as Json).candidate as Json,observation=candidate.plan_observations as Json;
  const outcomes=comparison.actual as Json;
  outcomes.candidate={main:null,control:true};
  observation.actual=outcomes.candidate;
  candidate.scoped_result="INCOMPLETE";
  comparison.status="INCOMPLETE_PAIR";
  const audited=auditNativePhaseOutcome(await f.assemble());
  assert.equal(audited.status,"INCOMPLETE_PAIR");
  assert.deepEqual(audited.observations?.map(row=>[row.main,row.control,row.assertion_satisfied,row.forecast_matches]),
    [[true,true,null,null],[null,true,null,null]]);
  outcomes.candidate={main:false,control:true};
  assert.deepEqual(auditNativePhaseOutcome(await f.assemble()),{status:"NATIVE_PAIR_SCOPE_CONFLICT"});
});
