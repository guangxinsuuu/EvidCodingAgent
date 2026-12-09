import { saasSupportPlanning } from "./business-packs/saas-support-planning.js";
import { mlInferencePlanning } from "./business-packs/ml-inference-planning.js";
import type { ProfileAssertionBinding } from "./profiled-phase-planning.js";
import { requireThat, type Json, type ReleaseBundle } from "./types.js";

/** 旧规划任务默认使用已安装的本地客服包。安装侧选择与任务声明分离。 */
export const installedPlanning = saasSupportPlanning;
const registeredPlanning = new Map([
  ["evid-support", saasSupportPlanning],
  ["ml-inference", mlInferencePlanning],
]);

// 保持现有本地工具和历史验收脚本的身份查询接口。
export { capabilityContract, capabilityContractDigest, phaseContract } from "./business-packs/saas-support-contracts.js";

/** 只按 Runtime 或已经过产品核验的 Bundle 选择部署认识的业务包。 */
export function planningForProduct(productId?: string) {
  if (productId === undefined) return installedPlanning;
  const registry = registeredPlanning.get(productId);
  requireThat(registry, "PRODUCT_PLANNING_REGISTRY_NOT_INSTALLED", 400);
  return registry;
}

export function planningForBundle(bundle: ReleaseBundle) {
  return planningForProduct(bundle.product_binding?.product_id);
}

export function validatePlanningAuthority(contracts:Json[]|undefined,productId?:string,catalogRevision?:string):void {
  planningForProduct(productId).validateTaskContracts(contracts,catalogRevision);
}

export function verifyCapabilitySource(productId?: string): void {
  planningForProduct(productId).verifyInstalledSources();
}

/** 只发布已安装合同自己的安全导航。任务正文不能通过伪造合同进入模型可用工具列表。 */
export function planningContractView(contract: Json, bundle?: ReleaseBundle): Json {
  const entry = (bundle ? planningForBundle(bundle) : installedPlanning).match(contract,bundle?.catalog_commit);
  requireThat(entry, "PLANNING_CONTRACT_AUTHORITY_MISMATCH", 400);
  return entry.planningView();
}

/** 已登记的能力负责规则与观测绑定，主图和生成 Schema 共用同一个判断。 */
export function bindInstalledAssertion(bundle: ReleaseBundle, capabilityRef: string,
  requirement: string | undefined, observation: string | undefined): ProfileAssertionBinding {
  const entry = planningForBundle(bundle).forTask(bundle).find(item => item.contract.capability_ref === capabilityRef);
  return entry?.bindAssertion?.(bundle, requirement, observation) ?? { status: "NOT_APPLICABLE" };
}

/** 安装范围可声明主组和对照的角色。缺少有效业务绑定时保留模型的参数选择。 */
export function bindInstalledExperimentContrast(bundle:ReleaseBundle,capabilityRef:string,requirement:string,observation:string) {
  const entry=planningForBundle(bundle).forTask(bundle).find(item=>item.contract.capability_ref===capabilityRef);
  return entry?.bindExperimentContrast?.(bundle,requirement,observation);
}
