import { isAbsolute, resolve } from "node:path";
import {checkedNativeResponse, exactNativeReads, readGraphSnapshot, type GraphSnapshot} from "./native-replay-graph-reader.js";
import { evidenceReviewDigest, parseNativeReplayEvidenceReviewInput } from "@egap/contracts";
import { confirmedCaseDisagreements, projectNativeReplayEvidence, replayCaseScope, type Json } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";
import { loadNativeReplayComparison } from "./native-replay-comparison-source.js";
import {loadJobGapReviewSource, type JobGapReviewSource} from "./native-replay-job-gap-review.js";
import {loadJobFollowupReviewSource,type ServiceReviewSource} from "./native-job-followup-review.js";
import {loadLookupReviewSource,type LookupReviewSource} from "./lookup-component-review.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const person = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
function requireThat(ok: unknown, code = "NATIVE_REPLAY_REVIEW_ORIGINALS_CHANGED"): asserts ok {
  if (!ok) throw new Error(code);
}

interface ReviewIdentity { run_id: string; readback_sha256: string }

/** 比对独立重建的原件和真正被子 Run 读取的材料，返回不含客户记录、原文或令牌的审查视图。 */
export function projectNativeReplayReview(original: Json, graph: GraphSnapshot, identity: ReviewIdentity) {
  const { run } = graph;
  const bundle = parseNativeReplayEvidenceReviewInput(run.bundle);
  const { state } = run;
  const material = bundle.materials[0]!;
  requireThat(state.run_id === identity.run_id && original.readback_sha256 === identity.readback_sha256 &&
    evidenceReviewDigest(bundle) === run.bundle_digest &&
    evidenceReviewDigest(JSON.parse(material.content)) === evidenceReviewDigest(original));
  const facts = projectNativeReplayEvidence(original, bundle);
  requireThat(facts);
  const sides = original.sides as Record<"baseline" | "candidate", Json>;
  const subject = (row: Json) => ({ commit: String(row.commit), tree: String(row.tree), trial_id: String(row.trial_id),
    originals_sha256: String(row.originals_sha256) });
  const observations = facts.observations as Record<"baseline" | "candidate", Json[]>;
  const forecast = facts.forecast_matched;
  const casewise = facts.scope === replayCaseScope;
  const pairedCases = observations.baseline.map((old, index) => {
    const current = observations.candidate[index]!;
    const stages = (row: Json) => ({ before_reevaluation: row.before_reevaluation as boolean | null,
      after_reevaluation: row.after_reevaluation as boolean | null,
      ...(casewise ? {early_job_role:row.early_job_role,observed_job_role:row.observed_job_role,gaps:row.gaps} : {}) });
    return { case: String(old.case), baseline: stages(old), candidate: stages(current),
      ...(casewise ? {verdict:(facts.case_verdicts as Json)[String(old.case)]} : {}) };
  });

  const confirmed = checkedNativeResponse(graph,bundle,identity.run_id,"MCP_NATIVE_REPLAY_RESULT");
  let graphReview: { status: "NOT_PROPOSED"; qa_acceptance: "NOT_EVALUATED"; stop_reason?: "NO_PROGRESS_LIMIT" | "DISCOVERY_BUDGET_EXHAUSTED" } |
    { status: "MATERIAL_SCOPE_MISMATCH"; qa_acceptance: "NOT_EVALUATED"; reported_disposition: "PROVIDED" | "PARTIAL";
      expected_disposition: "PROVIDED" | "PARTIAL"; response_sha256: string; mcp_read_ref: string } |
    { status: "PROPOSED"; qa_acceptance: "NOT_EVALUATED"; disposition: "PROVIDED" | "PARTIAL"; response_sha256: string; mcp_read_ref: string }
    = { status: "NOT_PROPOSED", qa_acceptance: "NOT_EVALUATED" };
  if (state.status === "STOPPED" && (state.stop_reason === "NO_PROGRESS_LIMIT" || state.stop_reason === "DISCOVERY_BUDGET_EXHAUSTED"))
    graphReview.stop_reason=state.stop_reason;
  if (confirmed) {
    const {row,disposition,ref,response_sha256}=confirmed;
    const required = facts.required_gap_refs;
    graphReview = { status: "PROPOSED", qa_acceptance: "NOT_EVALUATED", disposition,
      response_sha256, mcp_read_ref: ref };
    if (casewise) {
      requireThat(Array.isArray(required) && Array.isArray(row.remaining_gaps));
      const expected = required.length ? "PARTIAL" : "PROVIDED";
      // 历史 Gate 若接受了凭空增加的缺项，继续展示原始响应和回执，同时阻止下游据此派发修复。
      if (row.validated_disposition !== expected || evidenceReviewDigest([...row.remaining_gaps].sort()) !== evidenceReviewDigest([...required].sort()))
        graphReview = {status:"MATERIAL_SCOPE_MISMATCH",qa_acceptance:"NOT_EVALUATED",reported_disposition:disposition,
          expected_disposition:expected,response_sha256,mcp_read_ref:ref};
    }
  }

  const execution = facts.executed_by_this_plan === true ?
    { origin: record(facts.repair_recheck) ? "SEALED_REPAIR_RECHECK" as const : "THIS_PLAN" as const, permit_id: String(facts.execution_permit_id),
      permit_binding_sha256: String(facts.execution_permit_binding_sha256),
      ...(record(facts.repair_recheck) ? { repair_recheck: facts.repair_recheck } : {}),
      ...(record(facts.github_approval) ? { github_approval: facts.github_approval } : {}) } :
    { origin: "PREEXISTING_TRIALS" as const };

  return { ...identity, parent_run_id: bundle.historical_run_id, requirement_ref: "R6",
    plan_binding_sha256: material.provenance.accepted_binding_sha256, execution,
    baseline: subject(sides.baseline), candidate: subject(sides.candidate), cases: pairedCases,
    forecast_matched: record(forecast) ? { baseline: forecast.baseline === true, candidate: forecast.candidate === true } : null,
    ...(casewise ? {required_gap_refs:facts.required_gap_refs,final_model_disagreements:state.status === "STOPPED" &&
      exactNativeReads(graph,bundle,"MCP_NATIVE_REPLAY_RESULT").length === 1 ?
        confirmedCaseDisagreements(facts,state.latest_feedback) : []} : {}),
    scoped_counterexample: facts.scoped_counterexample === true, graph: graphReview,
    final_eligible: false, release_authorized: false } as const;
}

export interface NativeReplayReviewSource extends ReviewIdentity {
  tenant_id: string;
  reviewer_actor_id: string;
  jobGaps?: ReadonlyMap<string, JobGapReviewSource>;
  jobFollowups?:ReadonlyMap<string,ServiceReviewSource>;
  lookupComponent?:LookupReviewSource;
  readCurrent(): Promise<ReturnType<typeof projectNativeReplayReview>>;
}

export interface NativeReplayReviewHandoff {
  result: Json;
  parent_bundle_sha256: string;
  review_bundle_sha256: string;
  review: ReturnType<typeof projectNativeReplayReview>;
}

/** main 的受信安装 → 原生 Python 比较器 → Graph 账本 → QA 路由。浏览器仅传已登记 Run ID。 */
export async function loadNativeReplayReviewSource(filename: string) {
  const installedPath = resolve(root, filename);
  const installed = await readPhasePrivateFile(installedPath, 16_384);
  const value: unknown = JSON.parse(installed.toString("utf8"));
  requireThat(record(value),"NATIVE_REPLAY_REVIEW_CONFIG_INVALID");
  const lookup=value.schema_version===5,services=value.schema_version===4 || lookup && Object.hasOwn(value,"job_followup_files");
  const gaps=value.schema_version===3 || services || lookup && Object.hasOwn(value,"job_gap_review_files");
  const validFiles=(v:unknown)=>Array.isArray(v) && v.length>=1 && v.length<=4 && v.every(p=>typeof p==="string" && isAbsolute(p));
  requireThat([1,2,3,4,5].includes(Number(value.schema_version)) && typeof value.schema_version==="number" &&
    Object.keys(value).length===7+Number(gaps)+Number(services)+Number(lookup) && (!gaps || validFiles(value.job_gap_review_files)) &&
    (!services || validFiles(value.job_followup_files)) && (!lookup || typeof value.lookup_component_file==="string" && isAbsolute(value.lookup_component_file)) &&
    matches(value.run_id, uuid) && matches(value.readback_sha256, hash) && matches(value.tenant_id, person) &&
    matches(value.reviewer_actor_id, person) && typeof value.comparison_config_file === "string" &&
    isAbsolute(value.comparison_config_file) && typeof value.review_reader_dsn_file === "string" &&
    isAbsolute(value.review_reader_dsn_file), "NATIVE_REPLAY_REVIEW_CONFIG_INVALID");
  const identity = { run_id: value.run_id, readback_sha256: value.readback_sha256 };
  const comparisonPath = value.comparison_config_file, readerPath = value.review_reader_dsn_file;
  const comparison = await loadNativeReplayComparison(comparisonPath, identity.readback_sha256);
  const reader = await readPhasePrivateFile(readerPath, 16_384);
  const databaseUrl = reader.toString("utf8").trim();
  assertLocalDatabase(databaseUrl);
  const installedFiles = [[installedPath, installed], [readerPath, reader]] as const;
  const jobGaps = new Map<string, JobGapReviewSource>();
  const jobFollowups=new Map<string,ServiceReviewSource>();
  for (const file of (value.job_gap_review_files ?? []) as string[]) {
    const child=await loadJobGapReviewSource(file,{tenant_id:value.tenant_id,reviewer_actor_id:value.reviewer_actor_id,
      comparison_config_file:comparisonPath,readback_sha256:identity.readback_sha256});
    requireThat(!jobGaps.has(child.run_id) && ![...jobGaps.values()].some(c=>c.side===child.side && c.case_label===child.case_label),
      "NATIVE_REPLAY_REVIEW_CONFIG_INVALID");
    jobGaps.set(child.run_id,child);
  }
  for (const file of (value.job_followup_files??[]) as string[]) {
    const followup=await loadJobFollowupReviewSource(file,{tenant_id:value.tenant_id,reviewer_actor_id:value.reviewer_actor_id,
      comparison_config_file:comparisonPath,readback_sha256:identity.readback_sha256});
    requireThat((value.job_gap_review_files as string[]).includes(followup.parent_file) && jobGaps.has(followup.diagnostic_run_id) &&
      !jobFollowups.has(followup.diagnostic_run_id),"JOB_FOLLOWUP_QA_PARENT_CHANGED");
    jobFollowups.set(followup.diagnostic_run_id,followup);
  }
  const assertInstalled = async () => {
    for (const [path, bytes] of installedFiles)
      requireThat(bytes.equals(await readPhasePrivateFile(path, 16_384)), "NATIVE_REPLAY_REVIEW_INSTALLATION_CHANGED");
    await comparison.assertInstalled();
  };

  // 给 App 的受信交接返回同一截面的读回与 Graph 身份。浏览器只能取得投影后的 review。
  const readForHandoff = async (): Promise<NativeReplayReviewHandoff> => {
    await assertInstalled();
    const result = await comparison.read();
    const graph = await readGraphSnapshot(databaseUrl, identity.run_id, value.schema_version !== 1);
    const review = projectNativeReplayReview(result, graph, identity);
    await assertInstalled();
    return { result, review, parent_bundle_sha256: String(comparison.plan.bundle_digest), review_bundle_sha256: graph.run.bundle_digest };
  };
  // 对每次子调查读取同样重验父分配；保留的旧 URL 不能越过已变更的安装。
  for (const [id,child] of jobGaps) jobGaps.set(id,{...child,async readCurrent(){
    const {review}=await readForHandoff(), result=await child.readCurrent();
    requireThat(review.execution.origin==="SEALED_REPAIR_RECHECK" && result.parent_readback_sha256===review.readback_sha256 &&
      result.plan_run_id===review.parent_run_id && result.permit_id===review.execution.permit_id && result.candidate_sha===review.candidate.commit,
      "NATIVE_REVIEW_GAP_BINDING_CHANGED");
    await assertInstalled(); return result;
  }});
  for (const [id,child] of jobFollowups) jobFollowups.set(id,{...child,async readCurrent(){
    await assertInstalled();
    const current=await child.readCurrent();
    await assertInstalled();
    return current;
  }});
  const component=lookup?await loadLookupReviewSource(String(value.lookup_component_file),{tenant_id:value.tenant_id,reviewer_actor_id:value.reviewer_actor_id,
    comparison_config_file:comparisonPath,readback_sha256:identity.readback_sha256}):undefined;
  return { ...identity, tenant_id: value.tenant_id, reviewer_actor_id: value.reviewer_actor_id, jobGaps,jobFollowups,
    ...(component?{lookupComponent:{...component,async readCurrent(){
      const {review}=await readForHandoff(),v=await component.readCurrent();
      requireThat(review.execution.origin==="SEALED_REPAIR_RECHECK" && v.parent_readback_sha256===review.readback_sha256 &&
        v.plan_run_id===review.parent_run_id && v.candidate_sha===review.candidate.commit && v.baseline_sha===review.baseline.commit &&
        v.repair_subject_sha256===review.execution.repair_recheck?.subject_sha256,"LOOKUP_QA_PARENT_CHANGED");
      await assertInstalled();return v;
    }}}:{}),
    async readCurrent() { return (await readForHandoff()).review; }, readForHandoff };
}
