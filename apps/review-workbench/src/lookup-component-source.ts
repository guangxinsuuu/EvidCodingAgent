import {execFile} from "node:child_process";
import {join} from "node:path";
import {promisify} from "node:util";
import {digest,type Json} from "@egap/verify-runtime/review-inputs";
import {loadNativeReplayComparison} from "./native-replay-comparison-source.js";
import {PHASE_WORKER_ROOT as root} from "./phase-result-worker.js";

const execute=promisify(execFile);
export interface LookupSelector {lookup_plan_sha256:string; lookup_result_sha256:string; lookup_harness_commit:string}

/** 复用原 C1 安装与已关闭许可。Graph 调用的是重建程序，业务执行器及 Docker 不在这个端口的工具集合中。 */
export async function loadLookupComponentSource(file:string,parent:string,selector:LookupSelector) {
  if (![selector.lookup_plan_sha256,selector.lookup_result_sha256].every(v=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v)) ||
    typeof selector.lookup_harness_commit!=="string" || !/^[0-9a-f]{40}$/.test(selector.lookup_harness_commit))
    throw new Error("LOOKUP_COMPONENT_CONFIG_INVALID");
  const original=await loadNativeReplayComparison(file,parent), cfg=original.settings;
  if (!original.recheck || cfg.schema_version!==3) throw new Error("LOOKUP_COMPONENT_PARENT_CHANGED");
  const directory=join(root,"tools/platform-boundary"),reader=join(directory,"replay_lookup_readback.py");
  return {...original,dependencies:[...original.dependencies,reader,join(directory,"replay_lookup_component.py"),join(directory,"replay_lookup_lab.py"),join(directory,"lookup_trial_lifecycle.py")],
    async read(signal?:AbortSignal):Promise<Json> {
      await original.assertInstalled();
      const {stdout}=await execute(join(root,"tools/product-boundary/.venv/bin/python"),[reader,"--config",String(cfg.recheck_config_file),
        "--permit-reader-dsn-file",String(cfg.permit_reader_dsn_file),"--permit-id",String(cfg.permit_id),"--parent-sha256",parent,
        "--plan-sha256",selector.lookup_plan_sha256,"--result-sha256",selector.lookup_result_sha256,"--harness-commit",selector.lookup_harness_commit],
        {cwd:root,encoding:"utf8",env:{PATH:process.env.PATH,LANG:"en_US.UTF-8"},timeout:original.timeoutMs,maxBuffer:32768,signal});
      await original.assertInstalled();
      const packet=JSON.parse(stdout) as Json,{readback_sha256,...body}=packet;
      if (digest(body)!==readback_sha256 || body.status!=="LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED" || body.plan_sha256!==selector.lookup_plan_sha256 ||
        body.original_result_sha256!==selector.lookup_result_sha256 || body.parent_readback_sha256!==parent || body.repair_subject_sha256!==cfg.repair_subject_sha256)
        throw new Error("LOOKUP_COMPONENT_ORIGINAL_CHANGED");
      return packet;
    }};
}
