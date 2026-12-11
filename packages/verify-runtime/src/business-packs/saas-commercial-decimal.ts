import type { Json } from "../types.js";

/** 模型 Schema 与草案编译共用 Decimal 的文本格式，跨 JSON 保留原有精度。 */
export const commercialDecimalPattern = "^-?[0-9]+(\\.[0-9]+)?([Ee][+-]?[0-9]+)?$";

/** 调用方先绑定已安装的能力契约。本函数只识别该契约声明的十进制观测。 */
export function isCommercialDecimalObservation(contract: Json, field: string | undefined): boolean {
  return contract.id === "commercial-decision.v1" && contract.capability_ref === "probe.commercial_decision" &&
    (field === "decision.usage_units" || field === "decision.maximum_usage_units");
}
