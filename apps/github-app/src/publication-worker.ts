import { GitHubAppError } from "./errors.js";
import type { GitHubClient } from "./github.js";
import type { GitHubPublicationStore } from "./publication-store.js";
import { snapshotDigest } from "./review-store.js";

type CheckClient = Pick<GitHubClient, "readPullRequest" | "createAdvisoryCheck" | "findAdvisoryCheck">;

/** 远端结果未知只查原操作标识。重启、网络超时和回执不匹配都不重新 POST。 */
export async function publishNextAdvisory(store: GitHubPublicationStore,
  currentProfiles: ReadonlyMap<string, CheckClient>, byScope: ReadonlyMap<string, CheckClient>): Promise<boolean> {
  const publication = await store.claim([...currentProfiles.keys()], [...byScope.keys()]);
  if (!publication) return false;
  if (publication.state !== "QUEUED") {
    try {
      const checkId = await byScope.get(publication.scope_sha256)!.findAdvisoryCheck(publication.request);
      if (checkId) await store.settle(publication, "CONFIRMED", "CHECK_RECONCILED", checkId);
      else await store.settle(publication, "UNKNOWN", "CHECK_NOT_YET_OBSERVED");
    } catch {
      await store.settle(publication, "UNKNOWN", "CHECK_LOOKUP_UNAVAILABLE");
    }
    return true;
  }
  const client = currentProfiles.get(publication.profile_sha256)!;
  try {
    const live = await client.readPullRequest(publication.snapshot.pull_request);
    if (snapshotDigest(live) !== snapshotDigest(publication.snapshot)) {
      await store.settle(publication, "WITHDRAWN", "GITHUB_PR_SNAPSHOT_MOVED");
      return true;
    }
  } catch (error) {
    // 权限已丢失时阻止尚未发送的检查。暂时读不出当前版本时，租约接管者再次读原 PR。
    if (error instanceof GitHubAppError && error.code === "GITHUB_SOURCE_UNAVAILABLE")
      await store.settle(publication, "BLOCKED", error.code);
    return true;
  }
  if (!await store.beginDispatch(publication)) return true;
  try {
    const checkId = await client.createAdvisoryCheck(publication.request);
    await store.settle(publication, "CONFIRMED", "CHECK_CREATED", checkId);
  } catch {
    await store.settle(publication, "UNKNOWN", "CHECK_RECEIPT_UNCONFIRMED");
  }
  return true;
}
