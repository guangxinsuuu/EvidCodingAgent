import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Json } from "@egap/verify-runtime/review-inputs";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";
import { loadReplayRepairComparison } from "./native-replay-recheck-source.js";

const execute = promisify(execFile);
const hash = /^[a-f0-9]{64}$/;

function record(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 按私有配置固定比较器。两种来源都重读原件，GitHub 还需要原批准与已关闭许可。 */
export async function loadNativeReplayComparison(filename: string, expectedDigest: string) {
  const bytes = await readPhasePrivateFile(filename, 16_384);
  const settings: unknown = JSON.parse(bytes.toString("utf8"));
  if (record(settings) && (settings.schema_version === 2 || settings.schema_version === 3) && hash.test(expectedDigest)) {
    const source = await loadReplayRepairComparison(filename, bytes, settings);
    return { ...source, async read(signal?: AbortSignal) {
      const result = await source.read(signal);
      if (result.readback_sha256 !== expectedDigest) throw new Error("NATIVE_REPLAY_COMPARISON_CHANGED");
      return result;
    } };
  }
  if (!record(settings) || settings.schema_version !== 1 || !record(settings.plan) ||
      !hash.test(String(settings.plan.bundle_digest)) || !hash.test(expectedDigest))
    throw new Error("NATIVE_REPLAY_COMPARISON_CONFIG_INVALID");
  const plan = settings.plan;
  const github = Object.hasOwn(settings, "github_execution_file");
  const reader = join(root, "tools/platform-boundary", github ? "github_r6_replay_comparison.py" : "saas_r6_plan_comparison.py");
  const dependencies = [reader, ...(github ? [join(root, "tools/platform-boundary/github_r6_guarded_replay.py")] : [])];
  const timeoutMs = github ? 24_000 : 12_000;
  const assertInstalled = async () => {
    if (!bytes.equals(await readPhasePrivateFile(filename, 16_384))) throw new Error("NATIVE_REPLAY_REVIEW_INSTALLATION_CHANGED");
  };

  return { settings, plan, github, recheck: false, dependencies, timeoutMs, assertInstalled,
    async read(signal?: AbortSignal) {
      await assertInstalled();
      const { stdout } = await execute(join(root, "tools/product-boundary/.venv/bin/python"), [reader, "--config", filename],
        { cwd: root, encoding: "utf8", maxBuffer: 32_768, timeout: timeoutMs, ...(signal ? { signal } : {}),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "en_US.UTF-8" } });
      await assertInstalled();
      const result: unknown = JSON.parse(stdout);
      if (!record(result) || result.readback_sha256 !== expectedDigest || result.run_id !== plan.run_id ||
          result.baseline_sha !== plan.baseline_sha || result.candidate_sha !== plan.candidate_sha ||
          github !== record(result.github_approval))
        throw new Error("NATIVE_REPLAY_COMPARISON_CHANGED");
      return result;
    } };
}
