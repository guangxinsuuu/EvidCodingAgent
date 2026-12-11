import { readPlanningConfirmation } from "./planning-confirmation.js";
import { readFile, writeFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Runtime } from "./runtime.js";
import { SimulatedSourceReader, SourceReaderSet } from "./source-authority.js";
import { createVerifyServer } from "./server.js";
import { requireThat, type Limits, type RuntimeConfig } from "./types.js";

/**
 * operator 私有启动配置 → acceptRun（固定包和预算）→ 回环 HTTP → Python graph。
 * 重启同一 config/run_id 只恢复身份，不重新分配预算。配置/ready 文件不进入 Git。
 */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  requireThat(argv.length === 2 && argv[0] === "--config", "USAGE_EXPECTED_CONFIG_FILE", 400);
  const path = argv[1]!;
  requireThat(((await stat(path)).mode & 0o077) === 0, "PRIVATE_CONFIG_MODE_REQUIRED", 400);
  const c = JSON.parse(await readFile(path, "utf8")) as {
    database_url: string; model: RuntimeConfig["model"]; prompt_path: string;
    bundle_path: string; run_id: string; planner_token: string; limits: Limits; port?: number; ready_path: string;
    source_reader_config?: string; source_reader_configs?: string[]; planning_confirmation_file?: string;
    review_planning_mode?: RuntimeConfig["reviewPlanningMode"];
    planning_prerequisite_reads?: RuntimeConfig["planningPrerequisiteReads"];
    registered_project?: RuntimeConfig["registeredProject"]; registered_task_path?: string;
  };
  requireThat(!(c.source_reader_config && c.source_reader_configs), "AMBIGUOUS_SOURCE_READER_CONFIG", 400);
  requireThat(Boolean(c.registered_project) === Boolean(c.registered_task_path), "REGISTERED_REVIEW_TASK_REQUIRED", 400);
  // 项目配置来自受信启动器。独立任务文件在 acceptRun 中重新绑定到实际材料。
  const registeredTask: unknown = c.registered_task_path ? JSON.parse(await readFile(c.registered_task_path, "utf8")) : undefined;
  const runtime = new Runtime({
    ...(c.registered_project ? { registeredProject: c.registered_project } : {}),
    ...(c.review_planning_mode !== undefined ? { reviewPlanningMode: c.review_planning_mode } : {}),
    ...(c.planning_prerequisite_reads !== undefined ? { planningPrerequisiteReads: c.planning_prerequisite_reads } : {}),
    ...(c.planning_confirmation_file ? { planningConfirmation: readPlanningConfirmation(c.planning_confirmation_file) } : {}), databaseUrl: c.database_url, model: c.model, plannerPrompt: await readFile(c.prompt_path, "utf8"),
    ...(c.source_reader_config ? { sourceReader: SimulatedSourceReader.fromFile(c.source_reader_config) } :
      c.source_reader_configs ? { sourceReader: SourceReaderSet.fromFiles(c.source_reader_configs) } : {}) });
  try {
    await runtime.store.migrate();
    await runtime.acceptRun(JSON.parse(await readFile(c.bundle_path, "utf8")), c.planner_token, c.limits, c.run_id, registeredTask);
    const app = createVerifyServer(runtime);
    const url = await app.listen({ host: "127.0.0.1", port: c.port ?? 0 });
    const scope = c.registered_project ? "ADVISORY_PLANNING" : "LOCAL_SYNTHETIC_PLANNING";
    await writeFile(c.ready_path, JSON.stringify({ runtime: url, run_id: c.run_id, scope, pid: process.pid }, null, 2), { mode: 0o600 });
    process.stdout.write(JSON.stringify({ status: "READY", runtime: url, run_id: c.run_id }) + "\n");
    let closing = false;
    const close = () => { if (closing) return; closing = true; void app.close().finally(() => runtime.close()); };
    process.once("SIGINT", close); process.once("SIGTERM", close);
  } catch (error) { await runtime.close(); throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { process.stderr.write("Verify Runtime startup failed; check private configuration and database.\n"); process.exitCode = 1; });
}
