import assert from "node:assert/strict";
import test from "node:test";
import {expandLocalCodexEdits} from "./codex-local-provider.js";

const file={path:"src/lease.py",source:"def delay():\n    return base_ms * 12\n",sha256:"a".repeat(64)};

test("Codex 提交准确文本位置，可信宿主只还原获批文件",()=>{
  const result=expandLocalCodexEdits({outcome:"PROPOSE_CHANGES",reason:"还原计算约束",
    edits:[{path:file.path,before:"base_ms * 12",after:"base_ms"}]},[file]);
  assert.deepEqual(result,{outcome:"PROPOSE_CHANGES",reason:"还原计算约束",
    edits:[{path:file.path,content:"def delay():\n    return base_ms\n"}]});
  assert.deepEqual(expandLocalCodexEdits({outcome:"SCOPE_CHANGE",reason:"需要其他批准文件",edits:[]},[file]),
    {outcome:"SCOPE_CHANGE",reason:"需要其他批准文件",edits:[]});
});

test("Code proposal 拒绝文件越界、重复文本位置和没有编辑的变更",()=>{
  const proposal=(path:string,before:string,after:string)=>({outcome:"PROPOSE_CHANGES",reason:"边界测试",edits:[{path,before,after}]});
  assert.throws(()=>expandLocalCodexEdits(proposal("src/elsewhere.py","base_ms * 12","base_ms"),[file]),/REPAIR_CODEX_EDIT_OUTSIDE_SCOPE/);
  assert.throws(()=>expandLocalCodexEdits(proposal(file.path,"e","j"),[file]),/REPAIR_CODEX_EDIT_NOT_UNIQUE/);
  assert.throws(()=>expandLocalCodexEdits(proposal(file.path,"base_ms","base_ms"),[file]),/REPAIR_CODEX_EDIT_INVALID/);
  assert.throws(()=>expandLocalCodexEdits({outcome:"PROPOSE_CHANGES",reason:"要求批准变更",edits:[]},[file]),/REPAIR_CODEX_SCHEMA_INVALID/);
});
