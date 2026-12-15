import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { nativeJobGapKind, parseNativeReplayEvidenceReviewInput } from "@egap/contracts";
import { digest, jobGapProfile, projectReplayJobGap, replayJobGapSubject, type Json } from "@egap/verify-runtime/review-inputs";
import { loadNativeReplayComparison } from "./native-replay-comparison-source.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";

const execute = promisify(execFile);
const reader = join(root,"tools/platform-boundary/github_r6_replay_job_gap.py");
const sha = (text:string) => createHash("sha256").update(text).digest("hex");
export interface GapSelector { side:"baseline"|"candidate"; case_label:"late_usage"|"post_claim_usage"; expected_witness_sha256:string }

/** 登记的是“对照中的一个缺项”。每次读取从父许可的原观察重新构造，不读取当前客服可变状态。 */
export async function loadNativeJobGapSource(filename:string,parentDigest:string,selector:GapSelector) {
  const original = await loadNativeReplayComparison(filename,parentDigest);
  const settings = original.settings;
  if (settings.schema_version !== 3 || !original.recheck || !["baseline","candidate"].includes(selector.side) ||
      !["late_usage","post_claim_usage"].includes(selector.case_label) || !/^[a-f0-9]{64}$/.test(selector.expected_witness_sha256))
    throw new Error("NATIVE_JOB_GAP_CONFIG_INVALID");
  return {...original,plan:{bundle_digest:parentDigest} as Json,dependencies:[...original.dependencies,reader],
    async read(signal?:AbortSignal):Promise<Json> {
      await original.assertInstalled();
      const {stdout} = await execute(join(root,"tools/product-boundary/.venv/bin/python"),[reader,"--config",String(settings.recheck_config_file),
        "--permit-reader-dsn-file",String(settings.permit_reader_dsn_file),"--permit-id",String(settings.permit_id),
        "--readback-sha256",parentDigest,"--side",selector.side,"--case",selector.case_label],{cwd:root,encoding:"utf8",
        env:{PATH:process.env.PATH,LANG:"en_US.UTF-8"},timeout:original.timeoutMs,maxBuffer:16_384,signal});
      await original.assertInstalled();
      const result = JSON.parse(stdout) as Json, {witness_sha256,...body}=result;
      if (witness_sha256!==selector.expected_witness_sha256 || digest(body)!==witness_sha256 || body.parent_readback_sha256!==parentDigest ||
          body.repair_subject_sha256!==original.plan.bundle_digest || body.case!==selector.case_label || body.side!==selector.side || body.permit_id!==settings.permit_id)
        throw new Error("NATIVE_JOB_GAP_ORIGINAL_CHANGED");
      return result;
    }};
}

/** 原件先绑定发布候选，观察目标另外绑定当前侧的工单和阶段，避免把基线等待误登记到候选覆盖栏。 */
export function buildJobGapTask(source:Json) {
  const tenant = "egap-local-native-replay", parent=String(source.run_id), candidate=String(source.candidate_sha);
  const witness=String(source.witness_sha256), ref="native-job-gap:"+witness, content=JSON.stringify(source), hash=sha(content);
  const target={tenant_id:tenant,historical_run_id:parent,experiment_id:String(source.experiment_id),accepted_binding_sha256:String(source.accepted_plan_binding_sha256),
    subject_sha256:replayJobGapSubject(source),evidence_sha256:witness};
  const item={item_id:"original-waiting-job",kind:nativeJobGapKind,target,required:true,
    acceptance_criteria:["分别确认上游回复字节、调用后的模型身份和出口的原始状态。","从已登记操作中选择下一项只读调查。"]};
  const spec=digest({target,candidate,item});
  const task=parseNativeReplayEvidenceReviewInput({schema_version:2,task_mode:"EVIDENCE_REVIEW",scope:"LOCAL_NATIVE_REPLAY_OBSERVATION",
    tenant_id:tenant,candidate_sha:candidate,historical_run_id:parent,request_id:"job-gap:"+spec,request_spec_revision:1,request_spec_sha256:spec,
    case_id:source.experiment_id,case_scope_revision:1,task_id:"investigate-job:"+target.subject_sha256,obligation_id:"R6:WAITING_FIRST_JOB",
    source_bundle_id:parent,source_bundle_sha256:source.parent_readback_sha256,goal:"调查原工单等待时能确认哪些模型事实，以及下一项可以读取的记录。",
    reviewed_policy:{policy_id:jobGapProfile,policy_version:"1",sha256:sha(jobGapProfile)},
    authorized_manifest:{manifest_id:ref,manifest_version:"1",sha256:witness},request_items:[item],materials:[{kind:nativeJobGapKind,material_ref:ref,
      title:"首个 Job 等待时的模型出口观察",content,sha256:hash,provenance:{...target,candidate_sha:candidate,source_ref:ref,source_sha256:hash}}]});
  if (!projectReplayJobGap(source,task)) throw new Error("NATIVE_JOB_GAP_BINDING_CHANGED");
  return task;
}
