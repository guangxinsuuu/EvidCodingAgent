import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseReviewDecisionProposal } from "./review-decision.js";
import { DecisionProposalError, parseDecisionProposal } from "./verify.js";

interface Sample { name: string; valid: boolean; value: unknown }
const corpus = JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/v3/conformance.json", import.meta.url), "utf8")) as { cases: Sample[] };
for (const sample of corpus.cases) test(`ReviewDecision v3 跨语言协议 ${sample.name}`, () => {
  if (sample.valid) assert.deepEqual(parseReviewDecisionProposal(sample.value), sample.value);
  else assert.throws(() => parseReviewDecisionProposal(sample.value), DecisionProposalError);
});

test("部分草案可以进入确定性缺项反馈，但协议不替模型填入预期结果", () => {
  const parsed = parseReviewDecisionProposal(corpus.cases.find(item => item.name === "valid_partial_draft")!.value);
  assert.equal(parsed.action_kind, "PLAN_DRAFT");
  if (parsed.action_kind !== "PLAN_DRAFT") return;
  assert.deepEqual(Object.keys(parsed.payload.draft), ["objective"]);
});

function capabilityProposal(): Record<string, unknown> {
  const base = structuredClone(corpus.cases.find(item => item.name === "valid_direction")!.value) as Record<string, unknown>;
  return { ...base, action_kind: "SELECT_CAPABILITY", payload: { selection: {
    capability_ref: "experiment.usage_reassessment", requirement_ref: "R6", hypothesis_ref: "hypothesis:new-job",
    diff_ref: "diff:admission", changed_fields: ["facts_changed"], observation_field: "new_job_created",
    reachability_reason: "重新评估经准入路径读取新事实并决定是否创建 Job。",
    discrimination_reason: "比较同一消息的新事实评估是否产生新 Job，区分复用旧快照的假设。",
  } } };
}

test("结构反馈指出缺少字段和预期类型，不回显取值或无关条件分支", () => {
  const body = capabilityProposal();
  const selection = (body.payload as {selection: Record<string, unknown>}).selection;
  delete selection.reachability_reason; selection.changed_fields = "private-business-value";
  assert.throws(()=>parseReviewDecisionProposal(body), (error: unknown)=>{
    assert.ok(error instanceof DecisionProposalError);
    assert.ok(error.issues.some(i=>i.path === "/payload/selection" && i.missing_field === "reachability_reason"));
    assert.ok(error.issues.some(i=>i.path === "/payload/selection/changed_fields" && i.expected_type === "array"));
    assert.equal(error.issues.some(i=>i.keyword === "if"),false);
    assert.equal(JSON.stringify(error).includes("private-business-value"),false);
    return true;
  });
});

test("能力选择是独立的完整工作产物，所有关联与解释均须明确提供", () => {
  const input = capabilityProposal();
  const parsed = parseReviewDecisionProposal(input);
  assert.equal(parsed.action_kind, "SELECT_CAPABILITY");
  if (parsed.action_kind !== "SELECT_CAPABILITY") throw new Error("fixture invalid");
  assert.equal(Object.isFrozen(parsed.payload.selection.changed_fields), true);
  const source = (input.payload as { selection: Record<string, unknown> }).selection;
  source.changed_fields = ["edited_after_parse"];
  assert.deepEqual(parsed.payload.selection.changed_fields, ["facts_changed"]);
  for (const field of ["capability_ref", "requirement_ref", "hypothesis_ref", "diff_ref", "changed_fields", "observation_field", "reachability_reason", "discrimination_reason"]) {
    const missing = capabilityProposal();
    delete (missing.payload as { selection: Record<string, unknown> }).selection[field];
    assert.throws(() => parseReviewDecisionProposal(missing), DecisionProposalError, field);
  }
});

test("能力选择不携带执行或发布权，也不能把多项能力或空变化关联塞进单次选择", () => {
  for (const fields of [
    { execution_authorized: true }, { release_authorized: true }, { expected_value: "true" },
    { capability_ref: ["experiment.usage_reassessment", "probe.commercial_decision"] },
    { changed_fields: [] }, { changed_fields: ["facts_changed", "facts_changed"] },
  ]) {
    const input = capabilityProposal();
    const payload = input.payload as { selection: Record<string, unknown> };
    payload.selection = { ...payload.selection, ...fields };
    assert.throws(() => parseReviewDecisionProposal(input), DecisionProposalError);
  }
});

test("计划传输兼容部分草案，选择回执摘要若提供则必须是完整 SHA-256", () => {
  const base = structuredClone(corpus.cases.find(item => item.name === "valid_partial_draft")!.value) as Record<string, unknown>;
  const payload = base.payload as { draft: Record<string, unknown> };
  payload.draft.selection_ref = "selection:registered-operation";
  payload.draft.selection_digest = "a".repeat(64);
  assert.deepEqual(parseReviewDecisionProposal(base), base);
  for (const digest of ["", "a".repeat(63), "g".repeat(64), "A".repeat(64)]) {
    payload.draft.selection_digest = digest;
    assert.throws(() => parseReviewDecisionProposal(base), DecisionProposalError);
  }
});
test("决策框架和实验输入深层冻结，不共享调用方可变对象", () => {
  const input = structuredClone(corpus.cases.find(item => item.name === "valid_complete_draft")!.value) as Record<string, unknown>;
  const parsed = parseReviewDecisionProposal(input);
  const frame = input.decision_frame as { selected_question_id: string };
  frame.selected_question_id = "q:changed";
  assert.equal(parsed.decision_frame.selected_question_id, "q:cutoff");
  assert.equal(Object.isFrozen(parsed.decision_frame.unresolved_questions[0]!.evidence_refs), true);
  if (parsed.action_kind !== "PLAN_DRAFT") throw new Error("fixture invalid");
  assert.equal(Object.isFrozen(parsed.payload.draft.inputs![0]), true);
});
test("新决策不能被旧 v1 解析器误收；旧输入也不能缺框架进入 v3", () => {
  assert.throws(() => parseDecisionProposal(corpus.cases[0]!.value), DecisionProposalError);
  const old = JSON.parse(readFileSync(new URL("../../../protocols/verify-agent/v1/conformance.json", import.meta.url), "utf8")) as { cases: Sample[] };
  assert.throws(() => parseReviewDecisionProposal(old.cases[0]!.value), DecisionProposalError);
});
test("拒绝反馈不回显私有草案内容", () => {
  const base = structuredClone(corpus.cases[0]!.value) as Record<string, unknown>;
  assert.throws(() => parseReviewDecisionProposal({ ...base, private_marker: "private_marker" }), (error: unknown) => {
    assert.ok(error instanceof DecisionProposalError);
    assert.equal(JSON.stringify(error).includes("private_marker"), false);
    return true;
  });
});
