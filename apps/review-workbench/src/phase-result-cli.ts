import {pathToFileURL} from "node:url";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {PHASE_WORKER_ROOT,runPhaseResultWorker} from "./phase-result-worker.js";

/** run 恢复相同启动身份，status 查询当前工作流，audit 复核历史 Run 账本与原件。 */
export async function phaseResultMain(argv=process.argv.slice(2)):Promise<void> {
  if(argv.length!==3||!["run","status","audit"].includes(argv[0]!)||argv[1]!=="--config")
    throw new Error("PHASE_WORKER_USAGE_RUN_STATUS_OR_AUDIT_CONFIG");
  // 固定 CLI/Graph 依赖的仓库根，启动位置不改变 Python 的相对路径解释。
  process.chdir(PHASE_WORKER_ROOT);
  const stop=new AbortController(),onStop=()=>stop.abort();
  process.once("SIGINT",onStop);process.once("SIGTERM",onStop);
  try {
    const input=await loadPhaseResultWorker(argv[2]!);
    const result=await runPhaseResultWorker(input,argv[0] as "run"|"status"|"audit",{signal:stop.signal});
    process.stdout.write(JSON.stringify(result)+"\n");
  } finally {process.off("SIGINT",onStop);process.off("SIGTERM",onStop);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  void phaseResultMain().catch(error=>{
    // 数据库/文件错误可能带 DSN、路径或正文；只发布自有固定错误码。
    const code=error instanceof Error&&/^(PHASE_WORKER_|PHASE_RESULT_|RUN_IDENTITY_|REVIEW_REQUEST_)[A-Z0-9_]+$/.test(error.message)
      ? error.message : "PHASE_WORKER_FAILED";
    process.stderr.write(JSON.stringify({status:"PHASE_RESULT_REVIEW_FAILED",code})+"\n");process.exitCode=1;
  });
}
