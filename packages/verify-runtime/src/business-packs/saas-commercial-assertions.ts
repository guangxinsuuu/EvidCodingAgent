import { readFileSync } from "node:fs";
import { digest, requireThat, sha, type Json, type ReleaseBundle } from "../types.js";
import { freezeInstalledContract } from "../planning-capability-registry.js";
import { capabilityContract, capabilityContractDigest } from "./saas-support-contracts.js";

const policy = freezeInstalledContract(JSON.parse(readFileSync(new URL(
  "../../../../protocols/verify-agent/assertions/commercial-special-contract.v1.json", import.meta.url), "utf8")) as Json);
export const commercialContrastPolicyDigest = digest(policy);
const assertions = policy.assertions as Json[], primary = policy.primary_input as Json;
requireThat(policy.schema_version === 1 && policy.authority_scope === "LOCAL_CALIBRATION" &&
  policy.capability_ref === capabilityContract.capability_ref && policy.capability_contract_digest === capabilityContractDigest &&
  typeof policy.rule_clause === "string" && policy.rule_clause.length > 0 &&
  (capabilityContract.inputs as Json[]).some(input => input.name === primary.name && input.type === "boolean") &&
  ["true", "false"].includes(String(primary.value)) && Array.isArray(assertions) && assertions.length > 0 &&
  new Set(assertions.map(row => row.observation_field)).size === assertions.length &&
  assertions.every(row => typeof row.expected_value === "string" && (capabilityContract.outputs as Json[]).some(output =>
    output.field === row.observation_field && (output.operators as string[]).includes(String(row.operator)) &&
    (output.type === "boolean" ? row.operator === "EQUALS" && ["true", "false"].includes(String(row.expected_value)) :
      output.type === "string[]" && row.operator === "CONTAINS"))), "COMMERCIAL_CONTRAST_ASSERTION_POLICY_DRIFT");

/**
 * 转译规则原文到首期纯函数检查。只对选中且必须走特殊条款主组的计划约束断言。
 * 常规合同、其他规则版本和未经验证的对照仍由原流程审查。B/C 实际行为来自执行证据。
 */
export function bindCommercialContrastAssertion(bundle: ReleaseBundle, contrast: {
  capability_ref: string; requirement_ref: unknown; input_name: string; distinguishing_values: readonly string[];
}, observation: string): Json | undefined {
  if (contrast.capability_ref !== policy.capability_ref || contrast.requirement_ref !== policy.requirement_ref ||
      contrast.input_name !== primary.name || contrast.distinguishing_values.length !== 1 ||
      contrast.distinguishing_values[0] !== primary.value ||
      !bundle.planning_contracts?.some(contract => digest(contract) === capabilityContractDigest)) return;
  const assertion = assertions.find(row => row.observation_field === observation);
  const rules = bundle.materials.filter(material => material.material_ref === policy.material_ref &&
    material.kind === "REGISTERED_RULE_EXCERPT");
  const rule = rules[0];
  if (!assertion || rules.length !== 1 || !rule || rule.sha256 !== policy.source_fragment_sha256 ||
      sha(rule.content) !== policy.source_fragment_sha256 || !rule.content.includes(String(policy.rule_clause))) return;
  return { ...assertion, policy_ref: policy.id, policy_digest: commercialContrastPolicyDigest,
    source_material_ref: rule.material_ref, source_fragment_sha256: rule.sha256,
    applies_when: { ...primary }, authority_scope: policy.authority_scope, coverage_claim: "SCOPED_OBSERVATION_ONLY" };
}
