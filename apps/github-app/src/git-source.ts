import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GitHubAppError } from "./errors.js";

const execute = promisify(execFile);
const commitId = /^[0-9a-f]{40}$/;
const githubUrl = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\.git$/;
const gitEnvironment = {
  PATH: process.env["PATH"], LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
};

export interface ProductGitSource {
  readonly repositoryUrl: string;
  fetchCommits(directory: string, commits: readonly string[]): Promise<void>;
}

async function git(directory: string, args: string[], credentials?: Record<string, string>): Promise<string> {
  try {
    const command = ["--no-replace-objects", "-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false", "-c", "credential.helper=", ...args];
    const { stdout } = await execute("git", command, { cwd: directory, timeout: 65_000, maxBuffer: 512 * 1024,
      env: { ...gitEnvironment, ...credentials } });
    return stdout.trim();
  } catch {
    // 子进程错误可带环境或远端输出。应用层只登记稳定失败码。
    throw new GitHubAppError("GITHUB_GIT_OBJECTS_UNAVAILABLE", 502);
  }
}

/** 在本次任务独占的空目录安装 Git 对象库，不 checkout 候选。 */
export async function initializeSource(directory: string, repositoryUrl: string): Promise<void> {
  if (!githubUrl.test(repositoryUrl))
    throw new GitHubAppError("GITHUB_PRODUCT_URL_INVALID");
  await git(directory, ["init", "--quiet", "--template=", "--object-format=sha1"]);
  await git(directory, ["config", "remote.origin.url", repositoryUrl]);
}

/**
 * GitHubClient 仅把仓库受限的 Contents-read token 交给这次 fetch。
 * 令牌仅在 Git 子进程环境中，URL、argv 和本地配置均只含仓库地址。禁止重定向、子模块和 hooks。
 */
export async function fetchGitHubObjects(directory: string, repositoryUrl: string, commits: readonly string[],
  token: string): Promise<void> {
  if (!githubUrl.test(repositoryUrl) ||
      commits.length < 1 || commits.length > 3 || commits.some(commit => !commitId.test(commit))) {
    throw new GitHubAppError("GITHUB_INVALID_FETCH_SCOPE");
  }
  const authorization = "Basic " + Buffer.from("x-access-token:" + token).toString("base64");
  await git(directory, ["-c", "protocol.https.allow=always", "-c", "http.followRedirects=false", "fetch",
    "--quiet", "--no-tags", "--no-recurse-submodules", "--no-auto-maintenance", "--", repositoryUrl,
    ...new Set(commits)], {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${repositoryUrl}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
  });
}

/** 精确 SHA 必须指向 commit 对象。tag 及缺失对象不能作为 B/C。 */
export async function requireGitCommit(directory: string, commit: string): Promise<void> {
  if (!commitId.test(commit) || await git(directory, ["cat-file", "-t", commit]) !== "commit")
    throw new GitHubAppError("GITHUB_GIT_COMMIT_MISMATCH", 409);
}

/** 使用 Git 对象求唯一 merge-base，受信目标提交与 B 可以不同。 */
export async function pullRequestMergeBase(directory: string, target: string, candidate: string): Promise<string> {
  if (!commitId.test(target) || !commitId.test(candidate)) throw new GitHubAppError("GITHUB_GIT_COMMIT_MISMATCH", 409);
  const baseline = await git(directory, ["merge-base", "--all", target, candidate]);
  if (!commitId.test(baseline)) throw new GitHubAppError("GITHUB_MERGE_BASE_AMBIGUOUS", 409);
  return baseline;
}
