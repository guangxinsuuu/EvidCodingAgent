import assert from "node:assert/strict";
import {test} from "node:test";
import {compactStructureReceipt,decodeStructureTable} from "./structure-context.js";
import {sha,type Json,type Material} from "./types.js";

function fixture() {
  const records:Json[]=[{schema_version:1,authority:"STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF"},
    ...Array.from({length:45},(_,i)=>({enclosing:[{line:10,branch:i%2?"IF_TRUE":"IF_FALSE"}],
      expression:`value_${i} = evidence.get("迟到用量", None)`,expression_truncated:false,kind:"ASSIGN",line:i+11})),
    {status:"NOT_ESTABLISHED",gap:"UNOBSERVED_DELIVERY"}];
  const content=records.map(row=>JSON.stringify(row)).join("\n")+"\n";
  const material:Material={material_ref:"structure:review.py",kind:"STATIC_SOURCE_STRUCTURE",path:"review.py",title:"结构",
    content,sha256:sha(content),git_commit:"a".repeat(40)};
  const receipt:Json={status:"COMPLETED",receipt_ref:"read:one",material_ref:material.material_ref,
    source_sha256:material.sha256,git_commit:material.git_commit,content,start_line:1,end_line:records.length+1,
    fragment_sha256:sha(content),proves_current_business_behavior:false};
  return {records,material,receipt};
}

test("结构表逐字还原顺序、Unicode、分支和未知状态；源回执与摘要不变",()=>{
  const f=fixture(),before=structuredClone(f),view=compactStructureReceipt(f.receipt,f.material);
  assert.equal(view.content,undefined);
  assert.equal(decodeStructureTable(view.content_view as Parameters<typeof decodeStructureTable>[0]),f.receipt.content);
  assert.equal(view.fragment_sha256,f.receipt.fragment_sha256);
  assert.equal(view.proves_current_business_behavior,false);
  assert.equal(view.content_preservation,"EXACT_ROUND_TRIP_VERIFIED_NOT_A_SUMMARY");
  assert.ok(JSON.stringify(view).includes("UNOBSERVED_DELIVERY"));
  assert.ok(Buffer.byteLength(JSON.stringify(view))<Buffer.byteLength(JSON.stringify(f.receipt))*0.7);
  assert.deepEqual(f,before);
});

test("片段保持原材料行范围和末尾空行，不把分页当成整份来源已读",()=>{
  const f=fixture(),lines=f.material.content.split("\n"),content=lines.slice(5,25).join("\n");
  Object.assign(f.receipt,{content,start_line:6,end_line:25,fragment_sha256:sha(content)});
  const view=compactStructureReceipt(f.receipt,f.material);
  assert.equal(view.start_line,6);assert.equal(view.end_line,25);
  assert.equal(decodeStructureTable(view.content_view as Parameters<typeof decodeStructureTable>[0]),content);
  assert.equal((view.content_view as Json).trailing_empty_lines,0);
});

test("身份、片段、来源状态不符时不制造结构化可信视图",()=>{
  for(const change of [{status:"UNKNOWN"},{git_commit:"b".repeat(40)},{fragment_sha256:"0".repeat(64)},
    {source_sha256:"0".repeat(64)},{start_line:0},{end_line:900},{content:"different"}]) {
    const f=fixture();Object.assign(f.receipt,change);
    assert.equal(compactStructureReceipt(f.receipt,f.material),f.receipt);
  }
  const f=fixture();f.material.content+="drift";
  assert.equal(compactStructureReceipt(f.receipt,f.material),f.receipt);
});

test("规则、源码和 QA 正文不压缩；非 canonical JSON、重复键和小片段保留原文",()=>{
  for(const kind of ["REGISTERED_RULE_EXCERPT","BASELINE_SOURCE","CANDIDATE_SOURCE","PHASE_QA_RESULT"]) {
    const f=fixture();f.material.kind=kind;
    assert.equal(compactStructureReceipt(f.receipt,f.material),f.receipt);
  }
  for(const content of ['{"a":1,"a":2}\n'.repeat(25),' {"a":1}\n'.repeat(25),'{"small":true}',
    '{"a":1}\n\n{"a":2}', '{"a":9007199254740993}\n'.repeat(25)]) {
    const f=fixture();Object.assign(f.material,{content,sha256:sha(content)});
    Object.assign(f.receipt,{content,source_sha256:sha(content),fragment_sha256:sha(content),end_line:content.split("\n").length});
    assert.equal(compactStructureReceipt(f.receipt,f.material),f.receipt);
  }
});

test("特殊键只作为数据往返；表不能改变对象原型或省略嵌套值",()=>{
  const f=fixture();
  const row='{"__proto__":{"polluted":"no"},"value":[null,false,0,"",{"a":"quote\\\""}]}';
  const content=Array.from({length:40},()=>row).join("\n");
  Object.assign(f.material,{content,sha256:sha(content)});
  Object.assign(f.receipt,{content,source_sha256:sha(content),fragment_sha256:sha(content),end_line:40});
  const view=compactStructureReceipt(f.receipt,f.material);
  assert.equal(decodeStructureTable(view.content_view as Parameters<typeof decodeStructureTable>[0]),content);
  assert.equal(({} as Json).polluted,undefined);
});
