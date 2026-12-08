import { readFileSync } from "node:fs";
import { requireThat, type ReleaseBundle } from "./types.js";

interface ProductScope {
  product_id: string; repository_url: string; logical_prefix: string;
  baseline: { commit: string; tree: string }; candidate: { commit: string; tree: string };
  egap_commit: string; remote_attestation: false;
}
export type ProductBinding=ProductScope & (
  {schema_version:1;authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT"} |
  {schema_version:2;authority:"REGISTERED_GITHUB_ADVISORY_SOURCE";
    github_repository:{installation_id:string;repository_id:string}}
);
const gitHubId=/^[1-9][0-9]{0,19}$/;
const profiles = (JSON.parse(readFileSync(new URL("../../../config/external-products.v1.json", import.meta.url), "utf8")) as {
  products: { id: string; repository_url: string; logical_prefix: string }[];
}).products;

/** 仅接受与 App Git 拉取一致的 GitHub 仓库 URL 格式，凭据和 URL 参数不能进入材料。 */
export function isRegisteredGitHubRepositoryUrl(value:unknown):value is string {
  return typeof value==="string"&&/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\.git$/.test(value)&&
    !["..git","...git"].includes(value.split("/").at(-1)!);
}

/**
 * 可信装配器 → Runtime 导入时核对产品登记、版本和真实路径映射。
 * GitHub 版把安装、仓库与实际来源留给 ProjectReviewAdmission 核验；这里只验证结构。
 * 本地 checkout 继续固定上游 URL。两种格式均保持咨询权限与原物理路径范围。
 */
export function validateProductBinding(bundle: ReleaseBundle): void {
  if (bundle.input_provenance !== "REGISTERED_EXTERNAL_PRODUCT") {
    requireThat(bundle.product_binding === undefined, "UNEXPECTED_PRODUCT_BINDING", 400);
    return;
  }
  const p = bundle.product_binding;
  requireThat(bundle.schema_version === 2 && p && [1,2].includes(p.schema_version), "PRODUCT_BINDING_REQUIRED", 400);
  requireThat(Object.keys(p).sort().join(",") === ["schema_version", "product_id", "repository_url", "logical_prefix",
    "baseline", "candidate", "egap_commit", "authority", "remote_attestation",
    ...(p.schema_version===2?["github_repository"]:[])].sort().join(",") &&
    [p.baseline, p.candidate].every(side => side && Object.keys(side).sort().join(",") === "commit,tree"),
    "PRODUCT_BINDING_FIELDS_INVALID", 400);
  const profile = profiles.find(item => item.id === p.product_id);
  requireThat(profile&&p.logical_prefix===profile.logical_prefix&&p.remote_attestation===false,"PRODUCT_REGISTRATION_MISMATCH",400);
  if(p.schema_version===2) {
    const source=p.github_repository;
    requireThat(p.authority==="REGISTERED_GITHUB_ADVISORY_SOURCE"&&isRegisteredGitHubRepositoryUrl(p.repository_url)&&
      source&&Object.keys(source).sort().join(",")==="installation_id,repository_id"&&
      [source.installation_id,source.repository_id].every(id=>typeof id==="string"&&gitHubId.test(id)),
      "PRODUCT_GITHUB_SOURCE_INVALID",400);
  } else {
    requireThat(p.repository_url===profile.repository_url&&p.authority==="OPERATOR_REGISTERED_LOCAL_CHECKOUT",
      "PRODUCT_REGISTRATION_MISMATCH",400);
  }
  requireThat(p.baseline?.commit === bundle.baseline_sha && p.candidate?.commit === bundle.candidate_sha &&
    [p.baseline.tree, p.candidate.tree, p.egap_commit].every(value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)),
    "PRODUCT_REVISION_MISMATCH", 400);
  requireThat(bundle.review_request && [bundle.review_request.baseline, bundle.review_request.candidate]
    .every(side => side.source_ref === p.repository_url), "REVIEW_PRODUCT_SOURCE_MISMATCH", 400);
  for (const material of bundle.materials) {
    if (!["BASELINE_SOURCE", "CANDIDATE_SOURCE", "UNTRUSTED_DIFF"].includes(material.kind)) continue;
    const path = material.source_path;
    requireThat(material.repository_id === p.product_id && typeof path === "string" && path.length > 0 &&
      !path.includes("\\") && !path.includes(":") && !/[\x00-\x1f\x7f]/.test(path) &&
      !path.split("/").some(part => ["", ".", "..", ".git", ".aws", ".ssh", ".local"].includes(part) || part.startsWith(".env")) &&
      material.path === p.logical_prefix + path, "PRODUCT_MATERIAL_PATH_MISMATCH", 400);
    requireThat(material.git_commit === (material.kind === "BASELINE_SOURCE" ? p.baseline.commit : p.candidate.commit),
      "PRODUCT_MATERIAL_REVISION_MISMATCH", 400);
  }
}
