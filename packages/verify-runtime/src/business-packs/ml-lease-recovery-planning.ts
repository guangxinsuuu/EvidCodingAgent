import { readFileSync } from "node:fs";
import { readBusinessPackInstallation } from "../business-pack-installation.js";
import { freezeInstalledContract, PlanningCapabilityRegistry } from "../planning-capability-registry.js";
import { compileProfiledPhasePlan, type ProfileAssertionBinding } from "../profiled-phase-planning.js";
import { digest, requireThat, sha, type Json, type ReleaseBundle } from "../types.js";

const root = new URL("../../../../", import.meta.url);
const installPath = "config/ml-inference-business-pack.v1.json";
const rulePath = "registry/packs/ml-inference/lease-recovery.txt";
const contract = freezeInstalledContract(JSON.parse(readFileSync(new URL(
  "protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json", root), "utf8")) as Json);
const policy = freezeInstalledContract(JSON.parse(readFileSync(new URL(
  "protocols/verify-agent/assertions/ml-lease-recovery.v1.json", root), "utf8")) as Json);
const ruleDigest = sha(readFileSync(new URL(rulePath, root), "utf8"));

/** Agent 选观察 → 独立验收资产绑定规则原文。预计 C 回归仍应保留规则要求的 true。 */
function bindAssertion(bundle: ReleaseBundle, requirement: string | undefined,
  observation: string | undefined): ProfileAssertionBinding {
  if (requirement !== policy.requirement_ref || observation !== policy.observation_field)
    return { status: "NOT_APPLICABLE" };
  const rule = bundle.materials.find(row => row.material_ref === policy.material_ref);
  if (rule?.kind !== "REGISTERED_RULE_EXCERPT" || rule.path !== rulePath ||
      rule.git_commit !== bundle.catalog_commit || rule.sha256 !== ruleDigest || sha(rule.content) !== ruleDigest)
    return { status: "SOURCE_MISMATCH" };
  return { status: "BOUND", assertion: {
    policy_ref: policy.id, policy_digest: digest(policy), authority_scope: policy.authority_scope,
    obligation_ref: policy.obligation_ref, observation_field: policy.observation_field,
    operator: policy.operator, expected_value: policy.expected_value, source_material_ref: rule.material_ref,
    source_fragment_sha256: ruleDigest, coverage_claim: "SCOPED_OBSERVATION_ONLY",
  } };
}

/** 已登记项目加载此规划包。B/C 部署、Worker 操作和 QA 仍须消费另行授予的实验许可。 */
export const mlLeaseRecoveryPlanning = new PlanningCapabilityRegistry([{
  contract,
  sourceScope: "DECLARED_PHASE_RELATION",
  verifyInstalledSource() {
    const binding = readBusinessPackInstallation(new URL(installPath, root), root);
    const cases = (contract.inputs as Json[])[0]?.enum as string[];
    const output = (contract.outputs as Json[]).find(item => item.field === policy.observation_field);
    requireThat(binding.pack_id === "ml-inference" && policy.authority_scope === "LOCAL_CALIBRATION" &&
      policy.contract_ref === contract.id && policy.operator === "EQUALS" && policy.expected_value === "true" &&
      output?.obligation_ref === policy.obligation_ref && (output?.requirement_refs as string[])?.includes(String(policy.requirement_ref)) &&
      cases?.length === 2 && cases[0] === policy.main_case && cases[1] === policy.control_case,
    "ML_RECOVERY_ACCEPTANCE_INSTALLATION_INVALID");
  },
  bindAssertion,
  bindExperimentContrast(bundle,requirement,observation) {
    // 仅当前能力、独立规则和观察已绑定时公开固定对照的角色。结果和风险
    // 解释继续来自 Agent 与隔离实验，受保护测试并未预填任何版本结论。
    if(bindAssertion(bundle,requirement,observation).status!=="BOUND")return;
    return {factor_name:"case",main_case:String(policy.main_case),control_case:String(policy.control_case),policy_ref:String(policy.id)};
  },
  describeObservation() {
    return {
      observation_scope: "A fixed image is accepted by the Gateway. With an abandoned lease, a replacement worker must complete the original Job and settle that stream entry. The healthy profile checks a new request through the same service.",
      fixture_inputs: contract.fixture,
    };
  },
  planningView() {
    return { ...structuredClone(contract), fixture_inputs: structuredClone(contract.fixture) };
  },
  compileDraft(bundle, proposal, confirmation) {
    const result = compileProfiledPhasePlan(bundle, proposal, contract, bindAssertion, confirmation);
    const plan = result.phase_plan;
    if (plan && (plan.main_case !== policy.main_case || plan.control_case !== policy.control_case)) {
      const { phase_plan: _unbound, ...rest } = result;
      return { ...rest, status: "NEEDS_REVISION", issues: [{
        code: "ML_RECOVERY_REQUIRES_ABANDONED_LEASE", path: "/payload/draft/inputs",
        message: "将原租约被遗弃的 Job 作为主实验，保留新请求在健康 Worker 的运行作为对照。",
      }] };
    }
    if (plan) plan.fixture_digest = digest(contract.fixture);
    return result;
  },
}]);
