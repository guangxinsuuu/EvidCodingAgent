import { readFileSync } from "node:fs";
import { digest, saasR6RecheckVerdict, type Json } from "@egap/verify-runtime/review-inputs";
import { projectRepairEditCoordinates } from "./repair-edit-context.js";
import { RepairProviderError, type CodingInput, type CodingProposalPort } from "./repair-worker.js";

export const gitBaselineRestoreAdapter = "git-baseline-line-restore.v1";
export const gitBaselineRestoreContext = "VERIFIED_BASELINE_LINE_RESTORE_V1";
const pathInScope = "src/genai_support/integrations/persistence.py";
const noModelUsage = { input_tokens: 0, output_tokens: 0 } as const;
const fields = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

/** 该续单来自两组均复验过的同一义务，C1 将原来的健康对照也破坏。 */
export function hasScopedR6Regression(value: unknown): boolean {
  const observations = fields(value);
  return (["baseline", "candidate"] as const).every(side => {
    const row = fields(observations[side]), main = fields(row.main), control = fields(row.control);
    return main.case_name === "post_claim_usage" && control.case_name === "late_usage" &&
      main.new_job_created === (side === "baseline") && control.new_job_created === (side === "baseline");
  });
}

/**
 * 新的源码批准 → 原 Git 差异上的单行还原 → 既有封存收集器。
 * 仅处理 R6 的这一文件和单个变更。缺确切差异或存在其他改动时拒绝形成候选。
 */
export class GitBaselineRestorePort implements CodingProposalPort {
  readonly sourceContext = gitBaselineRestoreContext;
  readonly identity = { adapter: gitBaselineRestoreAdapter, execution_mode: "live",
    identity_digest: digest([gitBaselineRestoreAdapter, ...[import.meta.url, new URL("./repair-edit-context.js", import.meta.url)]
      .map(file => readFileSync(new URL(file), "utf8"))]) } as const;

  async propose(input: CodingInput, signal: AbortSignal) {
    signal.throwIfAborted();
    const { task, comparison } = input, preceding = comparison?.previous_repair, file = input.files[0];
    const [anchor, ...extra] = projectRepairEditCoordinates(input, true);
    const change = comparison?.files[0], delta = change?.unified_diff?.split("\n") ?? [];
    const hunks = delta.filter(line => line.startsWith("@@ "));
    const patch = delta.slice(delta.indexOf(hunks[0]!)+1);
    const removed = patch.filter(line => line.startsWith("-")), added = patch.filter(line => line.startsWith("+"));
    const baselineLine = anchor?.baseline_lines_in_change?.[0];
    if (task.requirement_ref !== "R6" || task.obligation_ref !== "R6:NEW_FACTS_NEW_ASSESSMENT" ||
        task.observation_field !== "new_job_created" || task.expected_value !== "true" ||
        preceding?.verdict !== saasR6RecheckVerdict.needsReview || !hasScopedR6Regression(preceding.observations) ||
        input.files.length !== 1 || file?.path !== pathInScope || comparison?.files.length !== 1 ||
        !anchor || anchor.path !== pathInScope || extra.length || hunks.length !== 1 || removed.length !== 1 ||
        added.length !== 1 || !baselineLine?.trim() || removed[0] !== "-" + baselineLine ||
        added[0] !== "+" + anchor.before.replace(/\n$/, "") || !(Date.parse(input.deadline) > Date.now()))
      throw new RepairProviderError("REPAIR_GIT_BASELINE_LINE_UNPROVEN", noModelUsage, "PROPOSAL_REJECTED");
    const lines = file.source.split("\n");
    lines[anchor.line - 1] = baselineLine;
    await input.recordProviderEvidence("launch", { adapter: gitBaselineRestoreAdapter, anchor_ref: anchor.anchor_ref,
      baseline_commit: comparison.baseline_commit, candidate_input: comparison.repair_input_commit,
      recheck_evidence_digest: preceding.evidence_digest, source_sha256: file.sha256 });
    signal.throwIfAborted();
    return { usage: noModelUsage, proposal: { outcome: "PROPOSE_CHANGES",
      reason: "按同一 R6 复验恢复已通过两组实验的基线行。新候选交独立 QA。",
      edits: [{ path: file.path, content: lines.join("\n") }] } };
  }
}
