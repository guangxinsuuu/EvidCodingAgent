import assert from "node:assert/strict";
import {test} from "node:test";
import {buildKeyProbeTask,digest,keyProbeFacts} from "@egap/verify-runtime/review-inputs";
import {projectKeyProbe} from "./r6-key-probe-source.js";
import {keyProbeFixture} from "./r6-key-probe-test-fixture.js";

test("按两侧同一输入及实际原件计算差异；保存查询零行后的产品返回",()=>{
  const f=keyProbeFixture(),facts=keyProbeFacts(f.raw),task=buildKeyProbeTask(f.raw);
  assert.deepEqual([facts.method_calls,facts.product_selects,facts.matched_controls,facts.scoped_counterexamples.length],[24,36,12,1]);
  assert.deepEqual(facts.rows[5]!.lookup_rows,[1,0]);assert.equal(facts.rows[5]!.observed,"J1");
  assert.equal(facts.scoped_counterexamples[0]!.observed,"OTHER_J2");assert.equal(facts.final_eligible,false);
  assert.deepEqual(facts.current_candidate_coverage,[]);assert.equal(task.materials.length,1);
  const row=f.result.rows[20]!;row.observed="J1";row.matched=true;
  assert.equal(keyProbeFacts(projectKeyProbe(f.source,f.plan,f.result,f.planSha,digest(f.result))).scoped_counterexamples.length,0);
});

test("错误的 SQL、阶段、条件、来源或扩大覆盖均拒绝进入 Graph",()=>{
  const mutations:Array<(f:ReturnType<typeof keyProbeFixture>)=>void>=[
    f=>{f.result.rows[4]!.queries[1]!.query_sha256=f.result.rows[0]!.queries[1]!.query_sha256;},
    f=>{f.result.rows[2]!.queries[0]!.row_count=1;},f=>{f.result.rows.pop();},
    f=>{f.result.fixture_observations[0]!.after_sha256=digest("changed");},f=>{f.result.rows.reverse();},
    f=>{f.result.final_eligible=true;},f=>{f.result.rows[20]!.matched=true;},
    f=>{f.result.plan_sha256=digest("different");},
  ];
  for(const mutate of mutations){const f=keyProbeFixture();mutate(f);
    assert.throws(()=>projectKeyProbe(f.source,f.plan,f.result,f.planSha,digest(f.result)),/MATCHED_KEY_PROBE/);}
  const f=keyProbeFixture();assert.throws(()=>projectKeyProbe({...f.source,receipt_ref:"read:other"},f.plan,f.result,f.planSha,f.resultSha),/SOURCE_CHANGED/);
  const {material_sha256:_pin,...raw}=f.raw;const changed={...raw,full_service_dispatched:true};
  assert.throws(()=>buildKeyProbeTask({...changed,material_sha256:digest(changed)}),/MATCHED_KEY_PROBE_INVALID/);
});
