import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {mkdtemp,realpath,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {Runtime} from "@egap/verify-runtime";
import {baselineHistoryFacts,baselineHistoryProfile,buildBaselineHistoryTask,buildKeyProbeTask,digest,keyProbeProfile} from "@egap/verify-runtime/review-inputs";
import {keyProbeFixture} from "./r6-key-probe-test-fixture.js";
import {createBoundedReadMcpServer,McpArchiveReader,RegisteredArchive} from "./evidence-mcp.js";
import {McpReadJournal} from "./mcp-read-journal.js";
import {compareR6BaselineHistory} from "./r6-baseline-history.js";
import {baselineHistoryFixture} from "./r6-baseline-history-test-fixture.js";

test("修复计划从前驱定位 C0；日期不同的独立归档只能提供历史观察",()=>{
  const f=baselineHistoryFixture(true);
  const history=compareR6BaselineHistory(f.sources,f.prior,f.repairSpecs);
  const observed=baselineHistoryFacts(history);
  assert.deepEqual(observed.rows.map(r=>[r.prior_before,r.prior_after,r.repair_before,r.repair_after]),[[true,false,true,false],[true,false,false,false]]);
  assert.deepEqual(observed.rows[0]?.changed_input_fields,["OTHER_INPUT_FIELDS","period_start"]);
  assert.equal(observed.requested_baseline_sha,f.prior.comparison.candidate_sha);
  assert.equal(observed.same_executor,true);assert.equal(observed.identical_scenarios,false);
  assert.equal(observed.requested_pair_executed,false);assert.deepEqual(observed.current_candidate_coverage,[]);
  assert.equal(JSON.stringify(buildBaselineHistoryTask(history)).includes("unregistered_private_example"),false);
});

test("预测、原件、两个账期和候选树各自绑定；不能挪用同一个操作或伪造覆盖",()=>{
  const f=baselineHistoryFixture(),compare=()=>compareR6BaselineHistory(f.sources,f.prior,f.repairSpecs);
  const history=compare();
  const relabel={...f.sources.comparison,source_mode:"LIVE_READBACK"};
  assert.throws(()=>compareR6BaselineHistory({...f.sources,comparison:relabel},f.prior,f.repairSpecs),/WRONG_PLAN/);
  const {history_sha256:_sha,...raw}=history;
  const positive={...raw,current_candidate_coverage:["R6"],requested_pair_executed:true};
  assert.throws(()=>baselineHistoryFacts({...positive,history_sha256:digest(positive)}),/INPUT_INVALID/);
  const reused=structuredClone(raw),[first,second]=reused.rows;
  second!.prior_baseline.early_operation_ref=first!.prior_baseline.early_operation_ref;
  assert.throws(()=>baselineHistoryFacts({...reused,history_sha256:digest(reused)}),/INPUT_INVALID/);
  const badInput=structuredClone(f.repairSpecs);badInput[0]!.period_start="2026-02-06T00:00:00Z";
  assert.throws(()=>compareR6BaselineHistory(f.sources,f.prior,badInput),/SCENARIO_BYTES_CHANGED/);
  const other=baselineHistoryFixture();
  assert.throws(()=>compareR6BaselineHistory(f.sources,other.prior,f.repairSpecs),/PREDECESSOR_NOT_BOUND/);
  f.prior.comparison.sides.candidate.tree=f.prior.comparison.sides.baseline.tree;
  assert.throws(compare,/SCOPE_MISMATCH/);
});

const databaseUrl=process.env.EGAP_VERIFY_TEST_DATABASE_URL;
for(const profile of [baselineHistoryProfile,keyProbeProfile])test(profile+" 回包丢失后按原 MCP 操作恢复，重启只使用原额度",
  {skip:!databaseUrl,timeout:30_000},async t=>{
  const probe=profile===keyProbeProfile,f=baselineHistoryFixture(),prefix=probe?"MATCHED_KEY_PROBE":"BASELINE_HISTORY";
  const task=probe?buildKeyProbeTask(keyProbeFixture().raw):buildBaselineHistoryTask(compareR6BaselineHistory(f.sources,f.prior,f.repairSpecs));
  const id=randomUUID(),token=randomBytes(32).toString("hex"),binding=digest(task);
  const dir=await realpath(await mkdtemp(join(tmpdir(),"egap-history-test-")));
  const archive=new RegisteredArchive();archive.register(id,task.materials);
  const journal=new McpReadJournal(dir,id,binding,task.materials,1,async()=>{});
  let sourceReads=0,queries=0;
  const source=createBoundedReadMcpServer(journal.wrap({list:run=>archive.list(run),async read(query){
    sourceReads++;return archive.read(query);
  }}),token,probe?"key_probe":"baseline_history");
  const origin=await source.listen({host:"127.0.0.1",port:0});
  const reader=new McpArchiveReader(origin+"/mcp",token,3000,probe?"component.read_key_probe":"forecast.read_baseline_history");
  const makeRuntime=()=>new Runtime({databaseUrl:databaseUrl!,plannerPrompt:profile,
    model:{name:"unused",endpoint:"http://127.0.0.1:1",digest:"a".repeat(64),timeoutMs:1000,maxOutputTokens:1600},
    ...(probe?{componentEvidenceReview:{runId:id,inputSha256:binding},componentReadReceiptRecovery:"MCP_READ_RECEIPT_V1" as const}:
      {forecastEvidenceReview:{runId:id,inputSha256:binding}}),assertEvidenceDispatchAllowed:async()=>{},
    evidenceReadPort:{async read(query){await reader.read(query);throw new Error("EXPECTED_TRANSPORT_LOSS");},
      async lookupReceipt(query){queries++;return reader.lookupReceipt(query);}}});
  let runtime=makeRuntime();
  t.after(async()=>{
    try {
      for(const table of ["events","outbox","operations","calls","runs"])await runtime.store.pool.query(
        "DELETE FROM verify_runtime."+table+" WHERE "+(table==="runs"?"id":"run_id")+"=$1",[id]);
    }finally{await runtime.close();await source.close();journal.close();await rm(dir,{recursive:true,force:true});}
  });
  const limits={model_calls:0,reads:1,no_progress:1};
  await runtime.store.migrate();
  await assert.rejects(runtime.acceptRun(task,token,{...limits,model_calls:1},id),new RegExp(prefix+"_READ_ONLY_BUDGET_REQUIRED"));
  await runtime.acceptRun(task,token,limits,id);
  async function next(){const s=await runtime.reconcileProjection(id);
    return {command_id:String(s.next_command_id),based_on_decision_revision:Number(s.decision_basis_revision)};}
  const command=await next(),first=await runtime.decide(id,command);
  assert.equal(first.status,prefix+"_READ");assert.equal((await runtime.reconcileProjection(id)).status,"BLOCKED");
  await runtime.close();runtime=makeRuntime();await runtime.acceptRun(task,token,limits,id);
  assert.equal(await runtime.recoverUnknownEvidenceRead(id),"CONFIRMED");
  const replay=await runtime.decide(id,command);assert.equal(replay.operation_id,first.operation_id);
  const closeCommand=await next();assert.equal((await runtime.decide(id,closeCommand)).status,prefix+"_RECORDED");
  assert.equal((await runtime.decide(id,closeCommand)).status,prefix+"_RECORDED");
  const final=await runtime.reconcileProjection(id),receipts=final.read_receipts as {receipt_ref:string;transport:string}[];
  assert.equal(final.status,"STOPPED");assert.equal(final.stop_reason,probe?"MATCHED_KEY_PROBE_OBSERVED":"HISTORICAL_BASELINE_OBSERVED");
  assert.equal(receipts.length,1);assert.equal(receipts[0]?.transport,probe?"MCP_KEY_PROBE":"MCP_BASELINE_HISTORY");
  assert.equal(receipts[0]?.receipt_ref,"read:"+first.operation_id);assert.deepEqual(final.current_candidate_coverage,[]);
  assert.deepEqual([final.model_calls_used,final.reads_used,sourceReads,queries],[0,1,1,1]);
});
