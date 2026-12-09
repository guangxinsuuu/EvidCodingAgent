import type {LocalIdentity} from "./auth.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {exportPhaseRepairBrief} from "./repair-brief.js";
import {runLocalRepairRecheckReview} from "./repair-recheck-worker.js";
import {validateLocalRepairPolicy,type RepairApprovalStore} from "./repair-approvals.js";

/**
 * 私有 Workbench 配置 → 当前登记项目/原 QA → 待审对象。配置只指定已受信的
 * Phase Worker 文件、已完成的真实复验与既有会话身份。源和审批身份必须同租户。
 */
export async function installLocalRepairReviews(store:RepairApprovalStore,entries:unknown,identities:LocalIdentity[]) {
  if(!Array.isArray(entries)||entries.length>16)throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
  for(const raw of entries) {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||!Object.hasOwn(raw,"policy"))
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const followUp=Object.hasOwn(raw,"repair_recheck_worker_config");
    const continuation:unknown=raw.continuation_of;
    const hasContinuation=Object.hasOwn(raw,"continuation_of");
    if(Object.keys(raw).length!==(hasContinuation?3:2)||hasContinuation&&(followUp||typeof continuation!=="string"))
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const filename:unknown=followUp?raw.repair_recheck_worker_config:raw.phase_worker_config;
    if(typeof filename!=="string"||filename.length<1||filename.length>1024)
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const policy=validateLocalRepairPolicy(raw.policy);
    const input=followUp?undefined:await loadPhaseResultWorker(filename);
    // 安装、人员决定与派发都从真实来源重建同一对象，并核对同租户 QA 身份。
    await store.install(async()=>{
      const brief=input?await exportPhaseRepairBrief(input,policy.provider?.adapter):
        (await runLocalRepairRecheckReview(filename,"load-follow-up",new AbortController().signal)).brief;
      if(!identities.some(identity=>identity.actor.id===policy.approver_actor_id&&
        identity.actor.tenant_id===brief.project.tenant_id&&identity.actor.role==="SOURCE"))
        throw new Error("REPAIR_APPROVER_NOT_REGISTERED");
      return brief;
    },policy,undefined,typeof continuation==="string"?continuation:undefined);
  }
}
