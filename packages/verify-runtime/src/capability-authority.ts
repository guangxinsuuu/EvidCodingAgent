import { saasSupportPlanning } from "./business-packs/saas-support-planning.js";
import { requireThat, type Json } from "./types.js";

/** 旧规划任务默认使用已安装的本地客服包。安装侧选择与任务声明分离。 */
export const installedPlanning = saasSupportPlanning;

// 保持现有本地工具和历史验收脚本的身份查询接口。
export { capabilityContract, capabilityContractDigest, phaseContract } from "./business-packs/saas-support-contracts.js";

export function validatePlanningAuthority(contracts: Json[] | undefined): void {
  installedPlanning.validateTaskContracts(contracts);
}

export function verifyCapabilitySource(): void {
  installedPlanning.verifyInstalledSources();
}

/** 只发布已安装合同自己的安全导航。任务正文不能通过伪造合同进入模型可用工具列表。 */
export function planningContractView(contract: Json): Json {
  const entry = installedPlanning.match(contract);
  requireThat(entry, "PLANNING_CONTRACT_AUTHORITY_MISMATCH", 400);
  return entry.planningView();
}
