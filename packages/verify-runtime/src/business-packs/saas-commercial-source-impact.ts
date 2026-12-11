import { matchingCheckBaselineReview } from "../check-binding.js";
import { comparedSource } from "../source-structure-sides.js";
import { sha, type Json, type Material, type ReleaseBundle } from "../types.js";
import { capabilityContract, commercialBaselineReview } from "./saas-support-contracts.js";

const invoiceTypeInput = "commercial_source.invoice_link.native_invoice_kind";
// 仅识别排除式的枚举条件。同一操作数和其余 OR 条件必须逐字保持。
const enumRejectionTerm = /^(\s+if [^\r\n]+?) (not in|!=) (\{"[A-Z][A-Z0-9_]*"(?:,\s*"[A-Z][A-Z0-9_]*")*\}|"[A-Z][A-Z0-9_]*")( or .+)$/;
const mappingObservations = ["decision.missing_evidence", "decision.reason_codes", "decision.contract_terms_match",
  "decision.eligibility", "decision.proposed_action"];

/**
 * 已复核模块在两版间只改 guard 时，缺项代码的定义保持稳定。枚举来自原代码，
 * 可防止把 diff/规则引用或资格状态当作缺项预测。这里只约束取值类型，不提供哪版会返回什么。
 */
function missingEvidenceVocabulary(originalLines: readonly string[]) {
  const codes = originalLines.flatMap(line => {
    const entry = /^\s+missing\.append\("([A-Z][A-Z0-9_]*)"\)$/.exec(line);
    return entry ? [entry[1]!] : [];
  });
  return { "decision.missing_evidence": [...new Set(["COMMERCIAL_SOURCE", ...codes])].sort() };
}

function changedGuardLine(rows: Json[], marker: Json, scope: string): number | undefined {
  const lines = marker.changed_source_lines;
  if (marker.changes_truncated !== false || !Array.isArray(lines) || lines.length !== 1 ||
      !Number.isSafeInteger(lines[0])) return;
  const line = Number(lines[0]);
  const scopes = rows.filter(row => row.scope === scope && Number(row.start_line) < line && line <= Number(row.end_line));
  const guards = rows.filter(row => row.line === line && row.kind === "IF" && row.expression_truncated === false &&
    Array.isArray(row.enclosing) && !row.enclosing.length &&
    typeof row.expression === "string");
  if (scopes.length === 1 && guards.length === 1) return line;
}

/** 只处理复核基线到候选的单行条件变化。更复杂的控制流交给普通源码调查。 */
function singleCommercialGuardChange(structure: Material, bundle: ReleaseBundle, scope = "_assess") {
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
  const line = changedGuardLine(structureSides.base, structureSides.baseMarker, scope);
  if (!line || changedGuardLine(structureSides.head, structureSides.headMarker, scope) !== line) return;

  const originalLines = baseline.content.split("\n"), changedLines = candidate.content.split("\n");
  if (originalLines.length !== changedLines.length ||
      !originalLines.every((text, index) => index === line - 1 || text === changedLines[index])) return;
  return { line, originalLines, baselineGuard: originalLines[line - 1]!, candidateGuard: changedLines[line - 1]!,
    baselineStructure: structureSides.base };
}

/** `!= "X"` 和 `not in {"X"}` 具有相同的枚举拒绝语义。只找发生变化的取值和两版都允许的对照。 */
function enumGuardContrast(change: NonNullable<ReturnType<typeof singleCommercialGuardChange>>, operand: string, input: string) {
  const base = enumRejectionTerm.exec(change.baselineGuard), head = enumRejectionTerm.exec(change.candidateGuard);
  if (!base || !head || base[1] !== head[1] || base[1]!.trim() !== "if " + operand || base[4] !== head[4] ||
      [base, head].some(parts => (parts[2] === "not in") !== parts[3]!.startsWith("{"))) return;
  const literals = (part: string) => [...part.matchAll(/"([A-Z][A-Z0-9_]*)"/g)].map(match => match[1]!);
  const before = new Set(literals(base[3]!)), after = new Set(literals(head[3]!));
  const domain = (capabilityContract.inputs as Json[]).find(row => row.name === input)?.enum as string[] | undefined;
  const affected = [...new Set([...before, ...after])].filter(value => before.has(value) !== after.has(value));
  if (domain && affected.length) return { before, after, affected, distinguishing: domain.filter(value => affected.includes(value)),
    stable: domain.filter(value => before.has(value) && after.has(value)) };
}

/**
 * investigatedCapabilityImpacts → 原件对照 → 选择与 PLAN_DRAFT。发票类型集合改变时
 * 保留共享支持的主/对照输入，源分支仍是条件预测，实际资格由独立运行验证。
 */
export function invoiceKindMembershipImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const change = singleCommercialGuardChange(structure, bundle);
  if (!change) return;
  const { line, originalLines } = change;
  const contrast = enumGuardContrast(change, 'link.get("native_invoice_kind")', invoiceTypeInput);
  if (!contrast) return;
  const { before, after, affected, distinguishing, stable } = contrast;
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
      observation_member_enums: missingEvidenceVocabulary(originalLines),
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
      observation_member_enums: missingEvidenceVocabulary(originalLines),
      prerequisite: "Keep the linked contract, renewal, payment and other fixture facts fixed so both versions reach this guard.",
      source_branch: { changed_guard_line: line, effect_line: line + 1, changed_term_by_input: rows,
        recorded_branch_body: mapping.branch,
        direct_observation: "The guard appends a missing-evidence code. HUMAN_REVIEW can also be the action for an eligible standard contract." },
    },
  };
}

const reconciliationInput = "commercial_source.coverage.reconciliation.matched";
const reconciliationGuard = /^(\s+if )(reconciliation\.get\("matched"\) is not True or )?(receipt\.get\("service"\) != "lago" or .+)$/;
const usageObservations = ["decision.missing_evidence", "decision.usage_units", "decision.usage_within_limit"];
const observedCoverage = "When _coverage_units returns None, _assess records USAGE_COMPLETENESS and leaves usage_units and usage_within_limit unset.";

/** 给用量选测复用 _coverage_units 返回 None 到 _assess 输出的固定消费关系。 */
function coverageRejection(change: NonNullable<ReturnType<typeof singleCommercialGuardChange>>) {
  const rejection = change.baselineStructure.find(row => row.kind === "RETURN" && row.expression === "None" &&
    row.expression_truncated === false && Array.isArray(row.enclosing) && row.enclosing.length === 1 &&
    (row.enclosing[0] as Json)?.line === change.line && (row.enclosing[0] as Json)?.branch === "IF_TRUE");
  const consumer = change.originalLines.indexOf("    units = _coverage_units(context, source, event, claim, terms)");
  if (rejection && consumer >= Number(rejection.line) && change.originalLines[consumer + 3] === "    if units is None:" &&
      change.originalLines[consumer + 4] === '        missing.append("USAGE_COMPLETENESS")' &&
      change.originalLines[consumer + 6] === '        result.update(usage_units=str(units), usage_within_limit=units <= maximum)') return rejection;
}

/**
 * 对账标志的 OR 子句增加或删除时，原函数的 return None 会影响用量缺项和用量值。
 * 只有完整已读的单行变更与保留的调用关系同时吻合，才在可选观察中剔除版本等无关字段。
 * 源码给出可能的因果路径；同一固定夹具的实际资格和用量仍由运行后的独立观察判定。
 */
export function reconciliationGuardImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const change = singleCommercialGuardChange(structure, bundle, "_coverage_units");
  if (!change) return;
  const base = reconciliationGuard.exec(change.baselineGuard), head = reconciliationGuard.exec(change.candidateGuard);
  if (!base || !head || base[1] !== head[1] || base[3] !== head[3] || Boolean(base[2]) === Boolean(head[2]) ||
      !(capabilityContract.inputs as Json[]).some(input => input.name === reconciliationInput && input.type === "boolean")) return;
  const rejection = coverageRejection(change);
  if (!rejection) return;
  return { kind: "USAGE_RECONCILIATION_GUARD_CONTRAST", scope: "_coverage_units", requirement_ref: "R3", line: change.line,
    authority: "READ_SOURCE_SYNTAX_ONLY", business_outcome_observed: false, source_body_recallable: true,
    plan_input_contrast: {
      input_name: reconciliationInput, distinguishing_values: ["false"], stable_control_values: ["true"],
      observation_fields: usageObservations,
      observation_member_enums: missingEvidenceVocabulary(change.originalLines),
      preserve_fixture_defaults: true,
      prerequisite: "Use the registered fixture unchanged except for matched. Keep SEALED coverage, event delivery, scope, period, native aggregate and receipt fixed.",
      source_branch: { changed_guard_line: change.line, effect_line: rejection.line, guard_return: "None",
        changed_term_by_input: [
          { input_value: "false", baseline_term_rejects: Boolean(base[2]), candidate_term_rejects: Boolean(head[2]) },
          { input_value: "true", baseline_term_rejects: false, candidate_term_rejects: false },
        ],
        when_term_rejects: "If this guard is reached, the term alone makes it return None.",
        otherwise: "The remaining receipt and aggregate checks still apply in both revisions.",
        direct_observation: observedCoverage,
      },
    } };
}

/** 将有限枚举比较复用于用量收集状态，只投影可区分的输入和原输出关系。 */
export function coverageStatusMembershipImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const change = singleCommercialGuardChange(structure, bundle, "_coverage_units");
  if (!change) return;
  const input = "commercial_source.coverage.status";
  const contrast = enumGuardContrast(change, 'coverage.get("status")', input);
  const rejection = coverageRejection(change);
  if (!contrast?.distinguishing.length || !contrast.stable.length || !rejection) return;
  const { before, after, distinguishing, stable } = contrast;
  return { kind:"COVERAGE_STATUS_MEMBERSHIP_CONTRAST", scope:"_coverage_units", requirement_ref:"R3", line:change.line,
    authority:"READ_SOURCE_SYNTAX_ONLY", business_outcome_observed:false, source_body_recallable:true,
    plan_input_contrast: {
      input_name:input, distinguishing_values:distinguishing, stable_control_values:stable, preserve_fixture_defaults:true,
      observation_fields:usageObservations, observation_member_enums:missingEvidenceVocabulary(change.originalLines),
      prerequisite:"Keep the registered fixture's coverage identity, period, events, ledger and receipt fixed except for coverage status.",
      source_branch:{ changed_guard_line:change.line, effect_line:rejection.line,
        changed_term_by_input:[...distinguishing,...stable].map(value=>({input_value:value,
          baseline_term_rejects:!before.has(value),candidate_term_rejects:!after.has(value)})),
        direct_observation:observedCoverage },
    } };
}
