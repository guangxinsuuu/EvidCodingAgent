import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { saasR6RecheckVerdict } from "@egap/verify-runtime/review-inputs";
import { GitBaselineRestorePort } from "./git-baseline-restore.js";
import type { CodingInput } from "./repair-worker.js";

const path = "src/genai_support/integrations/persistence.py";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("确定性还原只支持有独立双组反例且 Git 差异只有一行的 R6 续单", async () => {
  const port = new GitBaselineRestorePort(), lineage: unknown[] = [];
  const b = "    refresh = facts_changed", c1 = "    refresh = False", source = c1 + "\n    return refresh\n";
  const diff = `diff --git a/${path} b/${path}\n@@ -1,2 +1,2 @@\n-${b}\n+${c1}\n     return refresh\n`;
  const cases = (new_job_created: boolean) => ({ main: { case_name: "post_claim_usage", new_job_created },
    control: { case_name: "late_usage", new_job_created } });
  const input: CodingInput = { task: { requirement_ref: "R6", obligation_ref: "R6:NEW_FACTS_NEW_ASSESSMENT",
    observation_field: "new_job_created", expected_value: "true", observed: {} },
    files: [{ path, sha256: sha(source), source }], deadline: new Date(Date.now() + 5000).toISOString(), dispatch_id: randomUUID(),
    comparison: { baseline_commit: "a".repeat(40), repair_input_commit: "c".repeat(40),
      files: [{ path, status: "COMPLETE", diff_sha256: sha(diff), unified_diff: diff }],
      retained_assertion: {}, original_evidence_digest: sha("prior"),
      previous_repair: { input_commit: "b".repeat(40), verdict: saasR6RecheckVerdict.needsReview,
        observations: { baseline: cases(true), candidate: cases(false) }, evidence_digest: sha("independent C1 QA") } },
    async recordProviderEvidence(_, value) { lineage.push(value); } };
  const result = await port.propose(input, new AbortController().signal);
  assert.deepEqual(result.proposal.edits, [{ path, content: b + "\n    return refresh\n" }]);
  assert.deepEqual(result.usage, { input_tokens: 0, output_tokens: 0 });
  assert.equal(lineage.length, 1);
  const withExtraDeletion = diff.replace("-" + b, "-    refresh_cache()\n-" + b);
  await assert.rejects(port.propose({ ...input, comparison: { ...input.comparison!, files: [
    { path, status: "COMPLETE", diff_sha256: sha(withExtraDeletion), unified_diff: withExtraDeletion }] } },
  new AbortController().signal), /REPAIR_GIT_BASELINE_LINE_UNPROVEN/);
  await assert.rejects(port.propose({ ...input, task: { ...input.task, requirement_ref: "R3" } },
    new AbortController().signal), /REPAIR_GIT_BASELINE_LINE_UNPROVEN/);
  assert.equal(lineage.length, 1);
});
