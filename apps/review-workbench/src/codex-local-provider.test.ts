import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import test from "node:test";
import {expandBaselineRestoreProposal,expandCheckedScopeProposal,expandCoordinateEditProposal,expandLocalCodexEdits,expandReferenceEditProposal,followUpProposalSchema,
  LocalCodexProposalPort} from "./codex-local-provider.js";
import {projectRepairEditAnchors,projectRepairEditCoordinates,projectRepairEditReferences} from "./repair-edit-context.js";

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

test("修复可以引用一条较长且确切的已批准变更，宿主保留下一行与路径",()=>{
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
  const long="    threshold = max(1, "+("configured_value + ".repeat(28))+"0)";
  const old="    threshold = configured_value";
  const source="def delay():\n"+long+"\n    return threshold\n";
  const diff="@@ -1,3 +1,3 @@\n def delay():\n-"+old+"\n+"+long+"\n     return threshold\n";
  const input:Parameters<typeof expandReferenceEditProposal>[1]={files:[{path:file.path,source,sha256:sha(source)}],
    task:{requirement_ref:"rule:test",obligation_ref:"test:delay",observation_field:"delay",expected_value:1,observed:2},
    comparison:{baseline_commit:"a".repeat(40),repair_input_commit:"b".repeat(40),retained_assertion:{},original_evidence_digest:"c".repeat(64),
      files:[{path:file.path,status:"COMPLETE",diff_sha256:sha(diff),unified_diff:diff}]}};
  assert.deepEqual(projectRepairEditAnchors(input),[]);
  const [anchor]=projectRepairEditReferences(input);
  assert.equal(anchor?.before,long+"\n");
  const body={outcome:"PROPOSE_CHANGES",reason:"缩短接管时间",edits:[{anchor_ref:anchor?.anchor_ref,after:old}]};
  assert.deepEqual(expandReferenceEditProposal(body,input),{...body,edits:[{path:file.path,content:"def delay():\n"+old+"\n    return threshold\n"}]});
  assert.throws(()=>expandReferenceEditProposal({...body,edits:[{...body.edits[0],anchor_ref:"edit-anchor:forged"}]},input),
    /REPAIR_CODEX_EDIT_REFERENCE_INVALID/);
  assert.throws(()=>expandReferenceEditProposal(body,{...input,files:[{path:file.path,source,sha256:"0".repeat(64)}]}),
    /REPAIR_CODEX_EDIT_REFERENCE_INVALID/);
});

test("重复源码按已批准 Git 位置替换，只修改选中的一处并拒绝跨候选引用",()=>{
  const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
  const exact="    return limit * 12";
  const source=`# 保留注释\ndef primary():\n${exact}\n\ndef control():\n${exact}\n`;
  const diff=`@@ -1,4 +1,4 @@\n # 保留注释\n def primary():\n-    return limit\n+${exact}\n \n`;
  const input:Parameters<typeof expandCoordinateEditProposal>[1]={files:[{path:file.path,source,sha256:sha(source)}],
    task:{requirement_ref:"rule:test",obligation_ref:"test:primary",observation_field:"bounded",expected_value:true,observed:false},
    comparison:{baseline_commit:"a".repeat(40),repair_input_commit:"b".repeat(40),retained_assertion:{},original_evidence_digest:"c".repeat(64),
      files:[{path:file.path,status:"COMPLETE",diff_sha256:sha(diff),unified_diff:diff}]}};
  assert.deepEqual(projectRepairEditReferences(input),[]);
  const [anchor]=projectRepairEditCoordinates(input);
  assert.equal(anchor?.line,3);
  const [comparison]=projectRepairEditCoordinates(input,true);
  assert.deepEqual(comparison,{...anchor,baseline_lines_in_change:["    return limit"]});
  const body={outcome:"PROPOSE_CHANGES",reason:"修复主路径的边界，保留对照",edits:[{anchor_ref:anchor?.anchor_ref,after:"    return limit"}]};
  assert.deepEqual(expandCoordinateEditProposal(body,input),{...body,edits:[{path:file.path,
    content:`# 保留注释\ndef primary():\n    return limit\n\ndef control():\n${exact}\n`}]});
  assert.deepEqual(expandCoordinateEditProposal({...body,edits:[{anchor_ref:anchor?.anchor_ref,after:"return limit"}]},input,true),
    expandCoordinateEditProposal(body,input));
  for(const after of ["    ","return limit\nreturn 0"]) {
    assert.throws(()=>expandCoordinateEditProposal({...body,edits:[{anchor_ref:anchor?.anchor_ref,after}]},input,true),
      /REPAIR_CODEX_EDIT_SINGLE_LINE_REQUIRED/);
  }
  assert.throws(()=>expandCoordinateEditProposal(body,{...input,comparison:{...input.comparison!,repair_input_commit:"d".repeat(40)}}),
    /REPAIR_CODEX_EDIT_REFERENCE_INVALID/);
  assert.throws(()=>expandCoordinateEditProposal({...body,edits:[{...body.edits[0],after:exact}]},input),/REPAIR_CODEX_EDIT_INVALID/);
  assert.throws(()=>expandCoordinateEditProposal({...body,edits:[{...body.edits[0],path:"unapproved.py"}]},input),/REPAIR_CODEX_EDIT_INVALID/);
});

test("基线对照和前次复验分别绑定编码通道，历史批准仍绑定原输入形状",()=>{
  const config={docker_binary:"/usr/bin/docker",docker_socket:"/tmp/docker.sock",image_id:"sha256:"+"1".repeat(64),
    model:{endpoint:"http://127.0.0.1:11434",name:"local",digest:"2".repeat(64),timeoutMs:10000,maxOutputTokens:500}};
  const old=new LocalCodexProposalPort(config),versioned=new LocalCodexProposalPort({...config,source_context:"VERSIONED_DIFF_V1"});
  const followUp=new LocalCodexProposalPort({...config,source_context:"VERSIONED_FOLLOWUP_V1"});
  const strictFollowUp=new LocalCodexProposalPort({...config,source_context:"VERSIONED_FOLLOWUP_V2"});
  const verifiedBehavior=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V1"});
  const checkedScope=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V2"});
  const anchored=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V3"});
  const referenced=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V4"});
  const coordinate=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V5"});
  const comparison=new LocalCodexProposalPort({...config,source_context:"VERSIONED_OBSERVED_CONTRACT_V6"});
  const comparedFollowUp=new LocalCodexProposalPort({...config,source_context:"VERSIONED_FOLLOWUP_COMPARISON_V1"});
  const restore=new LocalCodexProposalPort({...config,source_context:"VERSIONED_FOLLOWUP_BASELINE_RESTORE_V1"});
  assert.equal(old.identity.adapter,"codex-local-stdio.v1");
  assert.equal(versioned.identity.adapter,"codex-local-stdio.v2");
  assert.equal(followUp.identity.adapter,"codex-local-stdio.v3");
  assert.equal(strictFollowUp.identity.adapter,"codex-local-stdio.v4");
  assert.equal(verifiedBehavior.identity.adapter,"codex-local-stdio.v5");
  assert.equal(checkedScope.identity.adapter,"codex-local-stdio.v6");
  assert.equal(anchored.identity.adapter,"codex-local-stdio.v7");
  assert.equal(referenced.identity.adapter,"codex-local-stdio.v8");
  assert.equal(coordinate.identity.adapter,"codex-local-stdio.v9");
  assert.equal(comparison.identity.adapter,"codex-local-stdio.v10");
  assert.equal(comparedFollowUp.identity.adapter,"codex-local-stdio.v11");
  assert.equal(restore.identity.adapter,"codex-local-stdio.v12");
  assert.equal(new Set([old,versioned,followUp,strictFollowUp,verifiedBehavior,checkedScope,anchored,referenced,coordinate,comparison,comparedFollowUp,restore]
    .map(port=>port.identity.identity_digest)).size,12);
});

test("单行基线还原只接受当前证据对应的已批准 Git 坐标",()=>{
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
  const diff="@@ -1,2 +1,2 @@\n def delay():\n-    return base_ms\n+    return base_ms * 12\n";
  const qa=(main:boolean)=>({main:{new_job_created:main},control:{new_job_created:true}});
  const input={files:[{...file,sha256:sha(file.source)}],task:{requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT",
    observation_field:"new_job_created",expected_value:"true",observed:{baseline:true,candidate:false}},comparison:{baseline_commit:"1".repeat(40),
    repair_input_commit:"2".repeat(40),files:[{path:file.path,status:"COMPLETE" as const,unified_diff:diff,diff_sha256:sha(diff)}],
    retained_assertion:{},original_evidence_digest:"a".repeat(64),previous_repair:{input_commit:"3".repeat(40),
      verdict:"SCOPED_R6_RECHECK_REQUIRES_REVIEW",evidence_digest:"b".repeat(64),observations:{baseline:qa(true),candidate:qa(false)}}}};
  const anchor=projectRepairEditCoordinates(input,true)[0]!;
  const patch={outcome:"PROPOSE_CHANGES",reason:"选取同一变更块中的已验证基线行",edits:[{anchor_ref:anchor.anchor_ref}]};
  assert.deepEqual(expandBaselineRestoreProposal(patch,input),{...patch,edits:[{path:file.path,content:"def delay():\n    return base_ms\n"}]});
  assert.throws(()=>expandBaselineRestoreProposal({...patch,edits:[{anchor_ref:anchor.anchor_ref,after:"arbitrary replacement"}]},input),
    /REPAIR_CODEX_RESTORE_SELECTION_INVALID/);
  const invalid=structuredClone(input);
  invalid.comparison.previous_repair.observations.candidate.control.new_job_created=false;
  assert.throws(()=>expandBaselineRestoreProposal(patch,invalid),/REPAIR_CODEX_RESTORE_EVIDENCE_REQUIRED/);
});

test("编辑锚点要求真实候选行、白名单文件与唯一原文",()=>{
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
  const diff="@@ -1,2 +1,2 @@\n def delay():\n-    return base_ms\n+    return base_ms * 12\n";
  const delta={path:file.path,status:"COMPLETE" as const,unified_diff:diff,diff_sha256:sha(diff)};
  const comparison={baseline_commit:"1".repeat(40),repair_input_commit:"2".repeat(40),files:[delta],
    retained_assertion:null,original_evidence_digest:"a".repeat(64)};
  const approved={...file,sha256:sha(file.source)};
  assert.deepEqual(projectRepairEditAnchors({files:[approved],comparison}),
    [{path:file.path,line:2,before:"    return base_ms * 12\n"}]);
  const extra=file.source+"    return base_ms * 12\n";
  assert.deepEqual(projectRepairEditAnchors({files:[{...file,source:extra,sha256:sha(extra)}],comparison}),[]);
  for(const changed of [{...approved,path:"outside.py"},file,{...approved,source:"# moved\n"+file.source,sha256:sha("# moved\n"+file.source)}])
    assert.deepEqual(projectRepairEditAnchors({files:[changed],comparison}),[]);
  assert.deepEqual(projectRepairEditAnchors({files:[approved],comparison:{...comparison,files:[{...delta,diff_sha256:"b".repeat(64)}]}}),[]);
});

test("新版范围请求须指出具体缺项。已提供文件、已观察字段和非法地址均被拒绝",()=>{
  const input={files:[file],task:{requirement_ref:"R6",obligation_ref:"R6:A",observation_field:"terminal",
    expected_value:"true",observed:false}};
  const proposal={outcome:"SCOPE_CHANGE",reason:"需要对照到达条件",edits:[]};
  assert.throws(()=>expandCheckedScopeProposal(proposal,input),/REPAIR_CODEX_SCOPE_REQUEST_UNSUBSTANTIATED/);
  for(const scope_request of [{kind:"READ_SOURCE",ref:file.path},{kind:"BUSINESS_EVIDENCE",ref:"observation:terminal"}])
    assert.throws(()=>expandCheckedScopeProposal({...proposal,scope_request},input),/REPAIR_CODEX_SCOPE_REQUEST_ALREADY_COVERED/);
  for(const ref of ["../private.key","/tmp/contract.md","https://example.org/rule","rule:CALIBRATION.FRESHNESS"])
    assert.throws(()=>expandCheckedScopeProposal({...proposal,scope_request:{kind:"READ_SOURCE",ref}},input),
      /REPAIR_CODEX_SCOPE_REQUEST_UNSUBSTANTIATED/);
  const scope_request={kind:"READ_SOURCE",ref:"src/worker.py"};
  assert.deepEqual(expandCheckedScopeProposal({...proposal,scope_request},input),{...proposal,scope_request});
});

test("后续修复让拟修改与请求变更范围进入互斥的生成分支",()=>{
  const [patch,terminal]=followUpProposalSchema([file]).oneOf;
  assert.deepEqual(patch?.properties.outcome,{const:"PROPOSE_CHANGES"});
  assert.equal(patch?.properties.edits.minItems,1);
  assert.equal(patch?.properties.edits.maxItems,1);
  assert.deepEqual(terminal?.properties.outcome,{enum:["NO_CHANGE","SCOPE_CHANGE"]});
  assert.deepEqual(terminal?.properties.edits,{const:[]});
});
