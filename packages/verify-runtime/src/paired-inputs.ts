import type { Json } from "./types.js";

export const pairedInputEncoding = "PAIRED_OVERRIDES_V1";

/**
 * Model wire 的成对因素 → 原 PlanDraft.inputs/control_inputs。
 * 同一个因素只生成一次名字并明确两组取值，减少复制整份默认夹具造成的伪对照。
 * 这里只复制模型明确提供的值，不挑因素、不改值、不补正确答案；后续绑定器
 * 仍检查字段、类型、重复项、业务前提及两组是否有有效差异。原 wire 永远另存。
 * 形状不合格则保留原对象，交给共享协议以 unknown field/type 拒绝；绝不静默丢字段。
 */
export function expandPairedInputs(draft: Json): Json {
  if (draft.input_encoding !== pairedInputEncoding || "inputs" in draft || "control_inputs" in draft) return draft;
  const contrasts = draft.input_contrasts, shared = draft.shared_inputs;
  const exact = (value: unknown, keys: string[]): value is Record<string, string> =>
    Boolean(value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).sort().join(",") === [...keys].sort().join(",") &&
      keys.every(key => typeof (value as Json)[key] === "string"));
  if (!Array.isArray(contrasts) || !contrasts.length || contrasts.length > 4 ||
      !contrasts.every(row => exact(row, ["name", "main_value", "control_value"])) ||
      !Array.isArray(shared) || shared.length > 4 || !shared.every(row => exact(row, ["name", "value"]))) return draft;
  const { input_encoding: _encoding, input_contrasts: _contrasts, shared_inputs: _shared, ...rest } = draft;
  return { ...rest,
    inputs: [...shared.map(row => ({ ...row })), ...contrasts.map(row => ({ name: row.name, value: row.main_value }))],
    control_inputs: [...shared.map(row => ({ ...row })), ...contrasts.map(row => ({ name: row.name, value: row.control_value }))] };
}

/**
 * 原生生成 Schema 同样以真实接口派生。有限域把同值排除在两组因素之外，避免
 * 一个因素在主组和对照重复。取值的方向仍由模型选择；开放域交给原绑定器比较。
 */
interface PairedInputRange {
  input_name: string;
  distinguishing_values: readonly string[];
  stable_control_values: readonly string[];
}

export function pairedInputSchema(inputs: Json[], range?: PairedInputRange): Json {
  return { oneOf: inputs.flatMap(input => {
    const properties = input.properties as Json;
    const value = properties.value as Json;
    if (range && (properties.name as Json).const !== range.input_name) return [];
    const branch = (main: Json, control: Json) => ({
      type: "object", additionalProperties: false, required: ["name", "main_value", "control_value"],
      properties: { name: properties.name, main_value: main, control_value: control },
    });
    if (!Array.isArray(value.enum)) return range ? [] : [branch(value, value)];
    const members = [...new Set(value.enum as string[])];
    const mains = range ? members.filter(member => range.distinguishing_values.includes(member)) : members;
    const controls = range ? members.filter(member => range.stable_control_values.includes(member)) : members;
    return mains.flatMap(main => {
      const other = controls.filter(control => control !== main);
      return other.length ? [branch({ const: main }, { enum: other })] : [];
    });
  }) };
}
