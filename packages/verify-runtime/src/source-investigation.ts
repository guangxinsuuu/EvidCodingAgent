import { requireThat, type Json, type ReleaseBundle, type RunState } from "./types.js";
import {validateInvocationAnalysis,invocationRelevance} from "./invocation-relevance.js";

/** 当前方向绑定规则和实际差异。关闭对应假设后不再约束这条待查范围。 */
export function focusedRequirement(bundle: ReleaseBundle, state: RunState, diffRef?: string): string | undefined {
  const direction=state.review_cycle?.directions.at(-1);
  if(!direction?.focus_requirement_ref)return;
  const relevant=bundle.changes.some(change=>{
    const ref=String(change.diff_material_ref);
    return (diffRef===undefined||ref===diffRef)&&direction.focus_diff_refs?.includes(ref)&&
      state.hypotheses.some(h=>h.status==="OPEN"&&h.evidence_refs.includes(ref));
  });
  return relevant?direction.focus_requirement_ref:undefined;
}

/**
 * 新装配包的语法导航只绑定两个原 Git 材料；它不是执行回执或通用静态证明。
 * Runtime 入库时核对来源身份，READ 后允许选测；实际语义仍由模型提案及独立实验评价。
 * 不改写历史没有结构视图的 bundle，避免重放时凭空增加曾经不存在的证据。
 */
export function validateSourceStructures(bundle: ReleaseBundle): void {
  const seen = new Set<string>();
  for (const change of bundle.changes) {
    const ref = change.source_structure_material_ref;
    if (ref === undefined) continue;
    requireThat(typeof ref === "string" && !seen.has(ref), "SOURCE_STRUCTURE_REFERENCE_INVALID", 400);
    seen.add(ref);
    const material = bundle.materials.find(m => m.material_ref === ref);
    requireThat(material?.kind === "STATIC_SOURCE_STRUCTURE" && material.path === change.path &&
      material.git_commit === bundle.candidate_sha, "SOURCE_STRUCTURE_IDENTITY_MISMATCH", 400);
    let header: Json;
    try { header = JSON.parse(material.content.split("\n")[0]!); }
    catch { requireThat(false, "SOURCE_STRUCTURE_HEADER_INVALID", 400); }
    requireThat(header.schema_version === 1 && header.parser === "python-ast-structure.v1" &&
      header.authority === "STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF" && Array.isArray(header.derived_sources) &&
      header.derived_sources.length === 2, "SOURCE_STRUCTURE_HEADER_INVALID", 400);
    for (const [index, side] of ["baseline", "candidate"].entries()) {
      const source = bundle.materials.find(m => m.material_ref === change[side + "_material_ref"]);
      const entry = header.derived_sources[index] as Json;
      requireThat(entry && entry.side === side && entry.git_commit === bundle[side === "baseline" ? "baseline_sha" : "candidate_sha"] &&
        (source ? entry.material_ref === source.material_ref && entry.sha256 === source.sha256 &&
          source.path === material.path && source.kind === side.toUpperCase() + "_SOURCE" && source.git_commit === entry.git_commit
          : entry.material_ref === null && entry.sha256 === null && change.status === (side === "baseline" ? "A" : "D")),
        "SOURCE_STRUCTURE_ORIGINAL_MISMATCH", 400);
    }
    validateInvocationAnalysis(bundle,change,material);
  }
  requireThat(bundle.materials.filter(m => m.kind === "STATIC_SOURCE_STRUCTURE").every(m => seen.has(m.material_ref)),
    "SOURCE_STRUCTURE_UNLINKED", 400);
}

/** 完整 READ 的回执区间并集；半页、伪造候选或失败回执不能消除源码调查缺项。 */
export function sourceInvestigation(bundle: ReleaseBundle, state: RunState, diffRef: string): Json {
  const change = bundle.changes.find(c => c.diff_material_ref === diffRef);
  const material = bundle.materials.find(m => m.material_ref === change?.source_structure_material_ref);
  if (!material) return {required: false, status: "LEGACY_NO_STRUCTURE_VIEW"};
  let through = 0;
  for (const receipt of state.read_receipts.filter(r => r.status === "COMPLETED" &&
    r.material_ref === material.material_ref && r.source_sha256 === material.sha256 && r.git_commit === material.git_commit)
    .sort((a, b) => Number(a.start_line) - Number(b.start_line))) {
    if (Number(receipt.start_line) > through + 1) break;
    through = Math.max(through, Number(receipt.end_line));
  }
  return {required: true, status: through >= material.content.split("\n").length ? "READ_COMPLETE" : "READ_REQUIRED",
    diff_ref: diffRef, material_ref: material.material_ref, source_sha256: material.sha256,
    ...(through>=material.content.split("\n").length ? {invocation_relevance:invocationRelevance(bundle,diffRef)} : {}),
    purpose: "Inspect changed function conditions and early exits before selecting an observation. Syntax is not reachability or business proof."};
}
