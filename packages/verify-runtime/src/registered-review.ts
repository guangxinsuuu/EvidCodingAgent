import { parseBusinessPackBinding, parseReviewTask, type BusinessPackBinding, type ReviewTask, type ReviewTaskSource } from "@egap/contracts";
import { readBusinessPackInstallation } from "./business-pack-installation.js";
import { freezeInstalledContract } from "./planning-capability-registry.js";
import { isRegisteredGitHubRepositoryUrl } from "./product-authority.js";
import { digest, requireThat, type ReleaseBundle } from "./types.js";

type RegisteredRepository =
  | Extract<ReviewTaskSource, { kind: "LOCAL_REGISTERED_GIT" }>
  | { readonly kind: "GITHUB_PULL_REQUEST"; readonly installation_id: string; readonly repository_id: string;
      readonly allowed_target_refs: readonly string[];
      /** 新 App 登记安装仓库的实际 URL。旧配置仍接受原本的静态产品来源。 */
      readonly repository_url?:string };

/** 由服务侧项目登记提供。PR 和任务不能临时选择发布者、业务包、默认分支或比较策略。 */
export interface RegisteredReviewProject {
  readonly tenant_id: string;
  readonly project_id: string;
  readonly product_id: string;
  readonly repository: RegisteredRepository;
  readonly comparison: { readonly basis: "PULL_REQUEST_MERGE_BASE" } |
    { readonly basis: "REGISTERED_BASELINE"; readonly baseline_commit: string };
  readonly business_pack: BusinessPackBinding;
}

const root = new URL("../../../", import.meta.url);
const installations = new Map([
  ["saas-support", { product: "evid-support", manifests: new Map([
    ["local-advisory.v4", "config/saas-support-business-pack.v1.json"],
    ["local-advisory.v5", "config/saas-support-business-pack.v2.json"],
  ]), defaultRevision: "local-advisory.v4" }],
  ["ml-inference", { product: "ml-inference", manifests: new Map([
    ["local-advisory.v1", "config/ml-inference-business-pack.v1.json"],
    ["local-advisory.v2", "config/ml-inference-business-pack.v2.json"],
    ["local-queue-capacity.v1", "config/ml-inference-capacity-business-pack.v1.json"],
  ]), defaultRevision: "local-advisory.v1" }],
]);
const ref = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const gitSha = /^[0-9a-f]{40}$/;
const githubId = /^[1-9][0-9]{0,19}$/;

/**
 * 受信项目配置选择明确的安装版本。默认沿用已有登记，部署新版验收可以分项目启用，
 * 旧 Run 仍用其原绑定重验。版本字符串只能匹配已安装的清单，不能拼出文件路径。
 */
export function installedBusinessPack(packId: string, revision?: string): BusinessPackBinding {
  const registration = installations.get(packId);
  requireThat(registration, "BUSINESS_PACK_NOT_INSTALLED", 400);
  const selected=revision??registration.defaultRevision;
  const manifest=registration.manifests.get(selected);
  requireThat(manifest,"BUSINESS_PACK_REVISION_NOT_INSTALLED",400);
  const installed = readBusinessPackInstallation(new URL(manifest, root), root);
  requireThat(installed.pack_id === packId && installed.revision===selected, "BUSINESS_PACK_INSTALLATION_ID_MISMATCH");
  return installed;
}

/**
 * 可信启动器先冻结项目，再由装配器和 Runtime 共享这一绑定。
 * scopeDigest 只绑定身份，服务可以识别同项目的早期规则版本。profileDigest
 * 还绑定分支、比较策略和三类资产，模型调用和恢复不能跨配置复用。
 */
export class ProjectReviewAdmission {
  readonly profile: RegisteredReviewProject;
  readonly scopeDigest: string;
  readonly profileDigest: string;

  constructor(profile: RegisteredReviewProject, private readonly githubPhaseResultBinding?: string) {
    const frozen = freezeInstalledContract(structuredClone(profile));
    const { tenant_id, project_id, product_id, repository, comparison } = frozen;
    requireThat([tenant_id, project_id, product_id].every(id => typeof id === "string" && ref.test(id)),
      "REVIEW_PROJECT_IDENTITY_INVALID", 400);
    const pack = parseBusinessPackBinding(frozen.business_pack);
    requireThat(installations.get(pack.pack_id)?.product === product_id && digest(pack) === digest(installedBusinessPack(pack.pack_id,pack.revision)),
      "REVIEW_PROJECT_PACK_MISMATCH", 400);
    requireThat(comparison.basis === "REGISTERED_BASELINE" && gitSha.test(comparison.baseline_commit) ||
      comparison.basis === "PULL_REQUEST_MERGE_BASE" && repository.kind === "GITHUB_PULL_REQUEST",
    "REVIEW_PROJECT_COMPARISON_INVALID", 400);
    if (repository.kind === "LOCAL_REGISTERED_GIT") {
      requireThat(repository.repository_ref === product_id, "REVIEW_PROJECT_REPOSITORY_INVALID", 400);
    } else {
      requireThat(repository.kind === "GITHUB_PULL_REQUEST" &&
        typeof repository.installation_id === "string" && typeof repository.repository_id === "string" &&
        githubId.test(repository.installation_id) && githubId.test(repository.repository_id) &&
        (repository.repository_url===undefined||isRegisteredGitHubRepositoryUrl(repository.repository_url))&&
        Array.isArray(repository.allowed_target_refs) && repository.allowed_target_refs.length >= 1 &&
        repository.allowed_target_refs.length <= 16 &&
        new Set(repository.allowed_target_refs).size === repository.allowed_target_refs.length &&
        repository.allowed_target_refs.every(target => typeof target === "string" && /^refs\/heads\/[^\s]+$/.test(target) && target.length <= 256),
      "REVIEW_PROJECT_REPOSITORY_INVALID", 400);
    }
    requireThat(githubPhaseResultBinding === undefined || repository.kind === "GITHUB_PULL_REQUEST" &&
      product_id === "evid-support" && /^[a-f0-9]{64}$/.test(githubPhaseResultBinding),
    "REVIEW_PROJECT_GITHUB_RESULT_BINDING_INVALID", 400);
    this.profile = frozen;
    const origin = repository.kind === "LOCAL_REGISTERED_GIT"
      ? { kind: repository.kind, repository_ref: repository.repository_ref }
      : { kind: repository.kind, installation_id: repository.installation_id, repository_id: repository.repository_id };
    this.scopeDigest = digest({ tenant_id, project_id, product_id, origin });
    this.profileDigest = digest(frozen);
  }

  /** 已验证的 Git 快照 → 任务身份。GitHub 来源须先由 App 读回真实 PR，不能直接带入 Webhook 声明。 */
  freezeTask(bundle: ReleaseBundle, source: ReviewTaskSource): ReviewTask {
    const { tenant_id, project_id, repository, comparison, business_pack, product_id } = this.profile;
    // 本机续查沿用既有入口。GitHub 续查须由可信启动器为同一份结果安装绑定，Runtime 还会核对当前修订租约。
    const phaseResult = bundle.phase_result_source;
    const resultAdmitted = !phaseResult || repository.kind === "LOCAL_REGISTERED_GIT" ||
      this.githubPhaseResultBinding === digest(phaseResult);
    requireThat(bundle.schema_version === 2 && bundle.product_binding?.product_id === product_id &&
      bundle.review_request && resultAdmitted &&
      bundle.catalog_commit === business_pack.knowledge.revision,
    "REGISTERED_REVIEW_BUNDLE_SCOPE_MISMATCH", 400);
    requireThat(source.kind === "LOCAL_REGISTERED_GIT" && repository.kind === "LOCAL_REGISTERED_GIT" &&
      source.repository_ref === repository.repository_ref ||
      source.kind === "GITHUB_PULL_REQUEST" && repository.kind === "GITHUB_PULL_REQUEST" &&
      source.installation_id === repository.installation_id && source.repository_id === repository.repository_id &&
      repository.allowed_target_refs.includes(source.target_ref), "REVIEW_PROJECT_SOURCE_MISMATCH", 403);
    // 业务包决定规则和工具范围，App 项目登记决定该包应用在哪个真实仓库。
    // 只有实际 source、部署登记和装配材料三者一致时才接受新绑定。
    const product=bundle.product_binding;
    if(product.schema_version===2||repository.kind==="GITHUB_PULL_REQUEST"&&repository.repository_url!==undefined) {
      requireThat(product.schema_version===2&&repository.kind==="GITHUB_PULL_REQUEST"&&
        product.repository_url===repository.repository_url&&
        product.github_repository.installation_id===repository.installation_id&&
        product.github_repository.repository_id===repository.repository_id,
        "REVIEW_PROJECT_GITHUB_PRODUCT_SOURCE_MISMATCH",403);
    }
    requireThat(comparison.basis !== "REGISTERED_BASELINE" || comparison.baseline_commit === bundle.baseline_sha,
      "REVIEW_PROJECT_BASELINE_MISMATCH", 409);
    const request = bundle.review_request;
    return parseReviewTask({
      schema_version: 2, mode: "ADVISORY_PLANNING", tenant_id, project_id, source,
      request: { id: request.request_id, revision: request.revision, sha256: digest(request) },
      comparison: { basis: comparison.basis, baseline: bundle.product_binding.baseline, candidate: bundle.product_binding.candidate },
      business_pack, bundle_sha256: digest(bundle),
    });
  }

  /** Runtime 使用已核验的 ReleaseBundle 重建绑定，拒绝改规则版本、源码、修订或项目身份。 */
  admit(bundle: ReleaseBundle, taskInput: unknown): ReviewTask {
    const task = parseReviewTask(taskInput);
    const expected = this.freezeTask(bundle, task.source);
    requireThat(digest(task) === digest(expected), "REVIEW_TASK_BINDING_MISMATCH", 409);
    return expected;
  }
}
