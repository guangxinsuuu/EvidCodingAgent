import { constants, openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { digest, requireThat, type ReleaseBundle } from "./types.js";

/** 操作员的本地校准声明，与 Jira 原文及公司批准分开。仅允许冻结包中的指定规则参与规划。 */
export interface PlanningConfirmation {
  schema_version: 1;
  authority: "LOCAL_OPERATOR_CALIBRATION";
  operator_ref: string;
  purpose: string;
  bundle_digest: string;
  requirement_refs: string[];
  acknowledged_gap_ids: string[];
  execution_authorized: false;
  release_authorized: false;
}

/** CLI → 私有确认文件 → RuntimeConfig → acceptRun。不能从模型提案或 Bundle 接收此权限。 */
export function validateConfirmation(bundle: ReleaseBundle, value: PlanningConfirmation): PlanningConfirmation {
  requireThat(value && value.schema_version === 1 && value.authority === "LOCAL_OPERATOR_CALIBRATION" &&
    typeof value.operator_ref === "string" && /^lab:[A-Za-z0-9._-]{1,64}$/.test(value.operator_ref) &&
    typeof value.purpose === "string" && value.purpose.length > 0 && value.purpose.length <= 2000 &&
    value.bundle_digest === digest(bundle) && value.execution_authorized === false && value.release_authorized === false,
    "PLANNING_CONFIRMATION_BINDING_INVALID", 400);
  const fields = ["schema_version", "authority", "operator_ref", "purpose", "bundle_digest", "requirement_refs",
    "acknowledged_gap_ids", "execution_authorized", "release_authorized"];
  requireThat(Object.keys(value).every(k => fields.includes(k)) && fields.every(k => Object.hasOwn(value, k)), "PLANNING_CONFIRMATION_FIELDS_INVALID", 400);
  requireThat(Array.isArray(value.requirement_refs) && value.requirement_refs.length > 0 && value.requirement_refs.length <= 32 &&
    new Set(value.requirement_refs).size === value.requirement_refs.length && value.requirement_refs.every(ref => {
      const requirement = bundle.review_request?.requirements.find(r => r.id === ref);
      return requirement && requirement.status !== "CONFLICT" && requirement.authority === "LOCAL_CALIBRATION" &&
        bundle.materials.some(m => m.material_ref === requirement.material_ref && m.kind === "REGISTERED_RULE_EXCERPT");
    }), "PLANNING_CONFIRMATION_REQUIREMENT_INVALID", 400);
  // 只承认已知的模拟来源待审阅提示。真正的缺材料、规则冲突或不支持要求不能被签认清掉。
  requireThat(Array.isArray(value.acknowledged_gap_ids) && new Set(value.acknowledged_gap_ids).size === value.acknowledged_gap_ids.length &&
    value.acknowledged_gap_ids.every(id => id === "source:pending-review" && bundle.review_request?.known_gaps.some(g => g.id === id && g.requirement_refs.length > 0)),
    "PLANNING_CONFIRMATION_GAP_INVALID", 400);
  return structuredClone(value);
}

export function readPlanningConfirmation(path: string): PlanningConfirmation {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    requireThat(s.isFile() && !(s.mode & 0o077) && s.size < 16384, "PRIVATE_PLANNING_CONFIRMATION_REQUIRED", 400);
    return JSON.parse(readFileSync(fd, "utf8")) as PlanningConfirmation;
  } finally { closeSync(fd); }
}
