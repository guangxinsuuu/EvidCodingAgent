import type {LocalIdentity} from "./auth.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {exportPhaseRepairBrief,readLocalRepairProject} from "./repair-brief.js";
import {runLocalRepairRecheckReview} from "./repair-recheck-worker.js";
import {validateLocalRepairPolicy,type RepairApprovalStore} from "./repair-approvals.js";
import type {RepairResultReader} from "./repair-review-routes.js";
import {loadGitHubRepairRecheckReader} from "./github-repair-recheck-reader.js";
import {loadGitHubRepairSource} from "./github-repair-source.js";
import {loadGitHubReplayRepairSource} from "./github-replay-repair-source.js";
import {loadGitHubR6FollowUpReview} from "./github-r6-followup-review.js";
import {followUpComparisonRepairAdapter} from "./repair-scope-request.js";
import {gitBaselineRestoreAdapter} from "./git-baseline-restore.js";

/**
 * 私有 Workbench 配置 → 当前登记项目/原 QA → 待审对象。配置只指定已受信的
 * Phase Worker 文件、已完成的真实复验与既有会话身份。源和审批身份必须同租户。
 */
export async function installRepairReviews(store:RepairApprovalStore,entries:unknown,identities:LocalIdentity[],
  resultReaders?:Map<string,RepairResultReader>) {
  if(!Array.isArray(entries)||entries.length>16)throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
  for(const raw of entries) {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||!Object.hasOwn(raw,"policy"))
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    if(Object.hasOwn(raw,"github_r6_followup_review_file")) {
      const filename:unknown=raw.github_r6_followup_review_file,policy=validateLocalRepairPolicy(raw.policy);
      const restored=policy.provider?.adapter===gitBaselineRestoreAdapter,continuation:unknown=raw.continuation_of;
      const hasResult=Object.hasOwn(raw,"github_recheck_result_file"),resultFile:unknown=raw.github_recheck_result_file;
      if(Object.keys(raw).length!==2+Number(restored)+Number(hasResult)||typeof filename!=="string"||!filename.trim()||filename.length>1024||
        (!restored&&policy.provider?.adapter!==followUpComparisonRepairAdapter)||(restored&&typeof continuation!=="string")||
        hasResult&&(!resultReaders||typeof resultFile!=="string"||!resultFile.trim()||resultFile.length>1024))
        throw new Error("GITHUB_R6_FOLLOWUP_REVIEW_INSTALLATION_INVALID");
      const results=typeof resultFile==="string"?await loadGitHubRepairRecheckReader(resultFile,2):undefined;
      // C1 复验形成新的待审范围。由旧记录确认同一个负责人，必须等待这个新对象自己的决定。
      const id=await store.install(async()=>{
        const next=await loadGitHubR6FollowUpReview(filename,AbortSignal.timeout(25_000));
        if(next.approver_actor_id!==policy.approver_actor_id||!identities.some(({actor})=>
          actor.id===next.approver_actor_id&&actor.tenant_id===next.brief.project.tenant_id&&actor.role==="SOURCE"))
          throw new Error("REPAIR_APPROVER_NOT_REGISTERED");
        return next.brief;
      },policy,undefined,restored?String(continuation):undefined);
      if(results&&resultReaders) {
        if(resultReaders.has(id))throw new Error("REPAIR_RECHECK_INSTALLATION_CONFLICT");
        resultReaders.set(id,results);
      }
      continue;
    }
    const githubReplay=Object.hasOwn(raw,"github_replay_repair_source_file");
    if(githubReplay||Object.hasOwn(raw,"github_repair_source_file")) {
      const filename:unknown=githubReplay?(raw as Record<string,unknown>).github_replay_repair_source_file:
        (raw as Record<string,unknown>).github_repair_source_file;
      const hasResult=Object.hasOwn(raw,"github_recheck_result_file"),resultFile:unknown=raw.github_recheck_result_file;
      if(Object.keys(raw).length!==2+Number(hasResult)||typeof filename!=="string"||!filename.trim()||filename.length>1024||
        hasResult&&(githubReplay||!resultReaders||typeof resultFile!=="string"||!resultFile.trim()||resultFile.length>1024))
        throw new Error("GITHUB_REPAIR_REVIEW_INSTALLATION_INVALID");
      const source=githubReplay?await loadGitHubReplayRepairSource(filename):await loadGitHubRepairSource(filename);
      const policy=validateLocalRepairPolicy(raw.policy);
      const results=typeof resultFile==="string"?await loadGitHubRepairRecheckReader(resultFile,1):undefined;
      // 源文件固定 PR 修复对象。运行配置单独从同租户登录身份里指定真正有决定权的源码负责人。
      if(!identities.some(({actor})=>actor.id===policy.approver_actor_id&&actor.tenant_id===source.tenant_id&&actor.role==="SOURCE"))
        throw new Error("REPAIR_APPROVER_NOT_REGISTERED");
      const approvalId=await (githubReplay?store.installGitHubReplay(source,policy):store.installGitHub(source,policy));
      if(results&&resultReaders) {
        if(resultReaders.has(approvalId))throw new Error("REPAIR_RECHECK_INSTALLATION_CONFLICT");
        resultReaders.set(approvalId,results);
      }
      continue;
    }
    const followUp=Object.hasOwn(raw,"repair_recheck_worker_config");
    const continuation:unknown=raw.continuation_of;
    const hasContinuation=Object.hasOwn(raw,"continuation_of");
    const hasSaasProject=Object.hasOwn(raw,"saas_repair_project_file");
    const saasProjectFile:unknown=raw.saas_repair_project_file;
    const hasResult=Object.hasOwn(raw,"recheck_result_config_file"),resultFile:unknown=raw.recheck_result_config_file;
    if(Object.keys(raw).length!==2+Number(hasContinuation)+Number(hasSaasProject)+Number(hasResult)||
      hasContinuation&&typeof continuation!=="string"||
      hasSaasProject&&(followUp||typeof saasProjectFile!=="string"||saasProjectFile.length<1||saasProjectFile.length>1024)||
      hasResult&&(!resultReaders||typeof resultFile!=="string"||resultFile.length<1||resultFile.length>1024))
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const filename:unknown=followUp?raw.repair_recheck_worker_config:raw.phase_worker_config;
    if(typeof filename!=="string"||filename.length<1||filename.length>1024)
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const policy=validateLocalRepairPolicy(raw.policy);
    const input=followUp?undefined:await loadPhaseResultWorker(filename);
    // 安装、人员决定与派发都从真实来源重建同一对象，并核对同租户的源码负责人。
    const approvalId=await store.install(async()=>{
      const project=typeof saasProjectFile==="string"?await readLocalRepairProject(saasProjectFile):undefined;
      const brief=input?await exportPhaseRepairBrief(input,policy.provider?.adapter,project):
        (await runLocalRepairRecheckReview(filename,"load-follow-up",new AbortController().signal)).brief;
      if(!identities.some(identity=>identity.actor.id===policy.approver_actor_id&&
        identity.actor.tenant_id===brief.project.tenant_id&&identity.actor.role==="SOURCE"))
        throw new Error("REPAIR_APPROVER_NOT_REGISTERED");
      if(hasResult&&brief.recheck.source_result_protocol!=="saas-reevaluation-admission-v1")
        throw new Error("REPAIR_RECHECK_INSTALLATION_SCOPE_INVALID");
      return brief;
    },policy,undefined,typeof continuation==="string"?continuation:undefined);
    if(hasResult&&typeof resultFile==="string"&&resultReaders) {
      if(resultReaders.has(approvalId))throw new Error("REPAIR_RECHECK_INSTALLATION_CONFLICT");
      // 页面指定的只有批准 ID。由操作员配置限定只读审计入口，再由 Worker 完整核对派发与原 QA。
      resultReaders.set(approvalId,signal=>runLocalRepairRecheckReview(resultFile,"audit",signal));
    }
  }
}
