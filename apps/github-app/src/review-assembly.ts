import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseReviewRequest, type ReviewRequest, type ReviewTask } from "@egap/contracts";
import { digest, ProjectReviewAdmission, validateBundle, type ReleaseBundle, type RuntimeConfig } from "@egap/verify-runtime";
import { GitHubChangeIntents, type ChangeIntentStatus } from "./change-intent.js";
import { GitHubAppError } from "./errors.js";
import { initializeSource, pullRequestMergeBase, requireGitCommit, type ProductGitSource } from "./git-source.js";
import type {GitHubClient} from "./github.js";
import {snapshotDigest,type RegisteredPullRequestReview,type ReviewScope} from "./review-store.js";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

export type ReviewRequestTemplate = Pick<ReviewRequest, "goal" | "owner_ref" | "requirements" | "known_gaps">;

export interface FrozenReviewInputs {
  readonly bundle: ReleaseBundle;
  readonly task: ReviewTask;
  readonly change_intent?: ChangeIntentStatus;
}

export interface ReviewAssemblyOptions {
  readonly source: ProductGitSource;
  readonly admission: ProjectReviewAdmission;
  readonly request: ReviewRequestTemplate;
  readonly phasePlanning: boolean;
  readonly postReevaluationPlanning?: boolean;
  readonly allowDraftAdvisory?: boolean;
  readonly planningPrerequisiteReads?: RuntimeConfig["planningPrerequisiteReads"];
  readonly python: string;
  readonly scratchDirectory: string;
  readonly changeIntents?: unknown;
  readonly installedPlatformCommit?: string;
}

type GitHubRepositoryBinding={repository_url:string;installation_id:string;repository_id:string};

/**
 * 项目侧受信配置 + 已登记的 PR 快照 → Python ReleaseBundle → Runtime ReviewTask。
 * 一个任务使用自己的空 Git 工作区。Python 读取 commit/blob；候选不会进入控制平面工作树或执行环境。
 */
export class GitHubReleaseAssembler {
  readonly scope: ReviewScope;
  readonly #template: ReviewRequest;
  readonly #changeIntents?: GitHubChangeIntents;

  /** 独立复验使用项目注册身份。PR 请求模板与变更意图另有自己的准入指纹。 */
  get projectProfileSha256() { return this.options.admission.profileDigest; }

  /** App Worker 使用与调度身份相同的受信 Runtime 配置。 */
  get planningPrerequisiteReads() { return this.options.planningPrerequisiteReads; }

  constructor(private readonly options: ReviewAssemblyOptions) {
    const { source, admission, request, phasePlanning, postReevaluationPlanning, installedPlatformCommit, allowDraftAdvisory, planningPrerequisiteReads } = options;
    const repository = admission.profile.repository;
    if (repository.kind !== "GITHUB_PULL_REQUEST" || request.goal.trim() !== request.goal ||
        allowDraftAdvisory !== undefined && typeof allowDraftAdvisory !== "boolean" ||
        postReevaluationPlanning !== undefined && typeof postReevaluationPlanning !== "boolean" ||
        postReevaluationPlanning === true && (!repository.repository_url || admission.profile.product_id !== "evid-support" || !phasePlanning) ||
        planningPrerequisiteReads !== undefined && planningPrerequisiteReads !== "SINGLE_WINDOW_V1" ||
        repository.repository_url !== undefined && repository.repository_url !== source.repositoryUrl ||
        installedPlatformCommit !== undefined && (!repository.repository_url || !/^[a-f0-9]{40}$/.test(installedPlatformCommit) ||
          installedPlatformCommit === "0".repeat(40)))
      throw new GitHubAppError("GITHUB_ASSEMBLY_PROJECT_INVALID");
    // 借用共享请求协议验证部署模板。实际 PR 的身份和 Git 版本只在 prepare 时放入。
    this.#template = parseReviewRequest({ schema_version: 1, request_id: "template", revision: 1,
      requester_ref: `github-installation:${repository.installation_id}`, owner_ref: request.owner_ref,
      goal: request.goal, non_goals: [], requirements: request.requirements, known_gaps: request.known_gaps,
      baseline: { commit: "0".repeat(40), reason: "登记的比较基线", source_ref: source.repositoryUrl },
      candidate: { commit: "0".repeat(40), source_ref: source.repositoryUrl }, predecessor_run_id: null });
    if (options.changeIntents !== undefined)
      this.#changeIntents = new GitHubChangeIntents(options.changeIntents, repository, this.#template);
    // 配置目录本身属于受信安装修订。同 SHA 的意图更新在下一次有效 PR 观察中会登记新 Run。
    // 草稿开关参与调度身份。关闭后，新配置无法领取旧草稿的派发，只能按原操作对账。
    const draftPolicy = allowDraftAdvisory ? {allow_draft_advisory:true as const} : {};
    this.scope = Object.freeze({ scope_sha256: admission.scopeDigest, target_refs: repository.allowed_target_refs, ...draftPolicy,
      profile_sha256: digest({ profile: admission.profileDigest, request: this.#template, phasePlanning,
        ...draftPolicy,
        ...(postReevaluationPlanning ? { post_reevaluation_planning: true } : {}),
        ...(planningPrerequisiteReads ? { planning_prerequisite_reads: planningPrerequisiteReads } : {}),
        ...(installedPlatformCommit ? { installed_platform_commit: installedPlatformCommit } : {}),
        ...(this.#changeIntents ? { change_intents: this.#changeIntents.catalogDigest } : {}) }) });
  }

  /** 同仓库 Draft 只按显式咨询设置或原生证据预览装配；QA 准入另查 PR 就绪状态。 */
  async prepare(review: Pick<RegisteredPullRequestReview,"revision"|"scope_sha256"|"profile_sha256"|"snapshot">,
    predecessorRunId: string | null, purpose?: "GITHUB_NATIVE_EVIDENCE_PREVIEW"): Promise<FrozenReviewInputs> {
    const { source, admission, phasePlanning, postReevaluationPlanning, python, scratchDirectory, installedPlatformCommit } = this.options;
    const registered = admission.profile.repository;
    const { snapshot } = review;
    if (registered.kind !== "GITHUB_PULL_REQUEST" || review.scope_sha256 !== this.scope.scope_sha256 ||
        review.profile_sha256 !== this.scope.profile_sha256 || registered.installation_id !== snapshot.installation_id ||
        registered.repository_id !== snapshot.repository_id || !registered.allowed_target_refs.includes(snapshot.target_ref) ||
        snapshot.state !== "open" || (snapshot.draft && purpose !== "GITHUB_NATIVE_EVIDENCE_PREVIEW" && !this.scope.allow_draft_advisory) ||
        snapshot.source_repository_id !== snapshot.repository_id) {
      throw new GitHubAppError("GITHUB_REVIEW_SNAPSHOT_NOT_ADMISSIBLE", 409);
    }
    const privateDirectory = await mkdtemp(join(scratchDirectory, "review-"));
    try {
      const gitDirectory = join(privateDirectory, "product");
      await mkdir(gitDirectory, { mode: 0o700 });
      await initializeSource(gitDirectory, source.repositoryUrl);
      const comparison = admission.profile.comparison;
      const commits = [snapshot.candidate_sha, snapshot.target_sha];
      if (comparison.basis === "REGISTERED_BASELINE") commits.push(comparison.baseline_commit);
      await source.fetchCommits(gitDirectory, commits);
      for (const commit of new Set(commits)) await requireGitCommit(gitDirectory, commit);
      const baseline = comparison.basis === "REGISTERED_BASELINE" ? comparison.baseline_commit :
        await pullRequestMergeBase(gitDirectory, snapshot.target_sha, snapshot.candidate_sha);
      const change = this.#changeIntents?.resolve(snapshot, baseline);
      const request = parseReviewRequest({ ...this.#template, ...change?.request,
        request_id: `github:${snapshot.installation_id}:${snapshot.repository_id}:${snapshot.pull_request}`,
        revision: review.revision, predecessor_run_id: predecessorRunId,
        baseline: { ...this.#template.baseline, commit: baseline, reason: comparison.basis },
        candidate: { ...this.#template.candidate, commit: snapshot.candidate_sha },
      });
      const requestFile = join(privateDirectory, "request.json");
      const bundleFile = join(privateDirectory, "bundle.json");
      await writeFile(requestFile, JSON.stringify(request), { mode: 0o600, flag: "wx" });
      // 注册了实际仓库的 App 始终把真实 URL 与数字身份交给 Python。候选 PR 不能
      // 从内容选择 pack 或更换来源。兼容旧配置只使用产品登记的静态 URL。
      const githubBinding=registered.repository_url ? {repository_url:registered.repository_url,
        installation_id:registered.installation_id,repository_id:registered.repository_id} : undefined;
      // 项目选择是否登记重放能力，当前 PR 的 R6 要求决定这次任务是否需要它。
      const replayPlanning = postReevaluationPlanning === true && request.requirements.some(row => row.id === "R6");
      await assembleBundle(python, requestFile, bundleFile, gitDirectory, admission.profile.product_id,
        admission.profile.business_pack.knowledge, { phasePlanning, replayPlanning }, githubBinding, installedPlatformCommit);
      if ((await stat(bundleFile)).size > 2 * 1024 * 1024) throw new GitHubAppError("GITHUB_BUNDLE_TOO_LARGE", 409);
      const bundle = validateBundle(JSON.parse(await readFile(bundleFile, "utf8")), purpose);
      if (bundle.baseline_sha !== baseline || bundle.candidate_sha !== snapshot.candidate_sha ||
          digest(bundle.review_request) !== digest(request) ||
          installedPlatformCommit !== undefined && bundle.product_binding?.egap_commit !== installedPlatformCommit)
        throw new GitHubAppError("GITHUB_ASSEMBLY_IDENTITY_MISMATCH", 409);
      const task = admission.freezeTask(bundle, { kind: "GITHUB_PULL_REQUEST", installation_id: snapshot.installation_id,
        repository_id: snapshot.repository_id, pull_request: snapshot.pull_request,
        target_ref: snapshot.target_ref, target_commit: snapshot.target_sha });
      return { bundle, task, ...(change ? { change_intent: change.status } : {}) };
    } finally {
      // 任务和原件在数据库按身份保存。仅移除本次 mkdtemp 创建的对象库与装配中间件。
      await rm(privateDirectory, { recursive: true, force: true });
    }
  }
}

/**
 * 运维预览 → App 的两次 PR 读 → 常规装配。只有前后快照相同才返回比较对象与业务包身份。
 * 预览不登记 Run 或消耗模型预算。输出没有 diff 或业务材料正文，不能充作验收证据。
 */
export async function previewPullRequest(assembler:GitHubReleaseAssembler,github:Pick<GitHubClient,"readPullRequest">,pullRequest:number) {
  const snapshot=await github.readPullRequest(pullRequest);
  const {scope_sha256,profile_sha256}=assembler.scope;
  const {bundle,task,change_intent}=await assembler.prepare({revision:1,scope_sha256,profile_sha256,snapshot},null);
  if(snapshotDigest(snapshot)!==snapshotDigest(await github.readPullRequest(pullRequest)))
    throw new GitHubAppError("GITHUB_PREVIEW_PULL_REQUEST_CHANGED",409);
  return {status:"GITHUB_PR_INPUTS_PREVIEWED",source:task.source,comparison:task.comparison,
    business_pack:task.business_pack,change_intent:change_intent??"NO_INTENT_CATALOG",
    changed_files:bundle.changes.length,requirement_refs:bundle.requirement_refs,gap_count:bundle.gaps.length,
    business_verification:"NOT_RUN",advisory_check_published:false,release_authorized:false} as const;
}

async function assembleBundle(python: string, requestFile: string, bundleFile: string, sourceDirectory: string,
  productId: string, knowledge: { revision: string; sha256: string }, planning: { phasePlanning: boolean; replayPlanning: boolean },
  githubBinding?: GitHubRepositoryBinding, installedPlatformCommit?: string): Promise<void> {
  try {
    // 子进程用已冻结的知识包摘要核对安装文件。旧目录 commit 仍是来源标识，
    // 但 App 部署无需获取它的 Git 对象。候选和基线始终来自独立的临时对象库。
    await execute(python, ["-Es", "-m", "tools.registry.release_assembler", "--review-request", requestFile,
      "--output", bundleFile, "--candidate-root", sourceDirectory, "--product-id", productId,
      "--catalog-commit", knowledge.revision, "--installed-knowledge-digest", knowledge.sha256,
      "--input-provenance", "REGISTERED_EXTERNAL_PRODUCT",
      ...(githubBinding ? ["--github-repository",JSON.stringify(githubBinding)] : []),
      ...(installedPlatformCommit ? ["--installed-platform-commit", installedPlatformCommit] : []),
      ...(planning.phasePlanning ? ["--phase-planning"] : []),
      ...(planning.replayPlanning ? ["--post-reevaluation-planning"] : [])], { cwd: root, timeout: 65_000, maxBuffer: 32_768,
      env: { PATH: process.env["PATH"], LANG: "C.UTF-8" } });
  } catch (error) {
    const output = typeof error === "object" && error !== null && "stdout" in error ? error.stdout : undefined;
    // 只从既有 CLI 的稳定机器回执取错误码。路径、源码、stderr 抛栈等留在隔离进程。
    const rejection = typeof output === "string" && /^\{"status": "REJECTED", "error_code": "([A-Z0-9_]{1,100})"\}\s*$/.exec(output);
    throw new GitHubAppError(rejection ? rejection[1]! : "GITHUB_RELEASE_ASSEMBLY_FAILED", 422);
  }
}
