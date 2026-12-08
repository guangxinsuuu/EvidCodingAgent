import { GitHubAppError } from "./errors.js";
import type { GitHubClient,GitHubRepositoryRegistration } from "./github.js";
import type { GitHubInbox } from "./inbox.js";
import type { GitHubReviewStore, ReviewScope } from "./review-store.js";

export interface IntakeProject {
  readonly scope: ReviewScope;
  readonly github: Pick<GitHubClient, "readPullRequest">&{
    verifyInstallation?():Promise<Pick<GitHubRepositoryRegistration,"installation_id"|"repository_id">>;
  };
}

/**
 * 只做可安全重放的 GET 与事务交接。短暂源故障由同一投递租约接管，
 * 安装权限不可用和永久身份异常显式阻塞，不用旧缓存启动审查。
 */
export async function refreshNextPullRequest(inbox: GitHubInbox, reviews: GitHubReviewStore,
  projects: ReadonlyMap<string, IntakeProject>): Promise<boolean> {
  const delivery = await inbox.claim(30_000, [...projects.keys()]);
  if (!delivery) return false;
  try {
    const project = projects.get(`${delivery.installation_id}:${delivery.repository_id}`);
    if (!project) throw new GitHubAppError("GITHUB_REVIEW_PROJECT_UNAVAILABLE", 403);
    const access=await reviews.installationAccess(delivery.installation_id,delivery.repository_id);
    if(access.blocked) {
      if(!project.github.verifyInstallation)throw new GitHubAppError("GITHUB_INSTALLATION_ACCESS_NOT_VERIFIED",403);
      const proof=await project.github.verifyInstallation();
      if(proof.installation_id!==delivery.installation_id||proof.repository_id!==delivery.repository_id)
        throw new GitHubAppError("GITHUB_INSTALLATION_ACCESS_NOT_VERIFIED",403);
    }
    const snapshot = await project.github.readPullRequest(delivery.pull_request);
    // 只有现场安装确认与 PR GET 均完成，同一代次也仍有效，才恢复新工作。
    await reviews.applyPullRequest(delivery, snapshot, project.scope,
      {generation:access.generation,restorationVerified:access.blocked});
  } catch (error) {
    if (!(error instanceof GitHubAppError)) throw error;
    if (error.code === "GITHUB_DELIVERY_LEASE_LOST" || error.code === "GITHUB_REQUEST_UNCONFIRMED" ||
        error.code === "GITHUB_RESPONSE_UNCONFIRMED" || error.code === "GITHUB_API_REJECTED") return true;
    await inbox.settle(delivery, "BLOCKED", error.code);
  }
  return true;
}
