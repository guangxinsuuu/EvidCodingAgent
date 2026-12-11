import assert from "node:assert/strict";
import { test } from "node:test";
import { expandPairedInputs, pairedInputEncoding, pairedInputSchema } from "./paired-inputs.js";
import type { Json } from "./types.js";

test("成对输入只展开原取值；公共前提和多个因素各自保留，原对象不修改", () => {
  const draft = { objective: "因素干预", input_encoding: pairedInputEncoding,
    input_contrasts: [{ name: "events.0.instant", main_value: "2026-11-01T00:00:00Z", control_value: "2026-11-02T00:00:00Z" },
      { name: "count", main_value: "0", control_value: "1" }], shared_inputs: [{ name: "status", value: "OPEN" }] };
  const original = structuredClone(draft), expanded = expandPairedInputs(draft);
  assert.deepEqual(expanded, { objective: "因素干预", inputs: [{ name: "status", value: "OPEN" },
    { name: "events.0.instant", value: "2026-11-01T00:00:00Z" }, { name: "count", value: "0" }],
    control_inputs: [{ name: "status", value: "OPEN" }, { name: "events.0.instant", value: "2026-11-02T00:00:00Z" }, { name: "count", value: "1" }] });
  assert.deepEqual(draft, original);
  (expanded.inputs as { value: string }[])[0]!.value = "CHANGED";
  assert.equal((expanded.control_inputs as { value: string }[])[0]!.value, "OPEN");
  assert.deepEqual(draft, original);
});

test("生成端排除有限域同值，但保留两个方向和开放域原格式", () => {
  const boolean = { type: "string", enum: ["true", "false"] };
  const integer = { type: "string", pattern: "^-?[0-9]+$" };
  const field = (name: string, value: Json) => ({ properties: { name: { const: name }, value } });
  const schema = pairedInputSchema([field("eligible", boolean), field("limit", integer), field("constant", { enum: ["yes"] })]);
  assert.deepEqual((schema.oneOf as Json[]).map(row => row.properties), [
    { name: { const: "eligible" }, main_value: { const: "true" }, control_value: { enum: ["false"] } },
    { name: { const: "eligible" }, main_value: { const: "false" }, control_value: { enum: ["true"] } },
    { name: { const: "limit" }, main_value: integer, control_value: integer },
  ]);
});

test("坏形状、版本混用或未知字段不能被展开器悄悄清洗成合法提案", () => {
  const good = { input_encoding: pairedInputEncoding, input_contrasts: [{ name: "x", main_value: "0", control_value: "1" }], shared_inputs: [] };
  for (const input of [{ ...good, inputs: [] }, { ...good, control_inputs: [] }, { ...good, input_encoding: "future" },
    { ...good, input_contrasts: [] }, { ...good, input_contrasts: [{ name: "x", main_value: 0, control_value: "1" }] },
    { ...good, input_contrasts: [{ name: "x", main_value: "0", control_value: "1", approved: true }] },
    { ...good, shared_inputs: [{ name: "x" }] }, { ...good, input_contrasts: Array(5).fill(good.input_contrasts[0]) }])
    assert.equal(expandPairedInputs(input), input);
  const duplicate = { ...good, shared_inputs: [{ name: "x", value: "same" }] };
  assert.equal((expandPairedInputs(duplicate).inputs as unknown[]).length, 2, "重复项交给原绑定器拒绝，不能偷偷覆盖其中一个值");
  const equal = { ...good, input_contrasts: [{ name: "x", main_value: "0", control_value: "0" }] };
  const expanded = expandPairedInputs(equal);
  assert.deepEqual(expanded.inputs, expanded.control_inputs, "无区分对照保持原义，不能替模型发明不同值");
});
