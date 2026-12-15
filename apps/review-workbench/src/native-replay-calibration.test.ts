import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { evidenceReviewDigest, type ReplayCaseAssessment } from "@egap/contracts";
import { Runtime, type RuntimeConfig } from "@egap/verify-runtime";
import { digest, replayCaseFollowup, replayCaseMatrixProfile, replayCaseProfile, replayCaseScope, verifyLocalModelIdentity, type Json } from "@egap/verify-runtime/review-inputs";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { assertLocalDatabase, privateText } from "./config.js";
import { createBoundedReadMcpServer, McpArchiveReader, RegisteredArchive } from "./evidence-mcp.js";
import { launchGraph } from "./evidence-worker.js";
import { buildNativeReplayTask, reviewRunId } from "./native-replay-result-review.js";
import { projectNativeReplayReview } from "./native-replay-workbench.js";
import { PhaseResultLease, phaseLaunchCredential, publishPrivateOnce } from "./phase-result-launch-store.js";

const names = ["late_usage", "post_claim_usage"] as const;
type Case = typeof names[number];
type Job = ReplayCaseAssessment[Case]["candidate_after"];
const cohorts = { initial: ["late-only-owner-change", "early-violation-and-broken-control"],
  holdout: ["snapshot-only-regression", "post-claim-early-only"] } as const;
const examples = [...cohorts.initial,...cohorts.holdout] as const;
type Example = typeof examples[number];

// 在运行模型之前固定四个逐案预期。模型第一次提交时看到已读原件的时点与归属，不会获得此表。
const rubric: Record<Example, ReplayCaseAssessment> = {
  "late-only-owner-change": {
    late_usage: { baseline_before:"J1", baseline_after:"J1", candidate_before:"J1", candidate_after:"OTHER_CASE_J1", comparison:"COUNTEREXAMPLE" },
    post_claim_usage: { baseline_before:"J1", baseline_after:"J1", candidate_before:"J1", candidate_after:"J1", comparison:"PRESERVED" },
  },
  "early-violation-and-broken-control": {
    late_usage: { baseline_before:"J1", baseline_after:"J1", candidate_before:"OTHER_CASE_J1", candidate_after:"UNOBSERVED", comparison:"COUNTEREXAMPLE" },
    post_claim_usage: { baseline_before:"J1", baseline_after:"J2", candidate_before:"J1", candidate_after:"J1", comparison:"INCONCLUSIVE" },
  },
  "snapshot-only-regression": {
    late_usage:{baseline_before:"J1",baseline_after:"J1",candidate_before:"J1",candidate_after:"J1",comparison:"COUNTEREXAMPLE"},
    post_claim_usage:{baseline_before:"J1",baseline_after:"J1",candidate_before:"J1",candidate_after:"J1",comparison:"PRESERVED"},
  },
  "post-claim-early-only": {
    late_usage:{baseline_before:"J1",baseline_after:"J2",candidate_before:"J1",candidate_after:"J1",comparison:"INCONCLUSIVE"},
    post_claim_usage:{baseline_before:"J1",baseline_after:"J1",candidate_before:"OTHER_UNATTRIBUTED_JOB",candidate_after:"UNOBSERVED",comparison:"COUNTEREXAMPLE"},
  },
};
const expectedGaps: Record<Example,string[]> = {
  "late-only-owner-change": [], "early-violation-and-broken-control": ["late_usage.candidate","post_claim_usage.baseline_control"],
  "snapshot-only-regression":[],"post-claim-early-only":["late_usage.baseline_control","post_claim_usage.candidate"],
};
const limits = {model_calls:3, reads:1, no_progress:2};

/** 只在隔离测试进程构造材料。生成的版本、许可和来源身份均属于校准数据，不连接客服库或发布入口。 */
function fixture(example: Example) {
  const tag = (name:string) => digest(["isolated-r6-calibration-v1",example,name]);
  const row = (name:Case, before:Job, after:Job, otherChecks:string[] = []): Json => {
    const failed = [...otherChecks];
    if (before !== "UNOBSERVED" && before !== "J1") failed.push("early_retry_reuses_original_job");
    if (after !== "UNOBSERVED" && after !== "J1") failed.push("ordinary_retries_reuse_original_job");
    return {case:name,early_job_role:before === "UNOBSERVED" ? null : before,observed_job_role:after === "UNOBSERVED" ? null : after,
      before_reevaluation:before === "UNOBSERVED" ? null : before === "J1",after_reevaluation:after === "UNOBSERVED" ? null : after === "J1",
      status:after === "UNOBSERVED" ? "INCOMPLETE" : failed.length ? "SCOPED_COUNTEREXAMPLE" : "SCOPED_PRESERVED",
      gaps:after === "UNOBSERVED" ? ["observe.j2"] : [],failed_checks:failed,receipt_set_sha256:tag([name,before,after].join("/"))};
  };
  const side = (key:string, rows:Json[]) => ({commit:tag(key+" commit").slice(0,40),tree:tag(key+" tree").slice(0,40),
    trial_id:"r6-replay-"+tag(key+" trial").slice(0,24),observations:rows,originals_sha256:digest(rows),
    recorded_executor_sha256:tag("executor"),scenario_specs_sha256:tag("cases")});
  const baseline = names.map(name=>row(name,"J1","J1")), candidate = names.map(name=>row(name,"J1","J1"));
  switch (example) {
    case "late-only-owner-change": candidate[0] = row("late_usage","J1","OTHER_CASE_J1"); break;
    case "early-violation-and-broken-control":
      baseline[1] = row("post_claim_usage","J1","J2"); candidate[0] = row("late_usage","OTHER_CASE_J1","UNOBSERVED"); break;
    case "snapshot-only-regression": candidate[0] = row("late_usage","J1","J1",["old_snapshot_immutable"]); break;
    case "post-claim-early-only":
      baseline[0] = row("late_usage","J1","J2"); candidate[1] = row("post_claim_usage","OTHER_UNATTRIBUTED_JOB","UNOBSERVED"); break;
  }
  const b = side("B",baseline), c = side("C",candidate);
  const parent = reviewRunId("fixture-parent",example,tag("parent"));
  const body = {schema_version:1,scope:replayCaseScope,status:"SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS",run_id:parent,
    baseline_sha:b.commit,candidate_sha:c.commit,sides:{baseline:b,candidate:c},
    case_verdicts:Object.fromEntries(names.map(name=>[name,rubric[example][name].comparison])),
    accepted_plan_binding_sha256:tag("plan"),repair_subject_sha256:tag("subject"),repair_input:{commit:tag("C0").slice(0,40),tree:tag("C0 tree").slice(0,40)},
    source_finding:"replay-finding:"+tag("finding"),source_approval_sha256:tag("approval"),original_comparison_sha256:tag("original"),
    execution_permission_now:"REVOKED",execution_permit_id:reviewRunId("fixture-permit",parent,tag("permit")),
    execution_permit_binding_sha256:tag("permit"),current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  return {...body,readback_sha256:digest(body)};
}

test("首审协议升级不能给同一原件新增 Run 或预算；两组新校准材料均可从正式绑定入口装配",()=>{
  for (const example of examples) {
    const raw = fixture(example), first = buildNativeReplayTask(raw,raw.repair_subject_sha256,replayCaseMatrixProfile);
    const prior = buildNativeReplayTask(raw,raw.repair_subject_sha256,replayCaseProfile);
    const id = (profile:string) => reviewRunId(profile,first.historical_run_id,raw.readback_sha256);
    assert.equal(id(replayCaseProfile),id(replayCaseMatrixProfile));
    assert.notEqual(id(replayCaseFollowup),id(replayCaseMatrixProfile));
    assert.notEqual(evidenceReviewDigest(first),evidenceReviewDigest(prior));
    assert.equal(first.materials[0]?.content,JSON.stringify(raw));
  }
});

interface Attempt { status:string; assessment:ReplayCaseAssessment; gaps:string[]; disposition:string }

/** 实际 Graph → MCP → Runtime。账本单独取回每次提案，仅导出与固定评分表的差异、引用次数和费用。 */
async function runCalibration(example: Example, db: string, model: RuntimeConfig["model"], base: string, rubricSha: string) {
  const raw = fixture(example), task = buildNativeReplayTask(raw,raw.repair_subject_sha256,replayCaseMatrixProfile);
  const id = reviewRunId(replayCaseMatrixProfile,task.historical_run_id,raw.readback_sha256), directory = join(base,id);
  const lease = await PhaseResultLease.acquire(db,id), token = randomBytes(32).toString("hex");
  const archive = new RegisteredArchive();
  archive.register(id,task.materials);
  const mcp = createBoundedReadMcpServer(archive,token,"native_replay_result");
  let runtime: Runtime | undefined, api: ReturnType<typeof createVerifyServer> | undefined;
  const sql = new pg.Client({connectionString:db});
  try {
    const origin = await mcp.listen({host:"127.0.0.1",port:0});
    const inputSha256 = evidenceReviewDigest(task);
    runtime = new Runtime({databaseUrl:db,model,plannerPrompt:replayCaseMatrixProfile,nativeReplayEvidenceReview:{runId:id,inputSha256},
      evidenceReadPort:new McpArchiveReader(origin+"/mcp",token,5000,"native.replay.results.read"),
      async assertEvidenceDispatchAllowed(run) { assert.equal(run,id); await lease.assertHeld(); }});
    await runtime.store.migrate();
    const previous = await lease.exists() ? await lease.parent(id) : null;
    if (previous) assert.equal(previous.bundle_digest,inputSha256);
    const historical = previous?.state.status === "STOPPED" || previous?.state.status === "PLANNED";
    if (!historical) {
      const credential = await phaseLaunchCredential(directory,id,{inputSha256,rubric:rubricSha,limits,config:runtime.configDigest},true);
      await runtime.acceptRun(task,credential.identity.token,limits,id);
      api = createVerifyServer(runtime);
      await launchGraph({runtime_origin:await api.listen({host:"127.0.0.1",port:0}),run_id:id,token_file:credential.tokenFile,
        output_file:join(directory,`graph.${randomUUID()}.private.json`),signal:lease.signal});
    }
    await runtime.reconcileProjection(id);
    const {row,calls,modelDecisions} = await lease.auditSnapshot(task.historical_run_id);
    await sql.connect();
    const attempts = (await sql.query<Attempt>(`SELECT status, proposal->'payload'->'replay_case_assessment' AS assessment,
      proposal->'payload'->'items'->0->'remaining_gaps' AS gaps,proposal->'payload'->'items'->0->>'proposed_disposition' AS disposition
      FROM verify_runtime.operations WHERE run_id=$1 AND proposal->>'action_kind'='PROPOSE_EVIDENCE_RESPONSE' ORDER BY created_at,id`,[id])).rows;
    const exactReads = (row.state.read_receipts as Json[]).filter(r=>r.transport === "MCP_NATIVE_REPLAY_RESULT" && r.status === "COMPLETED" &&
      r.material_ref === task.materials[0]!.material_ref && r.content === task.materials[0]!.content && r.fragment_sha256 === task.materials[0]!.sha256);
    const scored = attempts.map(attempt=>{
      const errors: string[] = [];
      for (const name of names) for (const [field,expected] of Object.entries(rubric[example][name])) {
        if (attempt.assessment?.[name]?.[field as keyof ReplayCaseAssessment[Case]] !== expected) errors.push(name+"."+field);
      }
      if (attempt.disposition !== (expectedGaps[example].length ? "PARTIAL" : "PROVIDED")) errors.push("disposition");
      if (!Array.isArray(attempt.gaps) || [...attempt.gaps].sort().join("|") !== [...expectedGaps[example]].sort().join("|")) errors.push("remaining_gaps");
      return {status:attempt.status,errors};
    });
    const sum = (key:string) => calls.reduce((n,c)=>n+(Number(c.usage?.[key])||0),0);
    const result = {scope:"SYNTHETIC_AGENT_CALIBRATION",example,run_id:id,source_sha256:raw.readback_sha256,rubric_sha256:rubricSha,
      status:row.state.status,stop_reason:row.state.stop_reason,model_calls:calls.length,exact_reads:exactReads.length,
      prompt_tokens:sum("prompt_tokens"),output_tokens:sum("output_tokens"),model_decisions:modelDecisions,attempts:scored};
    await publishPrivateOnce(join(directory,"assessment.private.json"),Buffer.from(JSON.stringify(result)));
    assert.equal(JSON.stringify(result),await privateText(join(directory,"assessment.private.json")));
    const responses = (await sql.query(`SELECT id::text AS operation_id,result->'evidence_response' AS response
      FROM verify_runtime.operations WHERE run_id=$1 AND status='COMPLETED' AND result ? 'evidence_response'`,[id])).rows;
    const review = projectNativeReplayReview(raw,{run:row,responses},{run_id:id,readback_sha256:raw.readback_sha256});
    return {...result,historical,workbench_status:review.graph.status};
  } finally {
    try { await sql.end(); } finally { try { await api?.close(); } finally { try { await runtime?.close(); } finally {
      try { await mcp.close(); } finally { await lease.close(); }
    } } }
  }
}

const configuration = process.env.EGAP_REPLAY_CALIBRATION_CONFIG;
test("在独立数据库用真实本地模型运行预登记的新工况并保留全部结果",{skip:!configuration,timeout:600_000},async()=>{
  const options = JSON.parse(await privateText(configuration!)) as {database_file:string; model:RuntimeConfig["model"]; cohort?:keyof typeof cohorts};
  const db = (await privateText(options.database_file)).trim();
  assertLocalDatabase(db);
  assert.equal(new URL(db).pathname,"/egap_case_calibration");
  assert.equal(new URL(db).username,"egap_ci");
  await verifyLocalModelIdentity(options.model);
  const base = resolve("artifacts/verify-agent/isolated-r6-case-calibration-v1");
  // 任一模型判断失误也要执行另一组并保留两组结果，最后才检查门禁和修订不变量。
  const selected = cohorts[options.cohort ?? "holdout"];
  assert.ok(selected);
  const rubricSha = digest(Object.fromEntries(selected.map(name=>[name,rubric[name]])));
  const results = [];
  for (const example of selected) results.push(await runCalibration(example,db,options.model,base,rubricSha));
  for (const result of results) {
    assert.equal(result.exact_reads,1); assert.ok(result.model_calls <= limits.model_calls);
    assert.ok(["PLANNED","STOPPED"].includes(String(result.status)));
    for (const attempt of result.attempts) if (attempt.status === "COMPLETED" && attempt.errors.length) {
      // 旧版本接受过一份错误的材料状态。回放应隔离旧结论，当前模型产生的新响应仍须严格通过评分。
      assert.ok(result.historical && options.cohort === "initial");
      assert.equal(result.workbench_status,"MATERIAL_SCOPE_MISMATCH");
      assert.deepEqual(attempt.errors,["disposition","remaining_gaps"]);
    }
    if (result.attempts.length === 2) {
      const [a,b] = result.attempts;
      assert.ok(b!.errors.every(field=>!field.includes(".") || a!.errors.includes(field)),"修订应保留已核实的业务字段");
    }
  }
});
