#!/usr/bin/env node
/**
 * 本地操作员 CLI → 同一只读 PG 快照 → 脱敏进度投影。
 * 不调用 Runtime.projection（它可能恢复待执行 READ），不持有/显示 Run token，
 * 不查询材料、模型原文或配置正文。数据库访问能力仍来自本机受保护的 DSN 文件；
 * 这是操作员工具，不能作为绕过企业 ACL 的 Web API。
 */
import {constants,openSync,closeSync,fstatSync,readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";

const {Client}=createRequire(new URL("../packages/verify-runtime/package.json",import.meta.url))("pg");
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const runStatuses=new Set(["ACTIVE","PLANNED","STOPPED","BLOCKED","CANCELLED"]);
const callStatuses=new Set(["RESERVED","DISPATCHED","COMPLETED","INVALID","UNKNOWN","FAILED","CANCELLED"]);
// operations 用 QUEUED 表示待派发；PENDING 属于 outbox，不能混用两套状态。
const operationStatuses=new Set(["QUEUED","DISPATCHED","COMPLETED","REJECTED","UNKNOWN","CANCELLED"]);
const actions=new Set(["UPDATE_DIRECTION","READ","SELECT_CAPABILITY","PLAN_DRAFT","ACCEPT_PLAN","REOPEN_PLANNING",
  "NOVEL_CHECK","CLARIFY","STOP","REPORT_FINDING","CHECK_INTENT","PROPOSE_EVIDENCE_RESPONSE",
  "FINDING","REQUEST_FINAL"]);
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const finite=value=>typeof value==="number"&&Number.isFinite(value)&&value>=0;
const safeEnum=(value,allowed)=>allowed.has(value)?value:"UNRECOGNIZED";
const error=code=>Object.assign(new Error(code),{safeCode:code});

/** 先检查文件权限和类型，再读内容；错误出口仅返回固定代码，不回显文件路径/DSN。 */
export function readPrivateDatabaseUrl(path) {
  let fd;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if(!stat.isFile()||(stat.mode&0o077)||stat.size>16384)throw error("PRIVATE_DATABASE_FILE_REQUIRED");
    const value=readFileSync(fd,"utf8").trim(),url=new URL(value);
    if(!["postgres:","postgresql:"].includes(url.protocol)||!url.hostname)throw error("DATABASE_URL_INVALID");
    return value;
  } catch(e) {throw e?.safeCode?e:error("PRIVATE_DATABASE_FILE_UNREADABLE");}
  finally{if(fd!==undefined)closeSync(fd);}
}

/**
 * 单个 REPEATABLE READ / READ ONLY 事务防止状态、调用和计数取自不同瞬间。
 * 未知用量保留缺口；DISPATCHED 的年龄不是已完成推理耗时。状态字符串均白名单化，
 * 模型自写的 stop_reason/error_message 不进入终端，PLANNED 也不被显示成业务通过。
 */
export async function readRunStatus(client,runId) {
  if(!UUID.test(runId))throw error("RUN_ID_INVALID");
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    const row=(await client.query(`SELECT id,created_at,now() AS observed_at,
      state->>'status' AS status,state->'limits' AS limits,state->'model_calls_used' AS model_calls_used,
      state->'reads_used' AS reads_used,state->'review_repair'->'attempts_used' AS repair_attempts_used,
      state->'review_repair'->>'status' AS repair_status,state->'review_cycle'->'draft'->>'status' AS draft_status,
      bundle->>'baseline_sha' AS baseline_sha,bundle->>'candidate_sha' AS candidate_sha
      FROM verify_runtime.runs WHERE id=$1`,[runId])).rows[0];
    if(!row)throw error("RUN_NOT_FOUND");
    const calls=(await client.query(`SELECT status,proposal->>'action_kind' AS action_kind,created_at,
      CASE WHEN status IN ('RESERVED','DISPATCHED') THEN GREATEST(0,EXTRACT(EPOCH FROM(now()-created_at))) END AS pending_seconds,
      transport_observation->'elapsed_ms' AS duration_ms,usage->'prompt_tokens' AS prompt_tokens,
      usage->'output_tokens' AS output_tokens FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id LIMIT 129`,[runId])).rows;
    const operations=(await client.query(`SELECT status,proposal->>'action_kind' AS action_kind,count(*)::int AS count
      FROM verify_runtime.operations WHERE run_id=$1 GROUP BY status,proposal->>'action_kind' ORDER BY status,action_kind LIMIT 257`,[runId])).rows;
    if(calls.length>128||operations.length>256)throw error("STATUS_LEDGER_LIMIT_EXCEEDED");
    const usage={known_prompt_tokens:0,known_output_tokens:0,calls_with_incomplete_usage:0,unsettled_calls:0};
    const projected=calls.map((call,index)=>{
      if(integer(call.prompt_tokens))usage.known_prompt_tokens+=call.prompt_tokens;
      if(integer(call.output_tokens))usage.known_output_tokens+=call.output_tokens;
      if(!integer(call.prompt_tokens)||!integer(call.output_tokens))usage.calls_with_incomplete_usage++;
      if(["RESERVED","DISPATCHED","UNKNOWN"].includes(call.status))usage.unsettled_calls++;
      return {ordinal:index+1,status:safeEnum(call.status,callStatuses),action_kind:call.action_kind===null?null:safeEnum(call.action_kind,actions),
        started_at:call.created_at,pending_seconds:call.pending_seconds===null?null:Number(call.pending_seconds),
        client_duration_ms:finite(call.duration_ms)?call.duration_ms:null,
        prompt_tokens:integer(call.prompt_tokens)?call.prompt_tokens:null,output_tokens:integer(call.output_tokens)?call.output_tokens:null};
    });
    const limitKeys=["model_calls","reads","plan_repairs","no_progress"];
    if(!integer(usage.known_prompt_tokens)||!integer(usage.known_output_tokens))throw error("STATUS_ACCOUNTING_OUT_OF_RANGE");
    const limits=Object.fromEntries(limitKeys.map(key=>[key,integer(row.limits?.[key])?row.limits[key]:null]));
    const fingerprint=value=>typeof value==="string"&&/^[a-f0-9]{40}$/.test(value)?value:null;
    const result={schema_version:1,scope:"READ_ONLY_LOCAL_LEDGER_STATUS_NOT_A_VERDICT",run_id:runId,
      observed_at:row.observed_at,started_at:row.created_at,status:safeEnum(row.status,runStatuses),
      baseline_sha:fingerprint(row.baseline_sha),candidate_sha:fingerprint(row.candidate_sha),
      budgets:{limits,model_calls_recorded:calls.length,model_calls_reserved:integer(row.model_calls_used)?row.model_calls_used:null,
        reads_reserved:integer(row.reads_used)?row.reads_used:null,
        repair_attempts_reserved:row.repair_status===null?0:integer(row.repair_attempts_used)?row.repair_attempts_used:null},
      repair_status:row.repair_status===null?null:safeEnum(row.repair_status,new Set(["PENDING","SATISFIED","EXHAUSTED"])),
      draft_status:row.draft_status===null?null:safeEnum(row.draft_status,new Set(["BOUND_PLAN","NEEDS_REVISION","REOPENED"])),
      usage,calls:projected,operations:operations.map(o=>({status:safeEnum(o.status,operationStatuses),action_kind:safeEnum(o.action_kind,actions),count:o.count})),
      accounting_consistent:row.model_calls_used===calls.length,
      business_verdict:"NOT_ASSESSED_BY_STATUS_COMMAND",dispatch_performed:false};
    await client.query("COMMIT");return result;
  } catch(e) {await client.query("ROLLBACK");throw e;}
}

/** 严格参数数组；不接受 SQL、URL 参数、内联凭据或模型给出的路径。 */
export function parseArguments(args) {
  if(args.length!==4||args[0]!=="--run-id"||!UUID.test(args[1])||args[2]!=="--database-url-file"||!args[3])throw error("STATUS_ARGUMENTS_INVALID");
  return {runId:args[1],databaseFile:args[3]};
}

export async function main(args=process.argv.slice(2)) {
  let client;
  try {
    const {runId,databaseFile}=parseArguments(args);
    client=new Client({connectionString:readPrivateDatabaseUrl(databaseFile),connectionTimeoutMillis:3000,
      application_name:"egap-read-only-status"});
    await client.connect();console.log(JSON.stringify(await readRunStatus(client,runId),null,2));return 0;
  } catch(e) {console.error(JSON.stringify({error_code:e?.safeCode??"STATUS_DATABASE_UNAVAILABLE"}));return 1;}
  finally{if(client)await client.end().catch(()=>{});}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)process.exitCode=await main();
