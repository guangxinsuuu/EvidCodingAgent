import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

export interface BusinessAssetRevision {
  readonly asset_id: string;
  readonly revision: string;
  readonly publisher_ref: string;
  readonly sha256: string;
}

export interface BusinessPackBinding {
  readonly pack_id: string;
  readonly revision: string;
  readonly knowledge: BusinessAssetRevision;
  readonly execution: BusinessAssetRevision;
  readonly acceptance: BusinessAssetRevision;
}

export interface GitRevision {
  readonly commit: string;
  readonly tree: string;
}

export type ReviewTaskSource =
  | { readonly kind: "LOCAL_REGISTERED_GIT"; readonly repository_ref: string }
  | { readonly kind: "GITHUB_PULL_REQUEST"; readonly installation_id: string; readonly repository_id: string;
      readonly pull_request: number; readonly target_ref: string; readonly target_commit: string };

/**
 * 外部项目的可信装配身份。规范承诺准确 PR、比较依据及三类资产版本。
 * 完整需求和材料继续由冻结包承载，模型只使用 Runtime 给出的上下文。
 */
export interface ReviewTask {
  readonly schema_version: 2;
  readonly mode: "ADVISORY_PLANNING";
  readonly tenant_id: string;
  readonly project_id: string;
  readonly source: ReviewTaskSource;
  readonly request: { readonly id: string; readonly revision: number; readonly sha256: string };
  readonly comparison: {
    readonly basis: "REGISTERED_BASELINE" | "PULL_REQUEST_MERGE_BASE";
    readonly baseline: GitRevision;
    readonly candidate: GitRevision;
  };
  readonly business_pack: BusinessPackBinding;
  readonly bundle_sha256: string;
}

export class ReviewTaskError extends Error {
  constructor(readonly code: string) { super(code); }
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const member of Object.values(value)) freezeTree(member);
    Object.freeze(value);
  }
  return value;
}

export const reviewTaskSchema = freezeTree(JSON.parse(readFileSync(new URL(
  "../../../protocols/review-task/v2/review-task.schema.json", import.meta.url,
), "utf8")) as Record<string, unknown>);
const ajv = new Ajv2020({ strict: true });
const validateTask = ajv.compile<ReviewTask>(reviewTaskSchema);
const validatePack = ajv.compile<BusinessPackBinding>({ $ref: "urn:egap:review-task:2#/$defs/business_pack" });

/** 独立角色身份只是协议前提，批准与文件来源由安装 Registry 核对。 */
export function parseBusinessPackBinding(value: unknown): BusinessPackBinding {
  if (!validatePack(value)) throw new ReviewTaskError("INVALID_BUSINESS_PACK_BINDING");
  const assets = [value.knowledge, value.execution, value.acceptance];
  if (new Set(assets.map(asset => asset.asset_id)).size !== assets.length ||
      new Set(assets.map(asset => asset.publisher_ref)).size !== assets.length) {
    throw new ReviewTaskError("BUSINESS_ASSET_AUTHORITIES_MUST_BE_DISTINCT");
  }
  return freezeTree(structuredClone(value));
}

/** App 装配和 Runtime 入库共用。错误只返回固定代码，访问权另外核验。 */
export function parseReviewTask(value: unknown): ReviewTask {
  if (!validateTask(value)) throw new ReviewTaskError("INVALID_REVIEW_TASK");
  parseBusinessPackBinding(value.business_pack);
  if (value.source.kind === "LOCAL_REGISTERED_GIT" && value.comparison.basis !== "REGISTERED_BASELINE")
    throw new ReviewTaskError("REVIEW_TASK_COMPARISON_SOURCE_MISMATCH");
  return freezeTree(structuredClone(value));
}
