import pg from "pg";
import path from "node:path";
import {buildRetainedPhasePlanReview,digest,ProjectReviewAdmission,SourceReaderSet,validateBundle,
  type Json,type PhaseReviewSnapshot,type RegisteredReviewProject} from "@egap/verify-runtime/review-inputs";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const git=/^[a-f0-9]{40}$/;
const person=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function check(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}
function object(value:unknown):value is Json {return value!==null&&typeof value==="object"&&!Array.isArray(value);}

/** 工作台只读取原模型、提案和停止动作的同一 PostgreSQL 截面，不接受上传的投影。 */
async function readStoppedSnapshot(databaseUrl:string,runId:string):Promise<PhaseReviewSnapshot> {
  const client=new pg.Client({connectionString:databaseUrl,connectionTimeoutMillis:3500,statement_timeout:5000,query_timeout:5500,
    application_name:"egap_phase_plan_review_readonly"});
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const run=(await client.query<PhaseReviewSnapshot["run"]>(
      "SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=$1",[runId])).rows[0];
    check(run,"PHASE_DRAFT_REVIEW_RUN_NOT_FOUND");
    const operations=(await client.query<PhaseReviewSnapshot["operations"][number]>(
      "SELECT id,proposal_id,proposal,status,result FROM verify_runtime.operations WHERE run_id=$1 ORDER BY created_at,id LIMIT 257",[runId])).rows;
    const calls=(await client.query<PhaseReviewSnapshot["calls"][number]>(
      "SELECT id,status,basis,context_ref,applied,proposal,raw_response FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id LIMIT 129",[runId])).rows;
    const observed=(await client.query<{at:Date}>("SELECT transaction_timestamp() AS at")).rows[0]!.at;
    await client.query("COMMIT");
    return {run,operations,calls,observed_at:observed.toISOString()};
  } finally {await client.end();}
}

export interface LocalPhasePlanReviewSource {
  tenant_id:string;
  reviewer_actor_id:string;
  installation_digest:string;
  readCurrent():Promise<Json>;
}

/**
 * 可信安装文件指定 Run、B/C、人员与连接。浏览器只能选择安装者登记的对象。
 * 读取、批准前重验配置字节与 ACL；来源不可用时拒绝旧计划授权。这个端口没有派发方法。
 */
export async function loadLocalPhasePlanReviewSource(filename:string):Promise<LocalPhasePlanReviewSource> {
  const files=new Map<string,{limit:number;bytes:Buffer}>();
  const read=async(filename:string,limit:number)=>{
    const file=path.resolve(PHASE_WORKER_ROOT,filename);
    const bytes=await readPhasePrivateFile(file,limit);
    files.set(file,{limit,bytes});
    return {file,text:bytes.toString("utf8")};
  };
  const main=await read(filename,16384);
  const value:unknown=JSON.parse(main.text);
  const keys=["schema_version","run_id","baseline_sha","candidate_sha","tenant_id","reviewer_actor_id","runtime_dsn_file",
    "source_reader_configs","registered_project_file"];
  check(object(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k))&&value.schema_version===1&&
    typeof value.run_id==="string"&&uuid.test(value.run_id)&&typeof value.baseline_sha==="string"&&git.test(value.baseline_sha)&&
    typeof value.candidate_sha==="string"&&git.test(value.candidate_sha)&&value.baseline_sha!==value.candidate_sha&&
    typeof value.tenant_id==="string"&&person.test(value.tenant_id)&&typeof value.reviewer_actor_id==="string"&&person.test(value.reviewer_actor_id)&&
    typeof value.runtime_dsn_file==="string"&&value.runtime_dsn_file.length>0&&
    Array.isArray(value.source_reader_configs)&&value.source_reader_configs.length<=4&&
    value.source_reader_configs.every(name=>typeof name==="string"&&name.length>0)&&
    (value.registered_project_file===null||typeof value.registered_project_file==="string"&&value.registered_project_file.length>0),
    "PHASE_DRAFT_REVIEW_CONFIG_INVALID");
  const databaseUrl=(await read(value.runtime_dsn_file,16384)).text.trim();assertLocalDatabase(databaseUrl);
  const expected={run_id:value.run_id,baseline_sha:value.baseline_sha,candidate_sha:value.candidate_sha};
  const tenant=value.tenant_id,reviewer=value.reviewer_actor_id;
  const project=value.registered_project_file ? new ProjectReviewAdmission(
    JSON.parse((await read(value.registered_project_file,32768)).text) as RegisteredReviewProject) : undefined;
  check(!project||project.profile.tenant_id===tenant,"PHASE_DRAFT_REVIEW_PROJECT_CONFLICT");
  const paths:string[]=[];
  for(const name of value.source_reader_configs as string[])paths.push((await read(name,65536)).file);
  const installationDigest=digest([...files].sort(([a],[b])=>a.localeCompare(b)).map(([file,{bytes}])=>
    [file,digest(bytes.toString("utf8"))]));
  const sourceReader=paths.length?SourceReaderSet.fromFiles(paths):undefined;
  const assertInstalled=async()=>{
    for(const [file,meta] of files)
      check((await readPhasePrivateFile(file,meta.limit)).equals(meta.bytes),"PHASE_DRAFT_REVIEW_INSTALLATION_CHANGED");
  };
  return {tenant_id:tenant,reviewer_actor_id:reviewer,installation_digest:installationDigest,
    async readCurrent() {
      await assertInstalled();
      const snapshot=await readStoppedSnapshot(databaseUrl,expected.run_id);
      const draft=buildRetainedPhasePlanReview(snapshot,expected,project);
      const bundle=validateBundle(snapshot.run.bundle);
      if(bundle.external_sources?.length) {
        check(sourceReader,"PHASE_DRAFT_REVIEW_SOURCE_READER_REQUIRED");
        await sourceReader.authorize(bundle);
      }
      await assertInstalled();
      return draft;
    }};
}
