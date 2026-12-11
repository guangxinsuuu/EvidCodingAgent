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

/** 受信两侧结构须与完整源码和已复核基线同一身份。只在行数一致时配对行坐标。 */
function alignedCommercialSources(structure: Material, bundle: ReleaseBundle) {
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
  const sides = comparedSource(structure);
  const originalLines = baseline.content.split("\n"), changedLines = candidate.content.split("\n");
  if (!sides || originalLines.length !== changedLines.length) return;
  return { ...sides, originalLines, changedLines };
}

/** 只处理复核基线到候选的单行条件变化。更复杂的控制流交给普通源码调查。 */
function singleCommercialGuardChange(structure: Material, bundle: ReleaseBundle, scope = "_assess") {
  const structureSides = alignedCommercialSources(structure,bundle);
  if (!structureSides) return;
  const line = changedGuardLine(structureSides.base, structureSides.baseMarker, scope);
  if (!line || changedGuardLine(structureSides.head, structureSides.headMarker, scope) !== line) return;

  const {originalLines,changedLines}=structureSides;
  if (!originalLines.every((text, index) => index === line - 1 || text === changedLines[index])) return;
  return { line, originalLines, baselineGuard: originalLines[line - 1]!, candidateGuard: changedLines[line - 1]!,
    baselineStructure: structureSides.base };
}

const paymentStatusInput = "commercial_source.payment.status";
const paymentTerm = /^(\s+and payment\.get\("status"\)) (==|in) (\{"[A-Z][A-Z0-9_]*"(?:,\s*"[A-Z][A-Z0-9_]*")*\}|"[A-Z][A-Z0-9_]*")( and .+)$/;
const windowChain = 'within_window=0 <= elapsed <= terms["window_seconds"],';
const windowConjunction = 'within_window=(0 <= elapsed and elapsed <= terms["window_seconds"]),';
const invoiceAmount = 'context["billing"]["total_amount_cents"]';
const paidAmount = 'payment["amount_minor"]';
const paymentTimeInput = "commercial_source.payment.paid_at";

/** 付款比较边界来自两个已读版本，主工况固定原申请时间。该检查只绑定观测关系，合同期望另外核验。 */
export function paymentTimeBoundaryImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const source = alignedCommercialSources(structure,bundle);
  if (!source || source.baseMarker.changes_truncated !== false || source.headMarker.changes_truncated !== false) return;
  const {originalLines,changedLines}=source;
  const clause='            and bool(payment.get("receipt_ref")) and instant(payment["paid_at"])';
  const index=originalLines.findIndex(line=>line===clause+" <= claimed):");
  if (index<0 || changedLines[index]!==clause+" < claimed):" ||
      !originalLines.every((line,i)=>i===index || line===changedLines[i]) ||
      originalLines[index+1]!=='        missing.append("SIMULATED_PAYMENT_FACT")') return;
  const line=index+1;
  if (![source.base,source.head].every(rows=>rows.some(row=>
    row.scope==="_assess" && Number(row.start_line)<line && line<=Number(row.end_line)))) return;

  const fixture=capabilityContract.fixture as {context:{commercial_source:{claim:{claimed_at:string}}}};
  const claim=fixture.context.commercial_source.claim.claimed_at, claimInstant=Date.parse(claim);
  if (!Number.isFinite(claimInstant) || !(capabilityContract.inputs as Json[]).some(input=>
    input.name===paymentTimeInput && input.format==="date-time")) return;
  return {kind:"PAYMENT_TIME_AT_ORIGINAL_CLAIM_BOUNDARY",scope:"_assess",requirement_ref:"R4",line,
    observation_field:"decision.payment_simulated",authority:"READ_SOURCE_SYNTAX_ONLY",
    source_body_recallable:true,business_outcome_observed:false,
    plan_input_contrast:{
      input_name:paymentTimeInput,input_kind:"date-time",distinguishing_values:[claim],
      stable_control_values:[new Date(claimInstant-1000).toISOString()],preserve_fixture_defaults:true,
      observation_fields:["decision.payment_simulated","decision.billing_paid","decision.missing_evidence"],
      observation_member_enums:missingEvidenceVocabulary(originalLines),
      prerequisite:"Keep the registered original claim, invoice and payment identity fixed. Vary only the receipt timestamp.",
      source_branch:{baseline_keeps_equality:true,candidate_keeps_equality:false,
        observation:"Equal and one second earlier distinguish the changed boundary. Verify the actual observed results and any policy on whether equality is allowed."},
    }};
}

/**
 * 仅确认冻结商业函数中两个普通整数的等式保持。必须有原有类型前提，
 * 且两版其它字节、同一 AST 函数坐标及已复核基线相符。供 Agent 设计一次有区分力的保留检查，
 * 没有读取业务结果、认定候选通过或跳过运行。
 */
export function paymentAmountComparisonPreservation(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const source = alignedCommercialSources(structure, bundle);
  if (!source || source.baseMarker.changes_truncated !== false || source.headMarker.changes_truncated !== false) return;
  const { originalLines, changedLines } = source;
  const index = originalLines.findIndex((line, index) => line !== changedLines[index]);
  if (index < 1 || !originalLines.every((line, i) => i === index || line === changedLines[i])) return;
  const before = originalLines[index]!, after = changedLines[index]!;
  const paidTypeGuard = /^\s+and type\(payment\.get\("amount_minor"\)\) is int and /.exec(before)?.[0];
  const invoiceTypeGuard = 'and type(context["billing"].get("total_amount_cents")) is int and ' + invoiceAmount + ' >= 0';
  const line = index + 1;
  if (!paidTypeGuard || originalLines[index - 1]!.trim() !== invoiceTypeGuard ||
      before !== paidTypeGuard + paidAmount + " == " + invoiceAmount ||
      after !== paidTypeGuard + invoiceAmount + " == " + paidAmount ||
      ![source.base, source.head].every(rows => rows.some(row =>
        row.scope === "_assess" && Number(row.start_line) < line && line <= Number(row.end_line)))) return;

  return { kind: "PAYMENT_AMOUNT_EQUALITY_PRESERVATION", scope: "_assess", requirement_ref: "R4", line,
    authority: "READ_SOURCE_SYNTAX_ONLY", business_outcome_observed: false, source_body_recallable: true,
    preserved_relation: "The same two integer fields are compared with equality after the same type guards. Swapping their order keeps the condition for each unchanged fixture.",
    preservation_check: {
      input_name: "commercial_source.payment.amount_minor",
      vary: "One amount matching the invoice total and one amount differing from it. Keep other payment and invoice facts fixed.",
      observation_fields: ["decision.billing_paid", "decision.payment_simulated", "decision.missing_evidence"],
      comparisons: "Compare each case across B and C. Match and mismatch can give different values within a version without indicating a version regression.",
    },
  };
}

function stringEnum(literals: string): Set<string> {
  return new Set([...literals.matchAll(/"([A-Z][A-Z0-9_]*)"/g)].map(match => match[1]!));
}

/**
 * investigatedCapabilityImpacts 在结构全部被读后调用本函数。复核完整原件找到付款
 * 分支的主工况与稳定对照，供首个实验选择。窗口比较仅接受已校准的等价改写；
 * 有额外行为变化时交回普通调查。分支推导不产生候选运行结果。
 */
export function paymentStatusMembershipImpact(structure: Material, bundle: ReleaseBundle): Json | undefined {
  const source = alignedCommercialSources(structure, bundle);
  if (!source || source.baseMarker.changes_truncated !== false || source.headMarker.changes_truncated !== false) return;
  const { originalLines, changedLines } = source;
  const changes = originalLines.flatMap((before, index) => before === changedLines[index] ? [] :
    [{ before, after: changedLines[index]!, line: index + 1 }]);
  // elapsed 已在同一函数内计算，两个比较仅重写短路形式，仍保持原边界及操作数。
  const equivalents = changes.filter(({ before, after }) =>
    before.includes(windowChain) && before.replace(windowChain, windowConjunction) === after ||
    before.includes(windowConjunction) && before.replace(windowConjunction, windowChain) === after);
  const effective = changes.filter(row => !equivalents.includes(row));
  if (effective.length !== 1 || equivalents.length > 1) return;

  const payment = effective[0]!;
  const before = paymentTerm.exec(payment.before), after = paymentTerm.exec(payment.after);
  if (!before || !after || before[1] !== after[1] || before[4] !== after[4] ||
      [before, after].some(term => (term[2] === "in") !== term[3]!.startsWith("{"))) return;
  const { line } = payment;
  const appendIndex = originalLines.indexOf('        missing.append("SIMULATED_PAYMENT_FACT")', line);
  if (appendIndex < line || appendIndex > line + 5 || originalLines[appendIndex + 1] !== '    else:' ||
      originalLines[appendIndex + 2] !== '        result.update(billing_paid=True, payment_simulated=True)' ||
      ![source.base, source.head].every(side => side.some(row =>
        row.scope === "_assess" && Number(row.start_line) < line && Number(row.end_line) >= appendIndex + 3 &&
        equivalents.every(change => Number(row.start_line) < change.line && change.line < Number(row.end_line))))) return;

  const allowedBefore = stringEnum(before[3]!), allowedAfter = stringEnum(after[3]!);
  const domain = (capabilityContract.inputs as Json[]).find(row => row.name === paymentStatusInput)?.enum as string[] | undefined;
  const main = domain?.filter(value => allowedBefore.has(value) !== allowedAfter.has(value)) ?? [];
  const control = domain?.filter(value => allowedBefore.has(value) && allowedAfter.has(value)) ?? [];
  if (!main.length || !control.length) return;
  return {
    kind: "PAYMENT_STATUS_MEMBERSHIP_CONTRAST", scope: "_assess", requirement_ref: "R4", line,
    observation_field: "decision.billing_paid", sole_changed_operation: true, authority: "READ_SOURCE_SYNTAX_ONLY",
    business_outcome_observed: false, source_body_recallable: true,
    equivalent_changes: equivalents.map(change => ({ requirement_ref: "R2", field: "decision.within_window",
      line: change.line, scope: "Same bounds and comparison operands for the refund window." })),
    plan_input_contrast: {
      input_name: paymentStatusInput, distinguishing_values: main, stable_control_values: control,
      observation_fields: ["decision.billing_paid", "decision.missing_evidence"],
      observation_member_enums: missingEvidenceVocabulary(originalLines), preserve_fixture_defaults: true,
      prerequisite: "Keep the invoice, amount, currency, paid_at and original application fixed.",
      source_branch: {
        changed_term_by_input: [...main, ...control].map(value => ({ input_value: value,
          baseline_status_allowed: allowedBefore.has(value), candidate_status_allowed: allowedAfter.has(value) })),
        missing_fact_line: appendIndex + 1,
        direct_observation: "The original payment check leaves billing_paid unset and records SIMULATED_PAYMENT_FACT when its conditions fail.",
      },
    },
  };
}

/** `!= "X"` 和 `not in {"X"}` 具有相同的枚举拒绝语义。只找发生变化的取值和两版都允许的对照。 */
function enumGuardContrast(change: NonNullable<ReturnType<typeof singleCommercialGuardChange>>, operand: string, input: string) {
  const base = enumRejectionTerm.exec(change.baselineGuard), head = enumRejectionTerm.exec(change.candidateGuard);
  if (!base || !head || base[1] !== head[1] || base[1]!.trim() !== "if " + operand || base[4] !== head[4] ||
      [base, head].some(parts => (parts[2] === "not in") !== parts[3]!.startsWith("{"))) return;
  const before = stringEnum(base[3]!), after = stringEnum(head[3]!);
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
