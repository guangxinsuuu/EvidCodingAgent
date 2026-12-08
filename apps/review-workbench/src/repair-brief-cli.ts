import path from "node:path";
import {pathToFileURL} from "node:url";
import {loadPhaseResultWorker} from "./phase-result-config.js";
import {publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import {exportPhaseRepairBrief} from "./repair-brief.js";

/** 复用相同的私有 Worker 安装与准确许可。按草案内容寻址，重复导出沿用原件。 */
export async function repairBriefMain(argv=process.argv.slice(2)):Promise<void> {
  if(argv.length!==2||argv[0]!=="--config")throw new Error("REPAIR_BRIEF_USAGE_CONFIG");
  process.chdir(PHASE_WORKER_ROOT);
  const input=await loadPhaseResultWorker(argv[1]!);
  const brief=await exportPhaseRepairBrief(input);
  const output=path.join("artifacts/repair-briefs",brief.brief_digest,"brief.private.json");
  const filename=path.join(PHASE_WORKER_ROOT,output);
  const bytes=Buffer.from(JSON.stringify(brief,null,2)+"\n","utf8");
  await publishPrivateOnce(filename,bytes);
  if(!(await readPhasePrivateFile(filename,512_000)).equals(bytes))throw new Error("REPAIR_BRIEF_ORIGINAL_CONFLICT");
  process.stdout.write(JSON.stringify({status:"REPAIR_BRIEF_AWAITING_REVIEW",brief_ref:brief.brief_ref,
    requirement_ref:brief.finding.requirement_ref,output,repair_authorized:false,release_authorized:false})+"\n");
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  void repairBriefMain().catch(error=>{
    // 数据库或文件故障可能携带私有路径、连接信息或资料正文。
    const code=error instanceof Error&&/^REPAIR_BRIEF_[A-Z0-9_]+$/.test(error.message)?error.message:"REPAIR_BRIEF_FAILED";
    process.stderr.write(JSON.stringify({status:"REPAIR_BRIEF_NOT_EXPORTED",code})+"\n");
    process.exitCode=1;
  });
}
