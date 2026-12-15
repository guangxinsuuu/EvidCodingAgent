import { nativeJobGapKind, type NativeReplayEvidenceReviewInput, type ReplayJobGapAssessment } from "@egap/contracts";
import { digest, type Json } from "../types.js";

export const jobGapScope = "SEALED_JOB_GAP_AT_ORIGINAL_OBSERVATION";
export const jobGapProfile = "SEALED_R6_WAITING_JOB_INVESTIGATION_V1";
export const jobGapPrompt = `Investigate one waiting job at the recorded observation time. READ the registered original. Determine separately whether upstream response bytes were captured, whether the post-call model identity was observed, and whether the model outlet confirmed the operation. HTTP 200 alone does not settle an UNKNOWN operation. A missing outlet is unobserved. If an outlet operation is bound, the next useful read is the original job and gateway state; otherwise read the registered model outlet. Cite the current MCP receipt and provide the requested diagnostic facts. The paired business verdict, coverage and release authority remain with the original review. Never reissue a model or business request.`;
const sha = /^[a-f0-9]{64}$/, git = /^[a-f0-9]{40}$/, uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const is = (v:unknown, p:RegExp) => typeof v === "string" && p.test(v);
const object = (v:unknown):v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v:Json, fields:string[]) => Object.keys(v).length === fields.length && fields.every(key=>Object.hasOwn(v,key));
const statuses = ["DISPATCHED","UNKNOWN","COMPLETE","REJECTED"];
const identities = ["MATCHED","DIFFERENT","UNOBSERVED"];

/** 来源安装和 Runtime 分别计算同一缺项的归属。版本间对照固定 C1，具体观察还固定 B 或 C1 的那一侧。 */
export function replayJobGapSubject(source:Json):string {
  return digest([source.parent_readback_sha256,source.side,source.case,source.experiment_id,source.version_sha,source.job_ref,source.stage]);
}

/** 来自专用 MCP 的原件必须逐项绑定已关闭许可和工单。模型仅收到可陈述的状态，不收到客服正文或当作答案的评分表。 */
export function projectReplayJobGap(source:Json, bundle:NativeReplayEvidenceReviewInput):Json | undefined {
  const {witness_sha256, ...body} = source;
  const material = bundle.materials[0]!, target = material.provenance;
  if (!keys(body,["schema_version","scope","run_id","permit_id","parent_readback_sha256","repair_subject_sha256","side","case","baseline_sha",
    "candidate_sha","accepted_plan_binding_sha256","experiment_id","version_sha","gap_ref","stage","attempts","admission_receipt_sha256",
    "observation_receipt_sha256","job_ref","observed_at","case_scope_sha256","job_state","wait_status","model_outlet","model_record_http_status",
    "paired_verdict","coverage_updated","release_authorized"]) || body.schema_version !== 1 || body.scope !== jobGapScope ||
    material.kind !== nativeJobGapKind || bundle.request_items[0]?.kind !== nativeJobGapKind || bundle.reviewed_policy.policy_id !== jobGapProfile ||
    bundle.obligation_id !== "R6:WAITING_FIRST_JOB" || !is(witness_sha256,sha) || digest(body) !== witness_sha256 ||
    target.evidence_sha256 !== witness_sha256 || bundle.authorized_manifest.sha256 !== witness_sha256 ||
    ![body.parent_readback_sha256,body.repair_subject_sha256,body.case_scope_sha256,body.accepted_plan_binding_sha256,
      body.admission_receipt_sha256,body.observation_receipt_sha256].every(x=>is(x,sha)) ||
    bundle.source_bundle_sha256 !== body.parent_readback_sha256 || target.accepted_binding_sha256 !== body.accepted_plan_binding_sha256 ||
    !is(body.run_id,uuid) || body.run_id !== target.historical_run_id || !is(body.permit_id,uuid) ||
    !is(body.baseline_sha,git) || !is(body.candidate_sha,git) || body.candidate_sha === body.baseline_sha || body.candidate_sha !== bundle.candidate_sha ||
    !["baseline","candidate"].includes(String(body.side)) || !["late_usage","post_claim_usage"].includes(String(body.case)) ||
    body.version_sha !== (body.side === "baseline" ? body.baseline_sha : body.candidate_sha) || body.gap_ref !== body.case+"."+body.side ||
    body.experiment_id !== target.experiment_id || body.stage !== "observe.j1" || !Number.isInteger(body.attempts) || Number(body.attempts)<1 || Number(body.attempts)>3 ||
    !is(body.job_ref,/^job:[a-f0-9]{64}$/) || target.subject_sha256 !== replayJobGapSubject(source) ||
    !is(body.observed_at,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/) || !Number.isFinite(Date.parse(String(body.observed_at))) ||
    !["PROCESSING","QUEUED","PENDING","ACCEPTED"].includes(String(body.job_state)) || body.wait_status !== "WAITING" ||
    !["INCONCLUSIVE","COUNTEREXAMPLE"].includes(String(body.paired_verdict)) || body.coverage_updated !== false || body.release_authorized !== false) return;
  const outlet = body.model_outlet, http = body.model_record_http_status;
  if (http !== null && !(Number.isInteger(http) && Number(http)>=100 && Number(http)<=599)) return;
  if (outlet === null) { if (http === 200) return; }
  else if (!object(outlet) || http !== 200 || !keys(outlet,["state","upstream_http_status","request_sha256","response_sha256","before_identity","after_identity","recorded_transport_error"]) ||
    !statuses.includes(String(outlet.state)) || !is(outlet.request_sha256,sha) || (outlet.response_sha256 !== null && !is(outlet.response_sha256,sha)) ||
    !identities.includes(String(outlet.before_identity)) || !identities.includes(String(outlet.after_identity)) ||
    (outlet.recorded_transport_error !== null && outlet.recorded_transport_error !== "NAME_RESOLUTION" && outlet.recorded_transport_error !== "OTHER_RECORDED") ||
    !(outlet.upstream_http_status === null || Number.isInteger(outlet.upstream_http_status) && Number(outlet.upstream_http_status)>=100 && Number(outlet.upstream_http_status)<=599) ||
    (outlet.state === "COMPLETE" && !(outlet.upstream_http_status === 200 && outlet.response_sha256 && outlet.before_identity === "MATCHED" && outlet.after_identity === "MATCHED"))) return;
  return {scope:jobGapScope,side:body.side,case:body.case,stage:body.stage,job_ref:body.job_ref,observed_at:body.observed_at,
    job_state:body.job_state,original_outlet:outlet === null ? null : {state:outlet.state,upstream_http_status:outlet.upstream_http_status,
      response_bytes_captured:outlet.response_sha256!==null,before_identity:outlet.before_identity,after_identity:outlet.after_identity,
      recorded_transport_error:outlet.recorded_transport_error},original_pair_verdict:body.paired_verdict,evidence_sha256:witness_sha256};
}

/** 独立核对模型关于单次操作的四个判断。收到回复、业务已交付及模型身份通过分别裁决。 */
export function jobGapAssessment(facts:Json):ReplayJobGapAssessment {
  const outlet = facts.original_outlet as Json | null;
  return {reply_bytes:outlet?.response_bytes_captured ? "RECORDED" : "UNOBSERVED",
    after_identity:(outlet?.after_identity ?? "UNOBSERVED") as ReplayJobGapAssessment["after_identity"],
    model_result:!outlet ? "UNOBSERVED" : outlet.state === "COMPLETE" ? "CONFIRMED" : outlet.state === "REJECTED" ? "REJECTED" : "UNCONFIRMED",
    next_read:outlet ? "ORIGINAL_JOB_AND_GATEWAY" : "REGISTERED_MODEL_OUTLET"};
}

export function jobGapIssues(facts:Json, proposed:ReplayJobGapAssessment | undefined):Json[] {
  const root = "/payload/replay_job_gap_assessment";
  if (!proposed) return [{path:root,expected_type:"object"}];
  return Object.entries(jobGapAssessment(facts)).flatMap(([key,observed])=>{
    const actual=proposed[key as keyof ReplayJobGapAssessment];
    return actual === observed ? [] : [{path:root+"/"+key,observed,proposed:actual}];
  });
}

export function jobGapSummary(facts:Json):string {
  const assessment=jobGapAssessment(facts);
  const state={UNCONFIRMED:"执行结果仍未确认",CONFIRMED:"执行结果已确认",REJECTED:"请求已被拒绝",UNOBSERVED:"尚无绑定的出口记录"};
  const identity={MATCHED:"已匹配",DIFFERENT:"与登记值不同",UNOBSERVED:"缺少观察"};
  return `${facts.observed_at} 的 ${facts.side === "baseline" ? "基线" : "候选"}工单状态为 ${facts.job_state}。`+
    `${assessment.reply_bytes === "RECORDED" ? "出口保存了上游回复字节" : "缺少已核验的上游回复字节"}，调用后模型身份${identity[assessment.after_identity]}，${state[assessment.model_result]}。`+
    (assessment.next_read === "ORIGINAL_JOB_AND_GATEWAY" ? "下一项调查可读取原 Job 和 Gateway 记录。" : "下一项调查可查询已登记的模型出口操作。");
}
