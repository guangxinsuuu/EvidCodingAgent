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
    typeof row.expression === "string" && row.expression.startsWith("link.get('native_invoice_kind') not in {"));
  if (scopes.length === 1 && guards.length === 1) return line;
}

/**
 * investigatedCapabilityImpacts → 本函数。仅在当前读过的语法坐标和冻结原件能证明
 * _assess 的唯一改动是发票类型集合时，给出可区分集合与稳定对照。原基线的 guard
 * 只追加 RENEWAL_INVOICE_MAPPING，登记的观察须能反映此结果。实际资格仍由测试验证。
 */
export function invoiceKindMembershipImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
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

  // 从实际 Python 行提取集合。任何额外改动、复杂表达式或改变短路前提均回交普通调查。
  const originalLines = baseline.content.split("\n"), changedLines = candidate.content.split("\n");
  const base = membershipLine.exec(originalLines[line - 1] ?? ""), head = membershipLine.exec(changedLines[line - 1] ?? "");
  if (!base || !head || base[1] !== head[1] || base[3] !== head[3] || originalLines.length !== changedLines.length ||
      !originalLines.every((text, index) => index === line - 1 || text === changedLines[index])) return;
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
