import {dirname,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {ProtectedFinalAuthorityWriter,ProtectedFinalStore,finalOriginalByteLimit,validateFinalCandidateScope,
  type FinalAuthoritySnapshot,type FinalCandidateScope,type FinalDatabaseRoles} from "@egap/verify-runtime/protected-final";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

type Config={schema_version:1|2;database_url_file:string;subject?:{tenant_id:string;project_id:string;run_id:string};
  authority_roles?:FinalDatabaseRoles;evaluator_role?:string;expected_scope?:FinalCandidateScope;decision_ref?:string};
function exact(value:unknown,keys:readonly string[]):boolean{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}

async function localFinalDatabase(filename:string,databaseFile:string):Promise<string>{
  const url=(await readPhasePrivateFile(resolve(dirname(filename),databaseFile),8192)).toString("utf8").trim();
  assertLocalDatabase(url);
  return url;
}

/** 独立岗位各用自己的私有配置和 DB 登录。载入外部冻结资料；此入口不生成签名和 QA 结果。 */
async function importAuthorityFile(command:"register-snapshot"|"add-original",filename:string):Promise<void>{
  type Input={schema_version:2;database_url_file:string;snapshot_file:string;expected_registry_revision:string;
    original_file:string;scope:FinalCandidateScope;evidence_ref:string;evidence_sha256:string};
  const config=JSON.parse((await readPhasePrivateFile(filename,65536)).toString("utf8")) as Input;
  const registering=command==="register-snapshot";
  const keys=["schema_version","database_url_file",...(registering?["snapshot_file","expected_registry_revision"]:
    ["original_file","scope","evidence_ref","evidence_sha256"])];
  if(!exact(config,keys)||config.schema_version!==2||typeof config.database_url_file!=="string"||
    typeof (registering?config.snapshot_file:config.original_file)!=="string"||
    (registering&&typeof config.expected_registry_revision!=="string"))throw new Error("FINAL_AUTHORITY_CONFIG_INVALID");
  const inputFile=resolve(dirname(filename),registering?config.snapshot_file:config.original_file);
  const db=new ProtectedFinalAuthorityWriter(await localFinalDatabase(filename,config.database_url_file));
  try {
    let receipt;
    if(registering) {
      const snapshot=JSON.parse((await readPhasePrivateFile(inputFile,8*1024*1024)).toString("utf8")) as FinalAuthoritySnapshot;
      receipt=await db.registerSnapshot(snapshot,config.expected_registry_revision);
    } else {
      validateFinalCandidateScope(config.scope);
      const original=await readPhasePrivateFile(inputFile,finalOriginalByteLimit);
      receipt=await db.addOriginal(config.scope,config.evidence_ref,config.evidence_sha256,original);
    }
    process.stdout.write(JSON.stringify(receipt)+"\n");
  } finally {await db.close();}
}

/**
 * 私有安装配置 → 受保护 Registry → 独立原件核对 → PostgreSQL GateDecision。
 * v2 migrate 由部署身份给已有的三个角色授权。v2 evaluate 必须以指定裁决角色连接。
 * v1 配置继续用于本机验证。v2 inspect 校验 Registry 收据。两个导入命令使用各自写入凭据。
 */
export async function protectedFinalMain(argv=process.argv.slice(2)):Promise<void>{
  const command=argv[0];
  if(argv.length!==3||argv[1]!=="--config")throw new Error("FINAL_USAGE_COMMAND_CONFIG");
  const filename=resolve(argv[2]!);
  if(command==="register-snapshot"||command==="add-original")return importAuthorityFile(command,filename);
  if(!command||!["migrate","evaluate","inspect"].includes(command))throw new Error("FINAL_USAGE_COMMAND_CONFIG");
  const evaluating=command==="evaluate",inspecting=command==="inspect";
  const config=JSON.parse((await readPhasePrivateFile(filename,8192)).toString("utf8")) as Config;
  const separated=config?.schema_version===2;
  const keys=["schema_version","database_url_file",...(inspecting?["expected_scope","decision_ref"]:
    [...(evaluating?["subject"]:[]),...(separated?[evaluating?"evaluator_role":"authority_roles"]:[])])];
  if(!exact(config,keys)||![1,2].includes(config.schema_version)||typeof config.database_url_file!=="string"||
    (evaluating&&!exact(config.subject,["tenant_id","project_id","run_id"]))||
    (inspecting&&(!separated||typeof config.decision_ref!=="string"))||
    (!inspecting&&separated&&(evaluating?typeof config.evaluator_role!=="string":
      !exact(config.authority_roles,["registry_writer","qa_original_writer","evaluator"]))))
    throw new Error("FINAL_CONFIG_INVALID");
  if(inspecting)validateFinalCandidateScope(config.expected_scope);
  const service=new ProtectedFinalStore(await localFinalDatabase(filename,config.database_url_file));
  try {
    if(inspecting){
      const receipt=await service.receiptFreshness(config.expected_scope!,config.decision_ref!);
      process.stdout.write(JSON.stringify(receipt)+"\n");
      return;
    }
    if(!evaluating) {
      await service.migrate(config.authority_roles);
      process.stdout.write(JSON.stringify({status:"FINAL_LEDGER_INSTALLED",...(separated?{separate_role_grants:true}:{})})+"\n");
      return;
    }
    if(separated)await service.assertEvaluatorRole(config.evaluator_role!);
    const result=await service.evaluate(config.subject!);
    process.stdout.write(JSON.stringify({status:result.status,decision_ref:result.decision_ref,registry_revision:result.registry_revision,
      recorded_at:result.recorded_at,verified_count:result.verified.length,issue_codes:result.issues.map(issue=>issue.code),
      final_eligible:result.final_eligible,release_authorized:result.release_authorized,
      ...(separated?{role_separation_checked:true}:{})})+"\n");
  } finally {await service.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void protectedFinalMain().catch(error=>{
    // pg/解析错误可能包含私有原件或连接信息。CLI 仅打印固定内部错误码。
    const code=error instanceof Error&&/^FINAL_[A-Z0-9_]+$/.test(error.message)?error.message:"FINAL_EVALUATION_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"FINAL_NO_DECISION",code})+"\n");process.exitCode=1;
  });
}
