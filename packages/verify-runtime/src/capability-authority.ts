import { readFileSync } from "node:fs";
import { digest, sha, requireThat, type Json } from "./types.js";
import {observationDefinitionView} from "./observation-definitions.js";

/** 受保护 Runtime 自己加载接口；模型/bundle 不能登记新的可执行工具。 */
const contractFile = new URL("../../../protocols/verify-agent/capabilities/commercial-decision.v1.json", import.meta.url);
export const capabilityContract = JSON.parse(readFileSync(contractFile, "utf8")) as Json;
export const capabilityContractDigest = digest(capabilityContract);
export const phaseContract = JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/capabilities/phase-review-plan.v2.json", import.meta.url), "utf8")) as Json;

/** 装配投影必须与本构建的真实契约逐字义相等；缺失仍可读材料，但 CHECK 会拒绝。 */
export function validatePlanningAuthority(contracts: Json[] | undefined): void {
  if (contracts === undefined) return;
  requireThat(Array.isArray(contracts) && contracts.length >= 1 && contracts.length <= 2 &&
    new Set(contracts.map(c => c.id)).size === contracts.length && contracts.every(c => [capabilityContractDigest, digest(phaseContract)].includes(digest(c))),
    "PLANNING_CONTRACT_AUTHORITY_MISMATCH", 400);
}

export function verifyCapabilitySource(): void {
  const entrypoint = capabilityContract.entrypoint as { path: string };
  // 路径来自本机受保护常量文件，而不是候选或模型；候选代码只在隔离材料包中。
  const source = readFileSync(new URL("../../../" + entrypoint.path, import.meta.url), "utf8");
  requireThat(sha(source) === capabilityContract.source_sha256, "CAPABILITY_SOURCE_DRIFT");
  for (const [path, expected] of Object.entries(phaseContract.source_files as Json))
    requireThat(sha(readFileSync(new URL("../../../" + path, import.meta.url), "utf8")) === expected, "PHASE_CAPABILITY_SOURCE_DRIFT");
  observationDefinitionView(phaseContract);
}

/** 模型获得真实接口和默认输入，不获得fixture运行结果或独立评估答案。 */
export function planningContractView(contract: Json): Json {
  if (contract.id === phaseContract.id) return {...structuredClone(contract),observation_definition:observationDefinitionView(contract)};
  const fixture = contract.fixture as Json;
  const inputs = contract.inputs as Json[];
  const defaults = Object.fromEntries(inputs.map(input => {
    let value: unknown = fixture.context;
    for (const key of String(input.name).split(".")) value = (value as Json)[key];
    return [String(input.name), value];
  }));
  return { ...contract,
    observation_scope: "Calls commercial_decision on one frozen context. Observes eligibility and reasons within that pure evaluator.",
    does_not_observe: ["IntegrationStore.admit or Job identity", "retry, reevaluation, queue or delivery transitions", "how a changed upstream caller constructs or refreshes the context"],
    input_semantics:{mode:"OVERRIDES_ON_TWO_INDEPENDENT_FROZEN_FIXTURE_COPIES",
      omitted_fields:"Retain fixture defaults; do not resubmit all defaults as if they were required inputs.",
      experimental_control:"Provide at least one same input field in both groups with different values to test a concrete business relation. A baseline/candidate forecast is not the main/control input distinction.",
      default_values_are:"Inputs only, never observed results or a suggested passing test."},
    fixture: { id: fixture.id, sha256: fixture.sha256,
    defaults, meaning: "SYNTHETIC_INPUT_ONLY_NOT_AN_EXPECTED_RESULT" } };
}
