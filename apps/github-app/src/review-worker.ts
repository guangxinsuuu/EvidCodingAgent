import { createHmac } from "node:crypto";
import type { Limits, Runtime } from "@egap/verify-runtime";
import { advisoryReport } from "./advisory-report.js";
import { GitHubAppError } from "./errors.js";
import type { GitHubClient } from "./github.js";
import type { GraphDriver } from "./graph-driver.js";
import type { GitHubReleaseAssembler } from "./review-assembly.js";
import { snapshotDigest, type GitHubReviewStore } from "./review-store.js";

export interface PlanningProject {
  readonly github: Pick<GitHubClient, "readPullRequest">;
  readonly assembler: GitHubReleaseAssembler;
  readonly runtime: Pick<Runtime, "acceptRun" | "reconcileProjection" | "cancel">;
  readonly graph: GraphDriver;
  readonly limits: Limits;
}

/**
 * 审查任务租约 → 复核当前 PR → 固定输入 → Runtime 原子准入 → 同一 LangGraph → Check outbox。
 * 重启复用 Run、任务和配额。Graph 返回后只以 Runtime 投影为准，停止或失效的旧任务不能发布。
 */
export async function planNextReview(reviews: GitHubReviewStore, projects: ReadonlyMap<string, PlanningProject>,
  tokenKey: Buffer, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const review = await reviews.claimReview([...projects.keys()]);
  if (!review) return false;
  const project = projects.get(review.profile_sha256);
  if (!project || project.assembler.scope.scope_sha256 !== review.scope_sha256)
    throw new GitHubAppError("GITHUB_REVIEW_PROJECT_SCOPE_MISMATCH", 409);
  const lease = new AbortController();
  const available = AbortSignal.any([signal, lease.signal]);
  let renewing: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (renewing || available.aborted) return;
    renewing = reviews.renewReview(review).then(valid => { if (!valid) lease.abort(); })
      .catch(() => lease.abort()).finally(() => { renewing = undefined; });
  }, 15_000);
  try {
    const current = await project.github.readPullRequest(review.snapshot.pull_request);
    if (snapshotDigest(current) !== snapshotDigest(review.snapshot)) {
      await reviews.settleReview(review, "BLOCKED", "GITHUB_PR_SNAPSHOT_MOVED");
      return true;
    }
    const inputs = review.inputs ?? await project.assembler.prepare(review, await reviews.predecessor(review));
    if (available.aborted || !await reviews.freezeInputs(review, inputs)) return true;
    // Run 主密钥按原身份导出以恢复预算与账本。Graph 额外获得当次租约，接管后旧凭据失效。
    const token = createHmac("sha256", tokenKey).update(`egap-github-run-v1:${review.scope_sha256}:${review.run_id}`).digest("base64url");
    await project.runtime.acceptRun(inputs.bundle, token, project.limits, review.run_id, inputs.task,review.lease_id);
    let projection = await project.runtime.reconcileProjection(review.run_id);
    if (projection["status"] === "ACTIVE" && !available.aborted) {
      await project.graph(review.run_id, `${token}.${review.lease_id}`, available);
      projection = await project.runtime.reconcileProjection(review.run_id);
    }
    if (available.aborted) return true;
    const status = projection["status"];
    if (status === "ACTIVE" || status === "CANCELLED") {
      await reviews.settleReview(review, status === "ACTIVE" ? "QUEUED" : "BLOCKED",
        status === "ACTIVE" ? "GITHUB_RUNTIME_PENDING" : "GITHUB_RUNTIME_CANCELLED");
    } else {
      const report = advisoryReport(review, inputs, projection);
      await reviews.completeReview(review, String(status), report);
    }
  } catch (error) {
    if (available.aborted) return true;
    const fault = asWorkFault(error);
    await reviews.settleReview(review, fault.retry ? "QUEUED" : "BLOCKED", fault.code);
  } finally {
    clearInterval(heartbeat);
    await renewing;
  }
  return true;
}

function asWorkFault(error: unknown): { code: string; retry: boolean } {
  if (error instanceof GitHubAppError) return { code: error.code, retry: error.statusCode >= 500 &&
    error.code !== "GITHUB_SOURCE_UNAVAILABLE" && error.code !== "GITHUB_PULL_REQUEST_IDENTITY_MISMATCH" };
  if (error !== null && typeof error === "object" && "code" in error && "statusCode" in error &&
      typeof error.code === "string" && /^[A-Z][A-Z0-9_]{2,100}$/.test(error.code) && typeof error.statusCode === "number") {
    return { code: error.code, retry: error.statusCode >= 500 };
  }
  return { code: "GITHUB_REVIEW_WORKER_UNCONFIRMED", retry: true };
}

/** 只取消调度账本精确确认登记过的原 Run。其在途模型请求继续按 Runtime 的身份对账。 */
export async function cancelSupersededReview(reviews: GitHubReviewStore,
  byScope: ReadonlyMap<string, Pick<Runtime, "cancel">>): Promise<boolean> {
  const review = await reviews.nextCancellation([...byScope.keys()]);
  if (!review) return false;
  const runtime = byScope.get(review.scope_sha256)!;
  const projection = await runtime.cancel(review.run_id);
  if (projection["run_id"] === review.run_id && ["CANCELLED", "STOPPED", "BLOCKED", "PLANNED"].includes(String(projection["status"])))
    await reviews.settleCancellation(review);
  return true;
}
