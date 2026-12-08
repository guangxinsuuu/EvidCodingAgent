import {dirname,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {ProtectedFinalStore,type FinalCandidateScope,type FinalDatabaseRoles} from "@egap/verify-runtime/protected-final";
import {assertLocalDatabase} from "./config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";

type Config={schema_version:1|2;database_url_file:string;subject?:{tenant_id:string;project_id:string;run_id:string};
  authority_roles?:FinalDatabaseRoles;evaluator_role?:string;expected_scope?:FinalCandidateScope;decision_ref?:string};
const scopeKeys=["tenant_id","project_id","run_id","candidate_epoch","baseline_commit","candidate_commit","candidate_tree",
  "release_manifest_sha256","contract_bundle_sha256","acceptance_profile_sha256"];
function exact(value:unknown,keys:readonly string[]):boolean{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}

/**
 * 私有安装配置 → 受保护 Registry → 独立原件核对 → PostgreSQL GateDecision。
 * v2 migrate 由部署身份给已有的三个角色授权。v2 evaluate 必须以指定裁决角色连接。
 * v1 配置继续用于本机验证。v2 inspect 校验指定决定和预期候选的 Registry 收据新鲜度。
 */
export async function protectedFinalMain(argv=process.argv.slice(2)):Promise<void>{
  if(argv.length!==3||!["migrate","evaluate","inspect"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("FINAL_USAGE_MIGRATE_EVALUATE_OR_INSPECT_CONFIG");
  const evaluating=argv[0]==="evaluate",inspecting=argv[0]==="inspect",filename=resolve(argv[2]!);
  const config=JSON.parse((await readPhasePrivateFile(filename,8192)).toString("utf8")) as Config;
  const separated=config?.schema_version===2;
  const keys=["schema_version","database_url_file",...(inspecting?["expected_scope","decision_ref"]:
    [...(evaluating?["subject"]:[]),...(separated?[evaluating?"evaluator_role":"authority_roles"]:[])])];
  if(!exact(config,keys)||![1,2].includes(config.schema_version)||typeof config.database_url_file!=="string"||
    (evaluating&&!exact(config.subject,["tenant_id","project_id","run_id"]))||
    (inspecting&&(!separated||!exact(config.expected_scope,scopeKeys)||typeof config.decision_ref!=="string"))||
    (!inspecting&&separated&&(evaluating?typeof config.evaluator_role!=="string":
      !exact(config.authority_roles,["registry_writer","qa_original_writer","evaluator"]))))
    throw new Error("FINAL_CONFIG_INVALID");
  const databaseUrl=(await readPhasePrivateFile(resolve(dirname(filename),config.database_url_file),8192)).toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const service=new ProtectedFinalStore(databaseUrl);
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
