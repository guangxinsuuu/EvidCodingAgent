import {pathToFileURL} from "node:url";
import path from "node:path";
import {assertLocalDatabase} from "./config.js";
import {loadLocalPhasePlanReviewSource} from "./phase-plan-source.js";
import {PhasePlanReviewStore} from "./phase-plan-reviews.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {PHASE_WORKER_ROOT} from "./phase-result-worker.js";
import {ReviewStore} from "./store.js";
import {ReviewError} from "./types.js";

/** 原验收决定 → 重新核对 QA、版本与来源 → 一份只供后续准入使用的受限阶段交接。 */
export async function phasePlanAdmissionMain(argv=process.argv.slice(2)) {
  const historical=argv[0]==="--history";
  if(historical)argv=argv.slice(1);
  if(argv.length!==8||argv[0]!=="--review-config"||argv[2]!=="--workbench-dsn-file"||
    argv[4]!=="--review-id"||argv[6]!=="--expected-draft-digest")
    throw new ReviewError("PHASE_PLAN_ADMISSION_USAGE",400);
  const source=await loadLocalPhasePlanReviewSource(argv[1]!);
  const databaseUrl=(await readPhasePrivateFile(path.resolve(PHASE_WORKER_ROOT,argv[3]!),16_384)).toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const store=new ReviewStore(databaseUrl);
  try {
    const approvals=new PhasePlanReviewStore(store.pool);
    const result=historical ? await approvals.readApprovalHistory(source,argv[5]!,argv[7]!) :
      await approvals.verifyApprovalForAdmission(source,argv[5]!,argv[7]!);
    // 私有管道消费。调用方保存以 0600 创建的回执；命令不会启动模型或返回凭据。
    process.stdout.write(JSON.stringify(result)+"\n");
  } finally {await store.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  void phasePlanAdmissionMain().catch(error=>{
    const code=error instanceof Error&&/^PHASE_(PLAN|DRAFT)_[A-Z0-9_]+$/.test(error.message)
      ?error.message:"PHASE_PLAN_ADMISSION_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"SCOPED_PHASE_APPROVAL_UNAVAILABLE",code})+"\n");
    process.exitCode=1;
  });
}
