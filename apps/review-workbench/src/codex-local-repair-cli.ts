import path from "node:path";
import {pathToFileURL} from "node:url";
import {digest} from "@egap/verify-runtime/review-inputs";
import {LocalCodexProposalPort,type LocalCodexConfig} from "./codex-local-provider.js";
import {assertLocalDatabase} from "./config.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import {RepairApprovalStore,repairApprovalId,validateLocalRepairPolicy} from "./repair-approvals.js";
import {exportPhaseRepairBrief} from "./repair-brief.js";
import {runLocalRepair} from "./repair-worker.js";
import {ReviewStore} from "./store.js";

function exact(value:unknown,keys:readonly string[]):boolean{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}
interface RepairConfig {
  schema_version:1;provider:LocalCodexConfig;phase_worker_config_file:string;workbench_dsn_file:string;
  source_checkout:string;attempt_root:string;policy:unknown;approval_id:string;
}

/**
 * identify 只返回供 Workbench 登记的通道身份。run 从私有配置重装同一审阅对象，
 * 仍须存在符合条件的人员批准，由 Repair Worker 在 PG 重新准入后才调用真实工具。
 */
export async function codexLocalRepairMain(argv=process.argv.slice(2)):Promise<void>{
  if(argv.length!==3||!["identify","run"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("REPAIR_CODEX_USAGE_IDENTIFY_OR_RUN_CONFIG");
  const filename=path.resolve(argv[2]!),read=async(name:string)=>
    (await readPhasePrivateFile(path.resolve(path.dirname(filename),name),65536)).toString("utf8").trim();
  const config:RepairConfig=JSON.parse(await read(filename));
  const fields=["schema_version","provider",...(argv[0]==="identify"?[]:[
    "phase_worker_config_file","workbench_dsn_file","source_checkout","attempt_root","policy","approval_id"])];
  if(!exact(config,fields)||config.schema_version!==1||!exact(config.provider,["docker_binary","docker_socket","image_id","model"])||
    !exact(config.provider.model,["endpoint","name","digest","timeoutMs","maxOutputTokens",...(config.provider.model?.seed!==undefined?["seed"]:[])]))
    throw new Error("REPAIR_CODEX_CONFIG_INVALID");
  const provider=new LocalCodexProposalPort(config.provider);
  if(argv[0]==="identify"){
    process.stdout.write(JSON.stringify({status:"REPAIR_CODEX_PROVIDER_IDENTITY",provider:provider.identity,repair_authorized:false})+"\n");
    return;
  }
  if(!repairApprovalId.test(config.approval_id)||!path.isAbsolute(config.source_checkout)||!path.isAbsolute(config.attempt_root))
    throw new Error("REPAIR_CODEX_CONFIG_INVALID");
  const policy=validateLocalRepairPolicy(config.policy);
  if(digest(policy.provider??null)!==digest(provider.identity))throw new Error("REPAIR_PROVIDER_OUTSIDE_APPROVAL");
  const dsn=await read(config.workbench_dsn_file);
  assertLocalDatabase(dsn);
  process.chdir(PHASE_WORKER_ROOT);
  const input=await loadPhaseResultWorker(path.resolve(path.dirname(filename),config.phase_worker_config_file));
  const workbench=new ReviewStore(dsn);
  try{
    const approvals=new RepairApprovalStore(workbench.pool);
    await approvals.migrate();
    const id=await approvals.install(()=>exportPhaseRepairBrief(input),policy,config.approval_id);
    const result=await runLocalRepair(approvals,id,config.source_checkout,config.attempt_root,provider);
    process.stdout.write(JSON.stringify(result)+"\n");
  }finally{await workbench.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  void codexLocalRepairMain().catch(error=>{
    const code=error instanceof Error&&/^REPAIR_[A-Z0-9_]+$/.test(error.message)?error.message:"REPAIR_CODEX_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"REPAIR_CODEX_NOT_COMPLETED",code})+"\n");process.exitCode=1;
  });
}
