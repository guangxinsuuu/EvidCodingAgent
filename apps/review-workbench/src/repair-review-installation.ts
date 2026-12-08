import type {LocalIdentity} from "./auth.js";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {exportPhaseRepairBrief} from "./repair-brief.js";
import {validateLocalRepairPolicy,type RepairApprovalStore} from "./repair-approvals.js";

/**
 * 私有 Workbench 配置 → 当前登记项目/原 QA → 待审对象。配置只指定已受信的
 * Phase Worker 文件与既有会话身份，浏览器没有登记入口。源和审批身份必须同租户。
 */
export async function installLocalRepairReviews(store:RepairApprovalStore,entries:unknown,identities:LocalIdentity[]) {
  if(!Array.isArray(entries)||entries.length>16)throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
  for(const raw of entries) {
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).length!==2||
      typeof raw.phase_worker_config!=="string"||raw.phase_worker_config.length<1||raw.phase_worker_config.length>1024||!raw.policy)
      throw new Error("REPAIR_REVIEW_INSTALLATION_INVALID");
    const policy=validateLocalRepairPolicy(raw.policy),input=await loadPhaseResultWorker(raw.phase_worker_config);
    const project=input.registeredProject;
    if(!project||!identities.some(identity=>identity.actor.id===policy.approver_actor_id&&
      identity.actor.tenant_id===project.tenant_id&&identity.actor.role==="SOURCE"))
      throw new Error("REPAIR_APPROVER_NOT_REGISTERED");
    await store.install(()=>exportPhaseRepairBrief(input),policy);
  }
}
