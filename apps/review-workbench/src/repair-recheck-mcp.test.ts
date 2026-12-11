import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {saasR6RecheckVerdict} from "@egap/verify-runtime/review-inputs";
import {createRepairRecheckMcpServer,McpRepairRecheckReader,RegisteredRepairRecheckEvidence,type RepairRecheckEvidenceBinding} from "./repair-recheck-mcp.js";

/** 这里只校准工具授权和精确引用。ML 行为另由原生 Runner、独立 QA 和实际工具链验证。 */
for(const protocol of [1,3] as const)test("C1 MCP 只读取绑定后的独立 QA，撤权和换原件拒绝回发: v"+protocol,async t=>{
  const base={commit:"a".repeat(40),tree:"1".repeat(40)};
  const binding:RepairRecheckEvidenceBinding={review_run_id:randomUUID(),experiment_run_id:randomUUID(),permit_id:randomUUID(),
    protocol,subject_digest:"d".repeat(64),evidence_digest:"e".repeat(64),baseline:base,
    repair_input:{commit:"b".repeat(40),tree:"2".repeat(40)},candidate:{commit:"c".repeat(40),tree:protocol===1?base.tree:"3".repeat(40)}};
  const qa=()=>({action_id:randomUUID(),observation:{facts:{fresh_done:true,recovered_same_job:true}},source_operations:{}});
  const scripted="ORIGINAL_COMPLETIONS_FROM_LOCAL_SCRIPTED_REPAIR_CALIBRATION";
  const deltas={baseline:"-original\n+candidate\n",repair_input:"-previous\n+candidate\n"};
  const original={status:"LOCAL_RECHECK_RESULT_ORIGINALS_READY",evidence_digest:binding.evidence_digest,evidence:{
    schema_version:protocol===1?1:2,kind:"ML_LOCAL_REPAIR_RECHECK_OBSERVATIONS",
    authority:protocol===1?scripted:"ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_REPAIR_CALIBRATION",
    ...(protocol===3?{file:"src/inference_service/worker/queue.py",deltas}:{}),
    run_id:binding.experiment_run_id,permit_id:binding.permit_id,recheck_subject_digest:binding.subject_digest,
    candidate:binding.candidate,repair_input:binding.repair_input,comparison_baseline:binding.baseline,
    original_obligation:{requirement_ref:"ML.JOB_RECOVERY"},verdict:"SCOPED_RECOVERY_PRESERVED",
    independent_qa:{baseline:qa(),candidate:qa()},current_candidate_coverage:[],
    business_execution_authorized:false,final_eligible:false,release_authorized:false}};
  let allow=true,revokesOnRead=false,nativeReads=0;
  const registry=new RegisteredRepairRecheckEvidence(binding,{async readFresh(request) {
    nativeReads++;assert.equal(request.candidate.commit,binding.candidate.commit);
    if(revokesOnRead)allow=false;
    return original;
  }},async()=>{if(!allow)throw new Error("REPAIR_RECHECK_SCOPE_DENIED");});
  await assert.rejects(registry.list(randomUUID()),/REPAIR_RECHECK_SCOPE_DENIED/);
  assert.equal(nativeReads,0);
  const discovered=await registry.snapshot(binding.review_run_id,original);
  assert.equal(discovered.length,4);
  assert.equal(nativeReads,0);
  await assert.rejects(registry.snapshot(binding.review_run_id,{...original,evidence_digest:"0".repeat(64)}),
    /REPAIR_RECHECK_ORIGINAL_REQUIRED/);
  const token=randomUUID()+randomUUID(),app=createRepairRecheckMcpServer(registry,token);
  t.after(()=>app.close());
  await app.listen({host:"127.0.0.1",port:0});
  const address=app.server.address();
  assert.ok(address&&typeof address!=="string");
  const reader=new McpRepairRecheckReader(`http://127.0.0.1:${address.port}/mcp`,token);
  const items=await registry.list(binding.review_run_id);
  assert.equal(items.length,4);
  if(protocol===3){
    const snapshot=await registry.snapshot(binding.review_run_id);
    assert.deepEqual(JSON.parse(snapshot[0]!.content).deltas,deltas);
    const authority=original.evidence.authority;
    original.evidence.authority=scripted;
    await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_ORIGINAL_SCOPE_MISMATCH/);
    original.evidence.authority=authority;
    original.evidence.deltas={...deltas,baseline:""};
    await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_GIT_DIFF_SCOPE_INVALID/);
    original.evidence.deltas=deltas;
  }
  const selected=items.find(item=>item.material_ref.endsWith(":candidate-qa"))!;
  assert.equal(selected.provenance.candidate_sha,binding.candidate.commit);
  assert.equal("content" in selected,false);
  const request={run_id:binding.review_run_id,operation_id:randomUUID(),material_ref:selected.material_ref,sha256:selected.sha256,
    start_line:1,end_line:selected.line_count};
  const read=await reader.read(request);
  assert.equal(JSON.parse(read.content).observation.facts.recovered_same_job,true);
  await assert.rejects(reader.read({...request,sha256:"0".repeat(64)}),/MCP_READ_REJECTED/);
  revokesOnRead=true;
  await assert.rejects(reader.read(request),/MCP_READ_REJECTED/);
  revokesOnRead=false;allow=true;
  original.evidence.candidate={...binding.candidate,commit:binding.repair_input.commit};
  await assert.rejects(reader.read(request),/MCP_READ_REJECTED/);
});

for(const protocol of [5,7] as const)test(`R6 两侧原件绑定本候选并核对独立 QA 摘要 v${protocol}`,async t=>{
  const base={commit:"a".repeat(40),tree:"1".repeat(40)};
  const binding:RepairRecheckEvidenceBinding={review_run_id:randomUUID(),experiment_run_id:randomUUID(),permit_id:randomUUID(),
    protocol,subject_digest:"d".repeat(64),evidence_digest:"e".repeat(64),baseline:base,
    repair_input:{commit:"b".repeat(40),tree:"2".repeat(40)},candidate:{commit:"c".repeat(40),tree:base.tree}};
  const qa=(candidate_sha:string)=>({action_id:randomUUID(),original_ref:"qa:"+"f".repeat(32),output_sha256:"f".repeat(64),
    candidate_sha,observation:{actual:{main:true,control:true}},scoped_result:"PASS_SCOPED_DETERMINISTIC_CHECKS",
    failed_checks:[] as string[],incomplete_cases:[] as string[]});
  const evidence={schema_version:2,kind:"SAAS_R6_RECHECK_OBSERVATIONS",authority:saasR6RecheckVerdict.authority,
    run_id:binding.experiment_run_id,permit_id:binding.permit_id,recheck_subject_digest:binding.subject_digest,
    comparison_baseline:binding.baseline,repair_input:binding.repair_input,candidate:binding.candidate,
    file:"src/genai_support/integrations/persistence.py",deltas:{baseline:"",repair_input:"-C0\n+C1\n"},
    original_obligation:{requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT"},
    verdict:String(saasR6RecheckVerdict.preserved),independent_qa:{baseline:qa(base.commit),candidate:qa(binding.candidate.commit)},
    current_candidate_coverage:[],business_execution_authorized:false,final_eligible:false,release_authorized:false};
  const registry=new RegisteredRepairRecheckEvidence(binding,{async readFresh(){return {
    status:"LOCAL_RECHECK_RESULT_ORIGINALS_READY",evidence_digest:binding.evidence_digest,evidence};}},async()=>{});
  const token=randomUUID()+randomUUID(),server=createRepairRecheckMcpServer(registry,token);
  t.after(()=>server.close());
  await server.listen({host:"127.0.0.1",port:0});
  const address=server.server.address();
  assert.ok(address&&typeof address!=="string");
  const reader=new McpRepairRecheckReader(`http://127.0.0.1:${address.port}/mcp`,token);
  const listed=await registry.list(binding.review_run_id);
  assert.equal(listed.length,4);
  const material=listed.find(item=>item.material_ref.endsWith(":candidate-qa"))!;
  const read={run_id:binding.review_run_id,operation_id:randomUUID(),material_ref:material.material_ref,
    sha256:material.sha256,start_line:1,end_line:material.line_count};
  assert.deepEqual(JSON.parse((await reader.read(read)).content),evidence.independent_qa.candidate);
  const candidate=evidence.independent_qa.candidate;
  candidate.candidate_sha=binding.repair_input.commit;
  await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_QA_ORIGINAL_REQUIRED/);
  candidate.candidate_sha=binding.candidate.commit;
  candidate.observation.actual.main=false;
  await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_QA_VERDICT_MISMATCH/);
  evidence.verdict=saasR6RecheckVerdict.needsReview;
  await assert.rejects(reader.read(read),/MCP_READ_REJECTED/); // 原材料摘要不能在失败结果上重放。
  const verdict=JSON.parse((await registry.snapshot(binding.review_run_id))[1]!.content);
  assert.equal(verdict.verdict,saasR6RecheckVerdict.needsReview);
  assert.deepEqual(verdict.coverage,[]);
  assert.equal(verdict.release_authorized,false);
});

for(const protocol of [2,6] as const)test(`C1 状态诊断 v${protocol} 保留原 UNKNOWN 动作和 QA 缺项`,async t=>{
  const saas=protocol===6;
  const binding:RepairRecheckEvidenceBinding={review_run_id:randomUUID(),experiment_run_id:randomUUID(),permit_id:randomUUID(),
    protocol,subject_digest:"d".repeat(64),evidence_digest:"e".repeat(64),
    baseline:{commit:"a".repeat(40),tree:"1".repeat(40)},repair_input:{commit:"b".repeat(40),tree:"2".repeat(40)},
    candidate:{commit:"c".repeat(40),tree:"3".repeat(40)}};
  const actionId=randomUUID(),action={operation:saas?"post_claim_usage.reevaluate":"ml.abandon",action_id:actionId,
    status:"UNKNOWN",original:"UNAVAILABLE",...(saas?{pool:"product_requests"}:{})};
  const lookup={operation:"post_claim_usage.reconcile.1",action_id:randomUUID(),status:"DISPATCHED",
    pool:"reconciliation",target_action_id:actionId};
  const lookupReceipt={...lookup};
  const baselineStatus={candidate_sha:binding.baseline.commit,qa:{status:"NOT_STARTED"},
    ...(saas?{scenarios:{post_claim_usage:[],late_usage:[]},unsettled:[]}:{})};
  const candidateStatus={candidate_sha:binding.candidate.commit,qa:{status:"NOT_STARTED"},
    ...(saas?{scenarios:{post_claim_usage:[action],late_usage:[]},unsettled:[action,lookup],
      reconciliations:[lookupReceipt]}:{stages:[action]})};
  const openActionIds=saas?[actionId,lookup.action_id]:[actionId];
  const original={status:"LOCAL_RECHECK_DIAGNOSTIC_ORIGINALS_READY",evidence_digest:binding.evidence_digest,evidence:{
    schema_version:saas?2:1,kind:saas?"SAAS_R6_RECHECK_DIAGNOSTIC":"ML_LOCAL_REPAIR_RECHECK_DIAGNOSTIC",
    authority:saas?"ORIGINAL_EXECUTION_LEDGER_FROM_LOCAL_CODEX_SAAS_R6_RECHECK":"ORIGINAL_EXECUTION_LEDGER_FROM_LOCAL_CODEX_RECHECK",
    run_id:binding.experiment_run_id,permit_id:binding.permit_id,recheck_subject_digest:binding.subject_digest,
    candidate:binding.candidate,repair_input:binding.repair_input,comparison_baseline:binding.baseline,
    original_obligation:saas?{requirement_ref:"R6",obligation_ref:"R6:NEW_FACTS_NEW_ASSESSMENT"}:{requirement_ref:"ML.JOB_RECOVERY"},
    file:saas?"src/genai_support/integrations/persistence.py":"src/inference_service/worker/queue.py",
    deltas:{baseline:"-original\n+candidate\n",repair_input:"-previous\n+candidate\n"},
    execution:{status:"RECHECK_EXECUTION_SNAPSHOT",recheck_subject_digest:binding.subject_digest,run_id:binding.experiment_run_id,
      permit_id:binding.permit_id,permit_state:"REVOKED",unsettled_actions:openActionIds,business_verdict:"NOT_EVALUATED_IN_STATUS",
      independent_pair_qa_available:false,final_eligible:false,release_authorized:false,
      sides:{baseline:baselineStatus,candidate:candidateStatus}},
    current_candidate_coverage:[],business_execution_authorized:false,final_eligible:false,release_authorized:false}};
  const registry=new RegisteredRepairRecheckEvidence(binding,{async readFresh(){return original;}},async()=>{});
  const token=randomUUID()+randomUUID(),app=createRepairRecheckMcpServer(registry,token);
  t.after(()=>app.close());
  await app.listen({host:"127.0.0.1",port:0});
  const address=app.server.address();
  assert.ok(address&&typeof address!=="string");
  const reader=new McpRepairRecheckReader(`http://127.0.0.1:${address.port}/mcp`,token);
  const items=await registry.list(binding.review_run_id);
  assert.deepEqual(items.map(item=>item.material_ref.split(":").at(-1)),["scope","baseline-status","candidate-status"]);
  const selected=items[2]!,request={run_id:binding.review_run_id,operation_id:randomUUID(),
    material_ref:selected.material_ref,sha256:selected.sha256,start_line:1,end_line:selected.line_count};
  assert.deepEqual(JSON.parse((await reader.read(request)).content),candidateStatus);
  if(saas){
    const projected=JSON.parse((await registry.snapshot(binding.review_run_id))[0]!.content);
    assert.deepEqual(projected.native_execution_focus.open_actions,[{side:"candidate",
      action_id:actionId,operation:action.operation,status:"UNKNOWN",evidence_needed:"ORIGINAL_PRODUCT_RESPONSE_AND_JOB_READBACK"},
    {side:"candidate",action_id:lookup.action_id,operation:lookup.operation,status:"DISPATCHED",
      target_action_id:actionId,evidence_needed:"ORIGINAL_READ_ONLY_RECONCILIATION_RECEIPT"}]);
    original.evidence.execution.unsettled_actions=[randomUUID()];
    await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_DIAGNOSTIC_ACTIONS_CHANGED/);
    original.evidence.execution.unsettled_actions=openActionIds;
    lookupReceipt.target_action_id=lookup.action_id;
    await assert.rejects(registry.list(binding.review_run_id),/REPAIR_RECHECK_DIAGNOSTIC_RECONCILIATION_TARGET_INVALID/);
    lookupReceipt.target_action_id=actionId;
  }
  original.evidence.execution.independent_pair_qa_available=true;
  await assert.rejects(reader.read(request),/MCP_READ_REJECTED/);
});
