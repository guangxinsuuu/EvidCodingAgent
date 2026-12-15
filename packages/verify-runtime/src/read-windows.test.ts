import assert from "node:assert/strict";
import {test} from "node:test";
import {materialReadWindows,readWindowGaps} from "./read-windows.js";
import {sha,type Material,type ReleaseBundle,type RunState} from "./types.js";

function fixture() {
  const source:Material={material_ref:"candidate:changed.py",kind:"CANDIDATE_SOURCE",path:"changed.py",title:"changed.py",
    content:Array.from({length:260},(_,i)=>"line "+(i+1)).join("\n"),git_commit:"b".repeat(40),sha256:"c".repeat(64)};
  const structure:Material={...source,kind:"STATIC_SOURCE_STRUCTURE",material_ref:"structure:changed.py",content:[
    {},{side:"baseline"},{scope:"Store.accept",start_line:138,end_line:206},{line:150,kind:"RETURN"},
    {side:"candidate"},{same_baseline_rows:[1,2]}].map(row=>JSON.stringify(row)).join("\n")};
  const bundle:Pick<ReleaseBundle,"changes"|"materials">={materials:[source,structure],changes:[{candidate_material_ref:source.material_ref,source_structure_material_ref:structure.material_ref}]};
  return {source,structure,bundle,state:{read_receipts:[]} as Pick<RunState,"read_receipts">};
}

test("跨文件调用窗口绑定完整结构回执和同版本原文；没有调用者的 READ 不计为已有观察",()=>{
  const f=fixture(),other={...f.source,path:"service.py",material_ref:"candidate:service.py",
    content:"def run():\n    prior = store.lookup(key)\n    if prior: return prior\n    return new()"};
  other.sha256=sha(other.content);f.bundle.materials.push(other);
  const original=f.structure.content,hint={kind:"TYPED_CALLSITE_NAVIGATION",authority:"STATIC_SOURCE_WINDOW_ONLY",
    target_scope:"Ledger.lookup",caller_scope:"Service.run",source_side:"candidate",material_ref:other.material_ref,
    git_commit:other.git_commit,source_sha256:other.sha256,start_line:2,end_line:3,fragment_sha256:sha(other.content.split("\n").slice(1,3).join("\n"))};
  const install=(row:unknown)=>{
    f.structure.content=original+"\n"+JSON.stringify(row);f.structure.sha256=sha(f.structure.content);
    return {status:"COMPLETED",material_ref:f.structure.material_ref,git_commit:f.structure.git_commit,source_sha256:f.structure.sha256};
  };
  const first=install(hint),last=f.structure.content.split("\n").length;
  const windows=()=>materialReadWindows(f.bundle,f.state,other);
  assert.equal(windows()[0]!.purpose,"REMAINING_SOURCE");
  f.state.read_receipts=[{...first,start_line:1,end_line:last-1}];
  assert.equal(windows()[0]!.purpose,"REMAINING_SOURCE");
  f.state.read_receipts.push({...first,start_line:last,end_line:last});
  assert.deepEqual(windows()[0],{start_line:2,end_line:3,purpose:"TYPED_CALLSITE",scope:"Service.run → Ledger.lookup"});
  assert.equal(f.state.read_receipts.some(r=>r.material_ref===other.material_ref),false);
  for(const changed of [{git_commit:"c".repeat(40)},{fragment_sha256:"d".repeat(64)},{source_side:"baseline"},{end_line:10}]) {
    const receipt=install({...hint,...changed});f.state.read_receipts=[{...receipt,start_line:1,end_line:last}];
    assert.equal(windows()[0]!.purpose,"REMAINING_SOURCE");
  }
});

test("变化函数在原生可读窗口首位，剩余源码完整保留且无重复行",()=>{
  const f=fixture(), windows=materialReadWindows(f.bundle,f.state,f.source);
  assert.deepEqual(windows[0],{start_line:138,end_line:206,purpose:"CHANGED_FUNCTION",scope:"Store.accept"});
  const lines=windows.flatMap(w=>Array.from({length:w.end_line-w.start_line+1},(_,i)=>w.start_line+i));
  assert.equal(new Set(lines).size,260);assert.equal(lines.length,260);
  assert.ok(windows.slice(1).every(w=>w.purpose==="REMAINING_SOURCE"));
});

test("Unicode 字节上限与 200 行同时满足；超长单行不截断冒充完整读取",()=>{
  const f=fixture();f.source.content=Array.from({length:410},()=>"用量".repeat(400)).join("\n");
  const windows=materialReadWindows(f.bundle,f.state,f.source), source=f.source.content.split("\n");
  for(const window of windows) {
    assert.ok(window.end_line-window.start_line<200);
    assert.ok(Buffer.byteLength(source.slice(window.start_line-1,window.end_line).join("\n"))<=12000);
  }
  assert.equal(windows.reduce((n,w)=>n+w.end_line-w.start_line+1,0),410);
  f.source.content="a".repeat(12001)+"\n可读行";
  assert.deepEqual(materialReadWindows(f.bundle,f.state,f.source),[{start_line:2,end_line:2,purpose:"REMAINING_SOURCE"}]);
  assert.equal(readWindowGaps(f.source)[0]!.start_line,1);
});

test("已读区间按并集扣除；UNKNOWN 不算观察，新窗口也不越过已读段",()=>{
  const f=fixture();f.state.read_receipts=[{status:"COMPLETED",material_ref:f.source.material_ref,start_line:145,end_line:160},
    {status:"UNKNOWN",material_ref:f.source.material_ref,start_line:170,end_line:180}];
  const windows=materialReadWindows(f.bundle,f.state,f.source);
  assert.ok(windows.some(w=>w.start_line<=175 && w.end_line>=175));
  assert.ok(windows.every(w=>w.end_line<145 || w.start_line>160));
  assert.equal(windows.reduce((n,w)=>n+w.end_line-w.start_line+1,0),244);
});

test("损坏结构引用、错误坐标和任意文本只能失去导航，不能扩大原件范围",()=>{
  const f=fixture();
  for(const content of ['not json',[{}, {side:"baseline"}, {scope:"Bad",start_line:1,end_line:99999},
    {side:"candidate"},{same_baseline_rows:[1,1]}].map(row=>JSON.stringify(row)).join("\n"),
    [{},{side:"candidate"},{same_baseline_rows:[-1,999999]}].map(row=>JSON.stringify(row)).join("\n")]) {
    f.structure.content=content;
    const windows=materialReadWindows(f.bundle,f.state,f.source);
    assert.ok(windows.every(w=>w.purpose==="REMAINING_SOURCE" && w.start_line>=1 && w.end_line<=260));
  }
});

test("被词法引用的辅助函数有独立准确窗口；其他定义和模块剩余行仍完整可读",()=>{
  const f=fixture(),records=f.structure.content.split("\n").map(line=>JSON.parse(line));
  records[0].definition_index={candidate:{authority:"LEXICAL_NAME_MATCH_NOT_RESOLVED_CALL_GRAPH",definitions:[
    {scope:"unrelated",start_line:20,end_line:40},{scope:"facts_digest",start_line:88,end_line:112}]}};
  records[2].called_definitions=["facts_digest"];
  f.structure.content=records.map(row=>JSON.stringify(row)).join("\n");
  const windows=materialReadWindows(f.bundle,f.state,f.source);
  assert.deepEqual(windows.slice(0,3),[
    {start_line:138,end_line:206,purpose:"CHANGED_FUNCTION",scope:"Store.accept"},
    {start_line:88,end_line:112,purpose:"RELATED_DEFINITION",scope:"facts_digest"},
    {start_line:20,end_line:40,purpose:"SOURCE_DEFINITION",scope:"unrelated"}]);
  const lines=windows.flatMap(w=>Array.from({length:w.end_line-w.start_line+1},(_,i)=>w.start_line+i));
  assert.equal(lines.length,260);assert.equal(new Set(lines).size,260);
  assert.ok(!windows.some(w=>w.start_line===1&&w.end_line===137),"不会为了 helper 把整个文件前部当成一个窗口");
  f.state.read_receipts=[{status:"COMPLETED",material_ref:f.source.material_ref,start_line:138,end_line:206}];
  assert.equal(materialReadWindows(f.bundle,f.state,f.source)[0]!.scope,"facts_digest");
});
