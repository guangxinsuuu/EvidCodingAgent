import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {phaseContract,capabilityContract,planningContractView,verifyCapabilitySource} from "./capability-authority.js";
import {capabilitySelectionCatalog} from "./capability-selection.js";
import {observationDefinitionView,observationDefinitionDigest,validateObservationDefinition} from "./observation-definitions.js";
import {Runtime} from "./runtime.js";
import {digest,type Json,type ReleaseBundle} from "./types.js";

const record=JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/phase-observation-definitions.v1.json",import.meta.url),"utf8")) as Json;
const source=readFileSync(new URL("../../../tools/platform-boundary/phase_plan.py",import.meta.url),"utf8");

test("选择与计划复核共享逐字测量定义，保留全部观察而不推荐本轮答案",()=>{
  verifyCapabilitySource();
  const original=digest(phaseContract),view=observationDefinitionView(phaseContract)!;
  const snippets=view.excerpts as Json[];
  assert.match(String(snippets.at(-1)!.content),/case\["j1"\] != case\["j2"\]/);
  assert.match(String(snippets.at(-1)!.content),/case\["before"\]\["context"\] == case\["old_after"\]\["context"\]/);
  assert.equal(view.authority,"INSTALLED_TOOL_SOURCE_EXCERPTS_NOT_EXPERIMENT_RESULTS");
  assert.equal(view.expected_value,undefined);assert.equal(view.candidate_result,undefined);
  assert.equal((view.output_fields as string[]).length,5);
  const bundle={planning_contracts:[phaseContract]} as ReleaseBundle;
  assert.deepEqual(capabilitySelectionCatalog(bundle)[0]!.observation_definition,view);
  assert.deepEqual(planningContractView(phaseContract).observation_definition,view);
  assert.equal(digest(phaseContract),original,"工具说明不改写可执行合同或业务断言");
  assert.equal(observationDefinitionView(capabilityContract),undefined);
  (view.output_fields as string[]).push("invented_field");
  assert.equal((observationDefinitionView(phaseContract)!.output_fields as string[]).length,5,"调用者修改视图不能改写安装登记件");
});

test("运行恢复身份绑定测量登记件与投影模块，说明变化也需要新实现身份",async()=>{
  const runtime=new Runtime({databaseUrl:"postgresql://unused@127.0.0.1:1/unused",plannerPrompt:"protocol test",
    model:{endpoint:"http://127.0.0.1:11434",name:"test:model",digest:"a".repeat(64),timeoutMs:1000,maxOutputTokens:128}});
  try{
    assert.equal(runtime.identities.observation_definition_sha256,observationDefinitionDigest);
    assert.equal(observationDefinitionDigest,digest(record));
    assert.match(String((runtime.identities.module_sha256 as Json)["observation-definitions.js"]),/^[a-f0-9]{64}$/);
  }finally{await runtime.close();}
});

test("合同、实物或片段漂移拒绝投影，不能拿旧工具说明解释新实现",()=>{
  for(const change of [
    (r:Json)=>{r.contract_digest="0".repeat(64);},
    (r:Json)=>{r.source_path="../outside";},
    (r:Json)=>{r.symbol="other_function";},
    (r:Json)=>{r.output_fields=["new_job_created"];},
    (r:Json)=>{(r.excerpts as Json[])[0]!.start_line=1;},
    (r:Json)=>{(r.excerpts as Json[])[0]!.content_sha256="0".repeat(64);},
    (r:Json)=>{(r.excerpts as Json[])[0]!.name="other";},
    (r:Json)=>{(r.excerpts as Json[]).reverse();},
    (r:Json)=>{(r.excerpts as Json[]).pop();},
  ]){
    const modified=structuredClone(record);change(modified);
    assert.throws(()=>validateObservationDefinition(phaseContract,modified,source),/OBSERVATION_DEFINITION_/);
  }
  assert.throws(()=>validateObservationDefinition(phaseContract,record,source+"# drift\n"),/SOURCE_MISMATCH/);
});
