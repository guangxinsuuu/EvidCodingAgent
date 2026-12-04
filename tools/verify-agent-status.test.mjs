import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,writeFileSync,chmodSync,symlinkSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {parseArguments,readPrivateDatabaseUrl,readRunStatus} from "./verify-agent-status.mjs";
import {Store} from "../packages/verify-runtime/dist/store.js";

const {Client}=createRequire(new URL("../packages/verify-runtime/package.json",import.meta.url))("pg");
const script=fileURLToPath(new URL("./verify-agent-status.mjs",import.meta.url));

test("状态入口只接收准确 Run 与私有文件，不接受 SQL 或内联 URL",()=>{
  const id=randomUUID();assert.deepEqual(parseArguments(["--run-id",id,"--database-url-file","/tmp/private"]),{runId:id,databaseFile:"/tmp/private"});
  for(const args of [[],["--run-id","SELECT 1","--database-url-file","/tmp/file"],
    ["--run-id",id,"--database-url","postgresql://private@localhost/x"],["--run-id",id,"--database-url-file","/tmp/file","--sql","SELECT 1"]])
    assert.throws(()=>parseArguments(args),/STATUS_ARGUMENTS_INVALID/);
});

test("私有配置拒绝可公开读取、符号链接、目录与超大正文",()=>{
  const folder=mkdtempSync(join(tmpdir(),"egap-status-private-")),file=join(folder,"dsn");
  try {
    writeFileSync(file,"postgresql://unused@127.0.0.1:1/unused",{mode:0o600});
    assert.equal(readPrivateDatabaseUrl(file),readFileSync(file,"utf8"));
    chmodSync(file,0o644);assert.throws(()=>readPrivateDatabaseUrl(file),/PRIVATE_DATABASE_FILE_REQUIRED/);
    chmodSync(file,0o600);symlinkSync(file,join(folder,"link"));
    assert.throws(()=>readPrivateDatabaseUrl(join(folder,"link")),/PRIVATE_DATABASE_FILE_UNREADABLE/);
    assert.throws(()=>readPrivateDatabaseUrl(folder),/PRIVATE_DATABASE_FILE_REQUIRED/);
    writeFileSync(file,"x".repeat(16385));assert.throws(()=>readPrivateDatabaseUrl(file),/PRIVATE_DATABASE_FILE_REQUIRED/);
  }finally{rmSync(folder,{recursive:true,force:true});}
});

test("CLI 错误仅返回固定代码，不泄漏无效配置正文或路径",()=>{
  const folder=mkdtempSync(join(tmpdir(),"egap-status-error-")),file=join(folder,"dsn");
  try{
    const sentinel="secret-status-sentinel";writeFileSync(file,sentinel,{mode:0o600});
    const p=spawnSync(process.execPath,[script,"--run-id",randomUUID(),"--database-url-file",file],{encoding:"utf8"});
    assert.equal(p.status,1);assert.equal(p.stdout,"");
    assert.equal(JSON.parse(p.stderr).error_code,"PRIVATE_DATABASE_FILE_UNREADABLE");
    assert.ok(!p.stderr.includes(sentinel)&&!p.stderr.includes(folder));
  }finally{rmSync(folder,{recursive:true,force:true});}
});

test("状态查询在任何 SQL 之前拒绝未知 Run 身份",async()=>{
  await assert.rejects(readRunStatus({query:()=>{throw new Error("must-not-query");}},"not-a-run"),/RUN_ID_INVALID/);
});

const databaseFile=process.env.EGAP_STATUS_TEST_DATABASE_FILE;
test("PG：只读进度保留未知用量、无副作用，并在并发变更中保持一致快照",{skip:!databaseFile},async()=>{
  const url=readPrivateDatabaseUrl(databaseFile),store=new Store(url),client=new Client({connectionString:url}),writer=new Client({connectionString:url});
  await store.migrate();await client.connect();await writer.connect();
  const id=randomUUID(),secret="private-model-and-token-sentinel";
  const state={status:"ACTIVE",model_calls_used:3,reads_used:2,limits:{model_calls:10,reads:6,plan_repairs:2,no_progress:2},
    review_repair:{status:"PENDING",attempts_used:1},review_cycle:{draft:{status:"BOUND_PLAN"}},stop_reason:secret};
  const addCall=async(status,usage,elapsed)=>writer.query(`INSERT INTO verify_runtime.calls
    (id,run_id,command_id,basis,status,context_ref,request,request_text,raw_response,proposal,usage,transport_observation)
    VALUES($1,$2,$3,0,$4,'context:test',$5,$6,$6,$7,$8,$9)`,[randomUUID(),id,randomUUID(),status,{secret},secret,
      status==="COMPLETED"?{action_kind:"READ",payload:{secret}}:null,usage,elapsed===null?null:{elapsed_ms:elapsed}]);
  try {
    await writer.query(`INSERT INTO verify_runtime.runs(id,bundle,bundle_digest,state,token_hash)
      VALUES($1,$2,'bundle:test',$3,$4)`,[id,{baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),goal:secret},state,secret]);
    await addCall("COMPLETED",{prompt_tokens:20,output_tokens:5},123.5);
    await addCall("DISPATCHED",null,null);await addCall("UNKNOWN",{prompt_tokens:10,output_tokens:null},3000);
    await writer.query(`INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status)
      VALUES($1,$2,$3,$4,$5,'DISPATCHED')`,[randomUUID(),id,randomUUID(),randomUUID(),{action_kind:"READ",payload:{secret}}]);
    await writer.query(`INSERT INTO verify_runtime.operations(id,run_id,proposal_id,operation_key,proposal,status)
      VALUES($1,$2,$3,$4,$5,'QUEUED')`,[randomUUID(),id,randomUUID(),randomUUID(),{action_kind:"READ",payload:{secret}}]);
    const before=(await writer.query("SELECT state FROM verify_runtime.runs WHERE id=$1",[id])).rows[0].state;
    const result=await readRunStatus(client,id);
    assert.deepEqual(result.usage,{known_prompt_tokens:30,known_output_tokens:5,calls_with_incomplete_usage:2,unsettled_calls:2});
    assert.equal(result.accounting_consistent,true);assert.equal(result.dispatch_performed,false);
    assert.equal(result.business_verdict,"NOT_ASSESSED_BY_STATUS_COMMAND");assert.equal(result.budgets.repair_attempts_reserved,1);
    assert.equal(result.calls[0].client_duration_ms,123.5);assert.equal(result.calls[0].pending_seconds,null);
    assert.ok(result.calls[1].pending_seconds>=0);assert.equal(result.calls[1].client_duration_ms,null);
    assert.deepEqual(result.operations.map(o=>o.status),["DISPATCHED","QUEUED"]);
    assert.ok(!JSON.stringify(result).includes(secret)&&!JSON.stringify(result).includes(url));
    assert.deepEqual((await writer.query("SELECT state FROM verify_runtime.runs WHERE id=$1",[id])).rows[0].state,before);
    assert.deepEqual((await writer.query("SELECT status FROM verify_runtime.operations WHERE run_id=$1 ORDER BY status",[id])).rows.map(o=>o.status),["DISPATCHED","QUEUED"]);
    // 在读取 Run 后、读取 calls 前由第二个连接提交新调用。只读快照应保持旧的
    // 3/3 一致视图，而不是生成“state=3、calls=4”的监控伪故障。
    const query=client.query.bind(client);let inserted=false;
    const concurrent={query:async(sql,args)=>{
      const response=await query(sql,args);
      if(!inserted&&sql.includes("FROM verify_runtime.runs")){
        inserted=true;await writer.query("BEGIN");
        await addCall("RESERVED",null,null);
        await writer.query("UPDATE verify_runtime.runs SET state=jsonb_set(state,'{model_calls_used}','4') WHERE id=$1",[id]);
        await writer.query("COMMIT");
      }
      return response;
    }};
    const consistent=await readRunStatus(concurrent,id);assert.equal(consistent.calls.length,3);assert.equal(consistent.accounting_consistent,true);
    const current=await readRunStatus(client,id);assert.equal(current.calls.length,4);assert.equal(current.accounting_consistent,true);
    await assert.rejects(readRunStatus(client,randomUUID()),/RUN_NOT_FOUND/);
    // 找不到 Run 的事务已回滚，不污染同一连接的后继监控。
    assert.equal((await readRunStatus(client,id)).run_id,id);
  }finally{
    await writer.query("ROLLBACK").catch(()=>{});
    for(const table of ["events","outbox","operations","calls"])await writer.query(`DELETE FROM verify_runtime.${table} WHERE run_id=$1`,[id]);
    await writer.query("DELETE FROM verify_runtime.runs WHERE id=$1",[id]);
    await client.end();await writer.end();await store.close();
  }
});
