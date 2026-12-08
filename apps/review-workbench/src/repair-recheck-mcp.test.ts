import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {createRepairRecheckMcpServer,McpRepairRecheckReader,RegisteredRepairRecheckEvidence,type RepairRecheckEvidenceBinding} from "./repair-recheck-mcp.js";

/** 这里只校准工具授权和精确引用。ML 行为另由原生 Runner、独立 QA 和实际工具链验证。 */
test("C1 MCP 只读取绑定后的独立 QA，撤权和换原件拒绝回发",async t=>{
  const base={commit:"a".repeat(40),tree:"1".repeat(40)};
  const binding:RepairRecheckEvidenceBinding={review_run_id:randomUUID(),experiment_run_id:randomUUID(),permit_id:randomUUID(),
    subject_digest:"d".repeat(64),evidence_digest:"e".repeat(64),baseline:base,
    repair_input:{commit:"b".repeat(40),tree:"2".repeat(40)},candidate:{commit:"c".repeat(40),tree:base.tree}};
  const qa=()=>({action_id:randomUUID(),observation:{facts:{fresh_done:true,recovered_same_job:true}},source_operations:{}});
  const original={status:"LOCAL_RECHECK_RESULT_ORIGINALS_READY",evidence_digest:binding.evidence_digest,evidence:{
    schema_version:1,kind:"ML_LOCAL_REPAIR_RECHECK_OBSERVATIONS",authority:"ORIGINAL_COMPLETIONS_FROM_LOCAL_SCRIPTED_REPAIR_CALIBRATION",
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
  const token=randomUUID()+randomUUID(),app=createRepairRecheckMcpServer(registry,token);
  t.after(()=>app.close());
  await app.listen({host:"127.0.0.1",port:0});
  const address=app.server.address();
  assert.ok(address&&typeof address!=="string");
  const reader=new McpRepairRecheckReader(`http://127.0.0.1:${address.port}/mcp`,token);
  const items=await registry.list(binding.review_run_id);
  assert.equal(items.length,4);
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
