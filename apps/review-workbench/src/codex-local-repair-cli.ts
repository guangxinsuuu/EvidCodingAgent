import path from "node:path";
import {pathToFileURL} from "node:url";
import {rm} from "node:fs/promises";
import {digest} from "@egap/verify-runtime/review-inputs";
import {LocalCodexProposalPort,type LocalCodexConfig} from "./codex-local-provider.js";
import {assertLocalDatabase} from "./config.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import {localRepairReservation,RepairApprovalStore,repairApprovalId,validateLocalRepairPolicy} from "./repair-approvals.js";
import {exportPhaseRepairBrief,readLocalRepairProject} from "./repair-brief.js";
import {loadGitHubRepairSource} from "./github-repair-source.js";
import {loadGitHubReplayRepairSource,replayRepairProtocol} from "./github-replay-repair-source.js";
import {loadGitHubR6FollowUpReview} from "./github-r6-followup-review.js";
import {GitBaselineRestorePort,gitBaselineRestoreAdapter} from "./git-baseline-restore.js";
import {followUpComparisonRepairAdapter} from "./repair-scope-request.js";
import {reuseFrozenRepairRepository} from "./repair-candidate.js";
import {saasFollowUpTicket} from "./repair-follow-up-custody.js";
import {prepareLocalRepairRecheck} from "./repair-recheck.js";
import {runLocalRepairRecheckReview} from "./repair-recheck-worker.js";
import {runLocalRepair} from "./repair-worker.js";
import {ReviewStore} from "./store.js";

function exact(value:unknown,keys:readonly string[]):boolean{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}
type RepairConfig = {
  provider:LocalCodexConfig|{kind:"GIT_BASELINE_LINE_RESTORE"};workbench_dsn_file:string;
  source_checkout:string;attempt_root:string;policy:unknown;approval_id:string;continuation_of?:string;
}&({schema_version:1;phase_worker_config_file:string;saas_repair_project_file?:string}|
  {schema_version:2;repair_recheck_worker_config_file:string}|
  {schema_version:3;github_repair_source_file:string;github_original_phase_file?:string}|
  {schema_version:4;github_r6_followup_review_file:string}|
  {schema_version:5;github_replay_repair_source_file:string;original_replay_comparison_file?:string});

/**
 * identify 只返回供 Workbench 登记的通道身份。run 从私有配置重装同一审阅对象，
 * 仍须存在符合条件的人员批准，由 Repair Worker 在 PG 重新准入后才调用真实工具。
 * prepare-recheck 从已结算的 C1 导出只读复验票；新实验许可仍由独立执行域决定。
 */
export async function codexLocalRepairMain(argv=process.argv.slice(2)):Promise<void>{
  if(argv.length!==3||!["identify","run","prepare-recheck"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("REPAIR_CODEX_USAGE_IDENTIFY_RUN_OR_RECHECK_CONFIG");
  const filename=path.resolve(argv[2]!),read=async(name:string)=>
    (await readPhasePrivateFile(path.resolve(path.dirname(filename),name),65536)).toString("utf8").trim();
  const config:RepairConfig=JSON.parse(await read(filename));
  const followUp=config?.schema_version===2,github=config?.schema_version===3,githubFollowUp=config?.schema_version===4;
  const githubReplay=config?.schema_version===5;
  const restore=exact(config?.provider,["kind"])&&"kind" in config.provider&&config.provider.kind==="GIT_BASELINE_LINE_RESTORE";
  const coder=config?.provider as LocalCodexConfig;
  const fields=["schema_version","provider",...(argv[0]==="identify"?[]:[
    github?"github_repair_source_file":githubReplay?"github_replay_repair_source_file":githubFollowUp?"github_r6_followup_review_file":
      followUp?"repair_recheck_worker_config_file":"phase_worker_config_file",
    "workbench_dsn_file","source_checkout","attempt_root","policy","approval_id",
    ...(github&&argv[0]==="prepare-recheck"?["github_original_phase_file"]:[]),
    ...(githubReplay&&argv[0]==="prepare-recheck"?["original_replay_comparison_file"]:[]),
    ...(config?.schema_version===1&&config.saas_repair_project_file!==undefined?["saas_repair_project_file"]:[]),
    ...(!github&&!githubReplay&&config?.continuation_of!==undefined?["continuation_of"]:[])])];
  const validProvider=restore?githubFollowUp:exact(coder,["docker_binary","docker_socket","image_id","model",
    ...(coder?.source_context!==undefined?["source_context"]:[])])&&
    exact(coder.model,["endpoint","name","digest","timeoutMs","maxOutputTokens",...(coder.model?.seed!==undefined?["seed"]:[])]);
  if(!exact(config,fields)||(config.schema_version!==1&&!followUp&&!github&&!githubFollowUp&&!githubReplay)||!validProvider||
    (githubFollowUp&&argv[0]!=="identify"&&Boolean(config.continuation_of)!==restore))
    throw new Error("REPAIR_CODEX_CONFIG_INVALID");
  const provider=restore?new GitBaselineRestorePort():new LocalCodexProposalPort(coder);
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
  const resolveSource=(name:string)=>{
    if(typeof name!=="string"||!name.trim())throw new Error("REPAIR_CODEX_CONFIG_INVALID");
    return path.resolve(path.dirname(filename),name);
  };
  const input=config.schema_version===1?await loadPhaseResultWorker(resolveSource(config.phase_worker_config_file)):undefined;
  const saasProjectFile=config.schema_version===1&&config.saas_repair_project_file!==undefined?
    resolveSource(config.saas_repair_project_file):undefined;
  const followUpFile=config.schema_version===2?resolveSource(config.repair_recheck_worker_config_file):undefined;
  const githubFollowUpFile=config.schema_version===4?resolveSource(config.github_r6_followup_review_file):undefined;
  const githubSource=config.schema_version===3?await loadGitHubRepairSource(resolveSource(config.github_repair_source_file)):undefined;
  const replaySource=config.schema_version===5?await loadGitHubReplayRepairSource(resolveSource(config.github_replay_repair_source_file)):undefined;
  const currentFollowUp=async()=>{
    if(!githubFollowUpFile)return runLocalRepairRecheckReview(followUpFile!,"load-follow-up",new AbortController().signal);
    // C2 的源码负责人和比较材料必须与当前独立复验一致，所有模型请求仍由既有编码 Worker 派发。
    const current=await loadGitHubR6FollowUpReview(githubFollowUpFile,AbortSignal.timeout(25_000));
    if(policy.approver_actor_id!==current.approver_actor_id||
      ![followUpComparisonRepairAdapter,gitBaselineRestoreAdapter].includes(provider.identity.adapter))
      throw new Error("REPAIR_CODEX_FOLLOWUP_SOURCE_CHANGED");
    return current;
  };
  const workbench=new ReviewStore(dsn);
  try{
    const approvals=new RepairApprovalStore(workbench.pool);
    await approvals.migrate();
    const id=githubSource?await approvals.installGitHub(githubSource,policy,config.approval_id):
      replaySource?await approvals.installGitHubReplay(replaySource,policy,config.approval_id):
      await approvals.install(async()=>input?exportPhaseRepairBrief(input,policy.provider?.adapter,
      saasProjectFile?await readLocalRepairProject(saasProjectFile):undefined):(await currentFollowUp()).brief,
      policy,config.approval_id,config.continuation_of);
    if(argv[0]==="prepare-recheck") {
      const reservation=localRepairReservation(approvals.executionObject(id));
      const reviewed=approvals.executionObject(id).brief;
      const githubPhase=config.schema_version===3?resolveSource(config.github_original_phase_file??""):undefined;
      if(githubPhase)await readPhasePrivateFile(githubPhase,65536);
      const replayComparison=config.schema_version===5?resolveSource(config.original_replay_comparison_file??""):undefined;
      if(replayComparison)await readPhasePrivateFile(replayComparison,16384);
      const folder=path.join(config.attempt_root,reservation.attempt_id);
      const recheckRoot=path.join(folder,"independent-input");
      const recheck=await prepareLocalRepairRecheck(approvals,id,config.attempt_root,recheckRoot);
      if(recheck.subject.provider_mode!=="live")throw new Error("REPAIR_CODEX_LIVE_CANDIDATE_REQUIRED");
      const previous=followUpFile||githubFollowUpFile?await currentFollowUp():undefined;
      if(previous&&digest(previous.brief)!==digest(approvals.executionObject(id).brief))
        throw new Error("REPAIR_CODEX_FOLLOWUP_SOURCE_CHANGED");
      const invalidImage=recheck.subject.retained_obligation.source_result_protocol==="ml-invalid-image-v1";
      const saasAdmission=recheck.subject.retained_obligation.source_result_protocol==="saas-reevaluation-admission-v1";
      const saasReplay=recheck.subject.retained_obligation.source_result_protocol===replayRepairProtocol;
      if(saasReplay!==Boolean(replayComparison))throw new Error("REPAIR_CODEX_REPLAY_COMPARISON_REQUIRED");
      if(saasAdmission&&previous&&(!previous.prior_recheck_result_config_file||!previous.prior_recheck_worker_config_file))
        throw new Error("REPAIR_CODEX_FOLLOWUP_SOURCE_CHANGED");
      const ticket={classification:saasReplay?"LOCAL_LIVE_CODEX_SAAS_R6_REPLAY_RECHECK":
        invalidImage?"LOCAL_LIVE_CODEX_INVALID_IMAGE_RECHECK":
        saasAdmission?(previous?saasFollowUpTicket:"LOCAL_LIVE_CODEX_SAAS_R6_RECHECK"):
        previous?"LOCAL_LIVE_CODEX_CALIBRATION_FOLLOW_UP":"LOCAL_LIVE_CODEX_CALIBRATION",
        subject:recheck.subject,subject_digest:recheck.subject_digest,verified_git_repository:recheck.repository,
        ...(replayComparison?{original_comparison_config_file:replayComparison}:
          {original_phase_file:githubPhase??previous?.original_phase_file??input!.phaseConfigFile}),
        original_permit_id:reviewed.authority==="GITHUB_SCOPED_VERIFICATION"?reviewed.github_origin.permit_id:
          previous?.original_permit_id??input!.permitId,
        ...(invalidImage||saasAdmission||saasReplay||previous?{workbench_dsn_file:resolveSource(config.workbench_dsn_file)}:{}),
        ...(previous?{
          prior_recheck_ticket_file:previous.prior_recheck_ticket_file,
          prior_recheck_permit_id:previous.prior_recheck_permit_id,
          ...(saasAdmission?{prior_recheck_result_config_file:previous.prior_recheck_result_config_file,
            prior_recheck_worker_config_file:previous.prior_recheck_worker_config_file}:{})}:{})};
      const output=path.join(folder,"recheck-input.private.json"),bytes=Buffer.from(JSON.stringify(ticket)+"\n");
      await publishPrivateOnce(output,bytes);
      // 重新导入同一 Git Bundle 会生成新的临时目录。并发者复用首张票的对象库，仍核对整份业务绑定。
      const {verified_git_repository:savedRepo,...saved}=JSON.parse((await readPhasePrivateFile(output,65536)).toString("utf8"));
      const {verified_git_repository:_generated,...expected}=ticket;
      if(digest(saved)!==digest(expected)) {
        if(savedRepo!==recheck.repository)await rm(recheck.directory,{recursive:true,force:true});
        throw new Error("REPAIR_CODEX_RECHECK_TICKET_CONFLICT");
      }
      await reuseFrozenRepairRepository(savedRepo,recheck);
      process.stdout.write(JSON.stringify({status:"CODEX_RECHECK_TICKET_FROZEN",subject_digest:recheck.subject_digest,
        candidate_commit:recheck.subject.source.candidate.commit,ticket_file:output,execution_authorized:false,release_authorized:false})+"\n");
      return;
    }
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
