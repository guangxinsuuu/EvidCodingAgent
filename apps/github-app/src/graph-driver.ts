import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { GitHubAppError } from "./errors.js";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

export type GraphDriver = (runId: string, scopedToken: string, signal: AbortSignal) => Promise<void>;

/**
 * Worker 执行现有 Python 入口。子进程只收到回环 Runtime 和单 Run token 文件；
 * 模型配置、GitHub 私钥、安装令牌、数据库配置都在父进程或 Runtime 内。
 */
export function localGraphDriver(python: string, runtimeUrl: string, timeoutMs: number): GraphDriver {
  return async (runId, token, signal) => {
    const scratchRoot = join(root, "tmp");
    await mkdir(scratchRoot, { mode: 0o700, recursive: true });
    const scratch = await mkdtemp(join(scratchRoot, "github-graph-"));
    const tokenFile = join(scratch, "runtime.token");
    try {
      await writeFile(tokenFile, token, { mode: 0o600, flag: "wx" });
      await execute(python, ["-s", "-m", "verify_agent", "--runtime", runtimeUrl, "--run-id", runId,
        "--token-file", tokenFile, "--output", join(scratch, "graph.json")], { cwd: root, signal, timeout: timeoutMs,
        maxBuffer: 64 * 1024, env: { PATH: process.env["PATH"], LANG: "C.UTF-8",
          PYTHONPATH: join(root, "services", "verify-agent", "src") } });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === 2) {
        // WAITING_RUNTIME 或驱动失败由调用者重新读取权威投影分类。退出码不生成 Check 结论。
        return;
      }
      throw new GitHubAppError("GITHUB_GRAPH_INTERRUPTED", 503);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
}
