import { readFileSync } from "node:fs";
import { digest, sha, requireThat, type Json, type ReleaseBundle } from "./types.js";

/** 安装侧 QA 断言，与工具接口和候选分开版本化；模型不能创建或改写它。 */
function freezeTree<T>(value:T):T {
  if (value && typeof value === "object") {for(const child of Object.values(value))freezeTree(child);Object.freeze(value);}
  return value;
}
export const phaseAssertionPolicy = freezeTree(JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/assertions/phase-r6.v1.json",import.meta.url),"utf8")) as Json);
export const phaseAssertionPolicyDigest = digest(phaseAssertionPolicy);

/** Runtime 启动检查：规则原文、能力版本和断言必须一致，漂移则拒绝启动。 */
export function validatePhaseAssertionPolicy(contract: Json): void {
  const rows=phaseAssertionPolicy.assertions as Json[];
  requireThat(phaseAssertionPolicy.authority_scope === "LOCAL_CALIBRATION" &&
    phaseAssertionPolicy.capability_ref === contract.capability_ref &&
    phaseAssertionPolicy.capability_contract_digest === digest(contract) &&
    sha(String(phaseAssertionPolicy.source_fragment)) === phaseAssertionPolicy.source_fragment_sha256 &&
    Array.isArray(rows) && rows.length === 3 && new Set(rows.map(r=>r.id)).size === rows.length &&
    new Set(rows.map(r=>r.observation_field)).size === rows.length &&
    digest(phaseAssertionPolicy.applies_to_profiles) === digest((contract.inputs as Json[]).find(i=>i.name === "case")?.enum) &&
    rows.every(r=>r.operator === "EQUALS" && r.expected_value === "true" &&
      (contract.outputs as Json[]).some(o=>o.field === r.observation_field && o.type === "boolean" &&
        (o.requirement_refs as string[]).includes(String(phaseAssertionPolicy.requirement_ref)))),
    "PHASE_ASSERTION_AUTHORITY_DRIFT");
}

export type PhaseAssertionBinding = {status:"NOT_APPLICABLE"|"SOURCE_MISMATCH"} | {status:"BOUND"; assertion:Json};

/**
 * reviewModelSchema / compilePhasePlan → 规则断言绑定。
 * 只在准确能力、已登记规则原文和观察义务匹配时给出不变量；R3 等复合结果不猜答案。
 * 原文 hash 与声明 hash 都核对，避免同名 R6 或伪造 sha256 套用另一版本的断言。
 * 规则的确认、READ 与执行前提由外层门禁继续核验，本函数不增加任何授权。
 */
export function bindPhaseAssertion(bundle: ReleaseBundle, requirement: string|undefined, observation: string|undefined): PhaseAssertionBinding {
  if (requirement !== phaseAssertionPolicy.requirement_ref) return {status:"NOT_APPLICABLE"};
  const row=(phaseAssertionPolicy.assertions as Json[]).find(r=>r.observation_field === observation);
  if (!row) return {status:"NOT_APPLICABLE"};
  const materials=bundle.materials.filter(m=>m.material_ref === phaseAssertionPolicy.material_ref);
  const material=materials[0];
  if (materials.length !== 1 || !material || material.kind !== phaseAssertionPolicy.source_kind ||
      material.sha256 !== phaseAssertionPolicy.source_fragment_sha256 || sha(material.content) !== phaseAssertionPolicy.source_fragment_sha256 ||
      !bundle.planning_contracts?.some(c=>c.capability_ref === phaseAssertionPolicy.capability_ref && digest(c) === phaseAssertionPolicy.capability_contract_digest))
    return {status:"SOURCE_MISMATCH"};
  return {status:"BOUND",assertion:{...row,policy_ref:phaseAssertionPolicy.id,policy_digest:phaseAssertionPolicyDigest,
    source_material_ref:phaseAssertionPolicy.material_ref,source_fragment_sha256:phaseAssertionPolicy.source_fragment_sha256,
    authority_scope:phaseAssertionPolicy.authority_scope,applies_to_profiles:structuredClone(phaseAssertionPolicy.applies_to_profiles),
    coverage_claim:"SCOPED_OBSERVATION_ONLY"}};
}
