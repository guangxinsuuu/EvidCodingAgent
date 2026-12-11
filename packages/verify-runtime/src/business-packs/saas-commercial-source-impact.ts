import { matchingCheckBaselineReview } from "../check-binding.js";
import { comparedSource } from "../source-structure-sides.js";
import { sha, type Json, type Material, type ReleaseBundle } from "../types.js";
import { capabilityContract, commercialBaselineReview } from "./saas-support-contracts.js";

const invoiceTypeInput = "commercial_source.invoice_link.native_invoice_kind";
// 唯一允许变化的是常量集合。其余 guard 继续逐字核对，包括同一行的下一项条件。
const membershipLine = /^(\s+if link\.get\("native_invoice_kind"\) not in )\{("[A-Z][A-Z0-9_]*"(?:,\s*"[A-Z][A-Z0-9_]*")*)\}( or .+)$/;
const mappingObservations = ["decision.missing_evidence", "decision.reason_codes", "decision.contract_terms_match",
  "decision.eligibility", "decision.proposed_action"];

function changedGuardLine(rows: Json[], marker: Json): number | undefined {
  const lines = marker.changed_source_lines;
  if (marker.changes_truncated !== false || !Array.isArray(lines) || lines.length !== 1 ||
      !Number.isSafeInteger(lines[0])) return;
  const line = Number(lines[0]);
  const scopes = rows.filter(row => row.scope === "_assess" && Number(row.start_line) < line && line <= Number(row.end_line));
  const guards = rows.filter(row => row.line === line && row.kind === "IF" && row.expression_truncated === false &&
    Array.isArray(row.enclosing) && !row.enclosing.length &&
    typeof row.expression === "string");
  if (scopes.length === 1 && guards.length === 1) return line;
}

/** 只处理复核基线到候选的单行条件变化。更复杂的控制流交给普通源码调查。 */
function singleCommercialGuardChange(structure: Material, bundle: ReleaseBundle) {
  const entrypoint = capabilityContract.entrypoint as Json;
  const change = bundle.changes[0];
  if (bundle.changes.length !== 1 || change?.source_structure_material_ref !== structure.material_ref ||
      change.path !== entrypoint.path || structure.path !== entrypoint.path) return;
  const original = (side: "baseline" | "candidate") => bundle.materials.find(row =>
    row.material_ref === change[side + "_material_ref"] && row.path === entrypoint.path &&
    row.kind === side.toUpperCase() + "_SOURCE" &&
    row.git_commit === (side === "baseline" ? bundle.baseline_sha : bundle.candidate_sha));
  const baseline = original("baseline"), candidate = original("candidate");
  if (!baseline || !candidate) return;
  const reviewed = matchingCheckBaselineReview(bundle, baseline, capabilityContract, commercialBaselineReview);
  if (baseline.sha256 !== (reviewed?.source_sha256 ?? capabilityContract.source_sha256) ||
      sha(baseline.content) !== baseline.sha256 || sha(candidate.content) !== candidate.sha256) return;
  const structureSides = comparedSource(structure);
  if (!structureSides) return;
  const line = changedGuardLine(structureSides.base, structureSides.baseMarker);
  if (!line || changedGuardLine(structureSides.head, structureSides.headMarker) !== line) return;

  const originalLines = baseline.content.split("\n"), changedLines = candidate.content.split("\n");
  if (originalLines.length !== changedLines.length ||
      !originalLines.every((text, index) => index === line - 1 || text === changedLines[index])) return;
  return { line, originalLines, baselineGuard: originalLines[line - 1]!, candidateGuard: changedLines[line - 1]! };
}

/**
 * investigatedCapabilityImpacts → 原件对照 → 选择与 PLAN_DRAFT。发票类型集合改变时
 * 保留共享支持的主/对照输入，源分支仍是条件预测，实际资格由独立运行验证。
 */
export function invoiceKindMembershipImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const change = singleCommercialGuardChange(structure, bundle);
  if (!change) return;
  const { line, originalLines } = change;
  const base = membershipLine.exec(change.baselineGuard), head = membershipLine.exec(change.candidateGuard);
  if (!base || !head || base[1] !== head[1] || base[3] !== head[3]) return;
  const literals = (value: string) => [...value.matchAll(/"([A-Z][A-Z0-9_]*)"/g)].map(match => match[1]!);
  const before = new Set(literals(base[2]!)), after = new Set(literals(head[2]!));
  const domain = (capabilityContract.inputs as Json[]).find(row => row.name === invoiceTypeInput)?.enum as string[] | undefined;
  if (!domain) return;
  const affected = [...new Set([...before, ...after])].filter(value => before.has(value) !== after.has(value));
  if (!affected.length) return;
  const distinguishing = domain.filter(value => affected.includes(value));
  const stable = domain.filter(value => before.has(value) && after.has(value));
  const appendLine = originalLines.indexOf('        missing.append("RENEWAL_INVOICE_MAPPING")', line) + 1;
  if (appendLine <= line || appendLine > line + 7) return;
  // 只展开变化的集合项。其余短路条件仍来自原代码和具体工况；预测表不替代整个函数的实际值。
  const membership = (value: string) => ({ input_value: value,
    baseline_excluded_by_invoice_kind: !before.has(value), candidate_excluded_by_invoice_kind: !after.has(value) });
  return {
    kind: "INVOICE_KIND_MEMBERSHIP_CONTRAST", scope: "_assess", requirement_ref: "R4", line,
    baseline_allowed: [...before], candidate_allowed: [...after], authority: "READ_SOURCE_SYNTAX_ONLY",
    required_contrast: "INVOICE_KIND_WITH_CHANGED_MEMBERSHIP", source_body_recallable: true, business_outcome_observed: false,
    ...(!distinguishing.length ? { known_contrast_limit: {
      kind: "INPUT_VALUE_UNSUPPORTED", input_name: invoiceTypeInput, required_value: affected[0],
      proof: "The registered enum admits none of the changed membership literals: " + affected.join(", ") + ".",
    } } : {}),
    ...(distinguishing.length && stable.length ? { plan_input_contrast: {
      input_name: invoiceTypeInput, distinguishing_values: distinguishing, stable_control_values: stable,
      observation_fields: mappingObservations,
      prerequisite: "Hold other inputs fixed. Invoice period, mapping, and other guards must independently allow the changed term to affect the result.",
      source_branch: {
        changed_guard_line: line, effect_line: appendLine,
        changed_term_by_input: [...distinguishing, ...stable].map(membership),
        when_term_is_true: "If the function reaches this guard, the invoice-kind term alone makes the OR guard true.",
        when_term_is_false: "The remaining mapping and period terms determine whether the guard is true.",
        recorded_branch_body: originalLines[appendLine - 1]!.trim(),
        direct_observation: "decision.missing_evidence contains source-gap codes. decision.eligibility is a separate scalar.",
      },
    } } : {}),
  };
}

const contractTermsGuard = {
  operand: 'contract["terms"].get("special_terms")',
  input: "commercial_source.contracts.0.terms.special_terms",
  requirement: "R1",
  branch: 'missing.append("SPECIAL_CONTRACT_TERMS")',
  observations: ["decision.missing_evidence", "decision.reason_codes", "decision.contract_terms_match", "decision.eligibility"],
};
const identityGuard = /^\s+if (.+) is (not )?(False|True|None):$/;

/**
 * 布尔输入与 Python 的 None／True／False 身份比较属于有限域。先证明两版是同一
 * 原操作数和分支，再遍历已注册布尔值找区别与对照；不会把工具的最终资格当静态结果。
 */
export function contractBooleanGuardImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const change = singleCommercialGuardChange(structure, bundle);
  if (!change) return;
  const { line, originalLines, baselineGuard, candidateGuard } = change;
  const base = identityGuard.exec(baselineGuard), head = identityGuard.exec(candidateGuard);
  const mapping = contractTermsGuard;
  if (base?.[1] !== mapping.operand || head?.[1] !== mapping.operand ||
      originalLines[line]?.trim() !== mapping.branch ||
      !(capabilityContract.inputs as Json[]).some(input => input.name === mapping.input && input.type === "boolean")) return;
  const evaluates = (predicate: RegExpExecArray, value: boolean) =>
    (value === (predicate[3] === "None" ? null : predicate[3] === "True")) !== Boolean(predicate[2]);
  const rows = [true, false].map(value => ({ input_value: String(value),
    baseline_guard_taken: evaluates(base, value), candidate_guard_taken: evaluates(head, value) }));
  const affected = rows.filter(row => row.baseline_guard_taken !== row.candidate_guard_taken);
  const controls = rows.filter(row => row.baseline_guard_taken === row.candidate_guard_taken);
  if (!affected.length || !controls.length) return;
  return {
    kind: "CONTRACT_BOOLEAN_GUARD_CONTRAST", scope: "_assess", requirement_ref: mapping.requirement, line,
    authority: "READ_SOURCE_SYNTAX_ONLY", business_outcome_observed: false, source_body_recallable: true,
    plan_input_contrast: {
      input_name: mapping.input, distinguishing_values: affected.map(row => row.input_value),
      stable_control_values: controls.map(row => row.input_value), observation_fields: mapping.observations,
      prerequisite: "Keep the linked contract, renewal, payment and other fixture facts fixed so both versions reach this guard.",
      source_branch: { changed_guard_line: line, effect_line: line + 1, changed_term_by_input: rows,
        recorded_branch_body: mapping.branch,
        direct_observation: "The guard appends a missing-evidence code. HUMAN_REVIEW can also be the action for an eligible standard contract." },
    },
  };
}
