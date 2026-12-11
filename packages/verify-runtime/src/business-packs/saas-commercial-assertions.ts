import { readFileSync } from "node:fs";
import { digest, requireThat, sha, type Json, type ReleaseBundle } from "../types.js";
import { freezeInstalledContract } from "../planning-capability-registry.js";
import { capabilityContract, capabilityContractDigest } from "./saas-support-contracts.js";

const policies = ["commercial-special-contract.v1.json", "commercial-usage-reconciliation.v1.json",
  "commercial-payment-status.v1.json"].map(filename => {
  const policy = freezeInstalledContract(JSON.parse(readFileSync(new URL(
    "../../../../protocols/verify-agent/assertions/" + filename, import.meta.url), "utf8")) as Json);
  const assertions = policy.assertions as Json[], primary = policy.primary_input as Json;
  const input = (capabilityContract.inputs as Json[]).find(row => row.name===primary.name);
  const primaryValueSupported = input?.type==="boolean" && ["true","false"].includes(String(primary.value)) ||
    input?.type==="string" && Array.isArray(input.enum) && input.enum.includes(primary.value);
  requireThat(policy.schema_version === 1 && policy.authority_scope === "LOCAL_CALIBRATION" &&
    policy.capability_ref === capabilityContract.capability_ref && policy.capability_contract_digest === capabilityContractDigest &&
    typeof policy.rule_clause === "string" && policy.rule_clause.length > 0 &&
    primaryValueSupported && Array.isArray(assertions) && assertions.length > 0 &&
    new Set(assertions.map(row => row.observation_field)).size === assertions.length &&
    assertions.every(row => {
      const { expected_value: expected, operator } = row;
      return typeof expected === "string" && (capabilityContract.outputs as Json[]).some(output =>
        output.field === row.observation_field && (output.operators as string[]).includes(String(operator)) &&
        (expected === "null" && operator === "EQUALS" ? output.nullable === true :
          output.type === "boolean" ? operator === "EQUALS" && ["true", "false"].includes(expected) :
            output.type === "string[]" && operator === "CONTAINS" && expected.length > 0));
    }),
    "COMMERCIAL_CONTRAST_ASSERTION_POLICY_DRIFT");
  return { policy, primary, assertions, identity: digest(policy) };
});
export const commercialContrastPolicyDigest = digest(policies.map(entry => entry.identity));

/**
 * 转译已复核规则到纯函数检查。仅当前对照的主组输入、规则原件与已安装能力一致时绑定断言。
 * 断言描述期望的合法行为，B/C 实际行为来自独立执行证据。
 */
export function bindCommercialContrastAssertion(bundle: ReleaseBundle, contrast: {
  capability_ref: string; requirement_ref: unknown; input_name: string; distinguishing_values: readonly string[];
}, observation: string): Json | undefined {
  const match = policies.find(({ policy, primary }) => contrast.capability_ref === policy.capability_ref &&
    contrast.requirement_ref === policy.requirement_ref && contrast.input_name === primary.name &&
    contrast.distinguishing_values.length === 1 && contrast.distinguishing_values[0] === primary.value);
  if (!match || !bundle.planning_contracts?.some(contract => digest(contract) === capabilityContractDigest)) return;
  const { policy, primary, assertions, identity } = match;
  const assertion = assertions.find(row => row.observation_field === observation);
  const rules = bundle.materials.filter(material => material.material_ref === policy.material_ref &&
    material.kind === "REGISTERED_RULE_EXCERPT");
  const rule = rules[0];
  if (!assertion || rules.length !== 1 || !rule || rule.sha256 !== policy.source_fragment_sha256 ||
      sha(rule.content) !== policy.source_fragment_sha256 || !rule.content.includes(String(policy.rule_clause))) return;
  return { ...assertion, policy_ref: policy.id, policy_digest: identity,
    source_material_ref: rule.material_ref, source_fragment_sha256: rule.sha256,
    applies_when: { ...primary }, authority_scope: policy.authority_scope, coverage_claim: "SCOPED_OBSERVATION_ONLY" };
}
