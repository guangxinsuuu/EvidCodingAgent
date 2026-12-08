import {dirname,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {ProtectedFinalStore} from "@egap/verify-runtime/protected-final";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

type Config={schema_version:1;database_url_file:string;subject?:{tenant_id:string;project_id:string;run_id:string}};
function exact(value:unknown,keys:readonly string[]):boolean{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}

/**
 * 私有安装配置 → 受保护 Registry → 独立原件核对 → PostgreSQL GateDecision。
 * migrate 由部署身份单独执行。evaluate 只接受已登记身份，无法提交规则、结果正文或发布动作。
 */
export async function protectedFinalMain(argv=process.argv.slice(2)):Promise<void>{
  if(argv.length!==3||!["migrate","evaluate"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("FINAL_USAGE_MIGRATE_OR_EVALUATE_CONFIG");
  const evaluating=argv[0]==="evaluate",filename=resolve(argv[2]!);
  const config=JSON.parse((await readPhasePrivateFile(filename,8192)).toString("utf8")) as Config;
  if(!exact(config,["schema_version","database_url_file",...(evaluating?["subject"]:[])])||config.schema_version!==1||
    typeof config.database_url_file!=="string"||
    evaluating&&!exact(config.subject,["tenant_id","project_id","run_id"]))throw new Error("FINAL_CONFIG_INVALID");
  const databaseUrl=(await readPhasePrivateFile(resolve(dirname(filename),config.database_url_file),8192)).toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const service=new ProtectedFinalStore(databaseUrl);
  try {
    if(!evaluating) {
      await service.migrate();
      process.stdout.write(JSON.stringify({status:"FINAL_LEDGER_INSTALLED"})+"\n");
      return;
    }
    const result=await service.evaluate(config.subject!);
    process.stdout.write(JSON.stringify({status:result.status,decision_ref:result.decision_ref,registry_revision:result.registry_revision,
      recorded_at:result.recorded_at,verified_count:result.verified.length,issue_codes:result.issues.map(issue=>issue.code),
      final_eligible:result.final_eligible,release_authorized:result.release_authorized})+"\n");
  } finally {await service.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void protectedFinalMain().catch(error=>{
    // pg/解析错误可能包含私有原件或连接信息。CLI 仅打印固定内部错误码。
    const code=error instanceof Error&&/^FINAL_[A-Z0-9_]+$/.test(error.message)?error.message:"FINAL_EVALUATION_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"FINAL_NO_DECISION",code})+"\n");process.exitCode=1;
  });
}
