import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Json } from "@egap/verify-runtime/review-inputs";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import type { RepairResultReader } from "./repair-review-routes.js";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

/** 读取请求只携带批准 ID。固定 CLI 从登记的协议核对本次复验和原 QA 证据。 */
export async function loadGitHubRepairRecheckReader(filename: string, version: 1 | 2): Promise<RepairResultReader> {
  const config = resolve(root, filename), installed = await readPhasePrivateFile(config, 16_384);
  const settings: unknown = JSON.parse(installed.toString("utf8"));
  if (settings === null || typeof settings !== "object" || !("schema_version" in settings) || settings.schema_version !== version)
    throw new Error("GITHUB_RECHECK_READER_PROTOCOL_MISMATCH");
  const unchanged = async () => {
    if (!(await readPhasePrivateFile(config, 16_384)).equals(installed))
      throw new Error("GITHUB_RECHECK_READER_INSTALLATION_CHANGED");
  };
  return async signal => {
    await unchanged();
    // 限时、限量，只在私有 stdout 接收投影。子进程报错由 API 映射为固定错误码。
    const { stdout } = await execute(resolve(root, "tools/product-boundary/.venv/bin/python"),
      [resolve(root, "tools/platform-boundary/github_r6_recheck_readback.py"), "--config", config],
      { cwd: root, signal, timeout: 23_000, maxBuffer: 32_768, encoding: "utf8",
        env: { PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8",
          PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" } });
    await unchanged();
    return JSON.parse(stdout) as Json;
  };
}
