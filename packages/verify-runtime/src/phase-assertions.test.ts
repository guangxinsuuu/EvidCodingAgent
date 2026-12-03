import assert from "node:assert/strict";
import { test } from "node:test";
import { phaseContract } from "./capability-authority.js";
import { bindPhaseAssertion, phaseAssertionPolicy as policy, validatePhaseAssertionPolicy } from "./phase-assertions.js";
import type { ReleaseBundle } from "./types.js";

function bundle():ReleaseBundle {return {materials:[{material_ref:policy.material_ref,kind:policy.source_kind,
  content:policy.source_fragment,sha256:policy.source_fragment_sha256}],planning_contracts:[phaseContract]} as ReleaseBundle;}

test("外置断言只绑定准确 R6 原文和阶段能力，不给 R3 推造期望",()=>{
  validatePhaseAssertionPolicy(phaseContract);
  for(const field of ["new_job_created","retry_reused","old_context_unchanged"]){
    const result=bindPhaseAssertion(bundle(),"R6",field);assert.equal(result.status,"BOUND");
    if(result.status !== "BOUND")throw new Error("fixture");
    assert.equal(result.assertion.expected_value,"true");assert.equal(result.assertion.authority_scope,"LOCAL_CALIBRATION");
    assert.equal(result.assertion.coverage_claim,"SCOPED_OBSERVATION_ONLY");
  }
  assert.equal(bindPhaseAssertion(bundle(),"R3","final_eligibility").status,"NOT_APPLICABLE");
});
test("原文、声明摘要、同名重复材料或能力变化不能套用旧规则断言",()=>{
  for(const mutate of [(b:ReleaseBundle)=>{b.materials[0]!.content+=" changed";},
    (b:ReleaseBundle)=>{b.materials[0]!.sha256="a".repeat(64);},
    (b:ReleaseBundle)=>{b.materials.push({...b.materials[0]!});},
    (b:ReleaseBundle)=>{b.planning_contracts=[];}]){
    const b=bundle();mutate(b);assert.equal(bindPhaseAssertion(b,"R6","new_job_created").status,"SOURCE_MISMATCH");
  }
  assert.throws(()=>validatePhaseAssertionPolicy({...phaseContract,id:"forged"}),/PHASE_ASSERTION_AUTHORITY_DRIFT/);
});
