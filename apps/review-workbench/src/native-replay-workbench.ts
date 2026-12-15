import { isAbsolute, resolve } from "node:path";
import pg from "pg";
import { evidenceReviewDigest, parseNativeReplayEvidenceReviewInput, type EvidenceResponse } from "@egap/contracts";
import { confirmedCaseDisagreements, projectNativeReplayEvidence, replayCaseScope, type Json } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { PHASE_WORKER_ROOT as root } from "./phase-result-worker.js";
import { loadNativeReplayComparison } from "./native-replay-comparison-source.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const person = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const record = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
function requireThat(ok: unknown, code = "NATIVE_REPLAY_REVIEW_ORIGINALS_CHANGED"): asserts ok {
  if (!ok) throw new Error(code);
}

interface StoredReview {
  bundle: unknown;
  bundle_digest: string;
  state: Json;
}
interface StoredResponse { operation_id: string; response: EvidenceResponse }
interface GraphSnapshot { run: StoredReview; responses: StoredResponse[] }
interface ReviewIdentity { run_id: string; readback_sha256: string }

/** 工作台的只读连接只读取一个已安装 Run。单个 MVCC 截面核对材料、MCP 回执和证据响应。 */
async function readGraphSnapshot(databaseUrl: string, runId: string, isolated: boolean): Promise<GraphSnapshot> {
  requireThat(uuid.test(runId), "NATIVE_REPLAY_REVIEW_CONFIG_INVALID");
  // 新安装只获准读指定 Run 的两个视图。唯一的 SQL 标识符由已校验 UUID 推导，浏览器不能传表名。
  const schema = "egap_replay_" + runId.replaceAll("-","");
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000,
    statement_timeout: 4000, query_timeout: 5000, application_name: "egap_native_replay_review_readonly" });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // 工作台连接可能配置成了 Runtime 写者。只读事务保护这次查询，角色校验同时约束该凭据本身。
    const { rows: [rights] } = await client.query<{readonly:boolean}>(`
      SELECT NOT (has_schema_privilege('verify_runtime','CREATE') OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='verify_runtime' AND c.relkind IN ('r','p','f') AND
          (has_table_privilege(c.oid,'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER') OR
           has_any_column_privilege(c.oid,'INSERT, UPDATE'))
      )) AS readonly`);
    requireThat(rights?.readonly, "NATIVE_REPLAY_REVIEW_READER_WRITE_PRIVILEGE");
    if (isolated) {
      const { rows: [scope] } = await client.query<{limited:boolean}>(`
        SELECT has_schema_privilege($1,'USAGE') AND NOT has_schema_privilege($1,'CREATE') AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='verify_runtime' AND c.relkind IN ('r','p','f','v','m') AND has_any_column_privilege(c.oid,'SELECT')
        ) AS limited`, [schema]);
      requireThat(scope?.limited, "NATIVE_REPLAY_REVIEW_READER_UNSCOPED");
    }
    const { rows: [run] } = await client.query<StoredReview>(
      `SELECT bundle,bundle_digest,state FROM ${isolated ? schema+".review_run" : "verify_runtime.runs"} WHERE id=$1`, [runId]);
    requireThat(run, "NATIVE_REPLAY_REVIEW_RUN_UNAVAILABLE");
    const { rows: responses } = await client.query<StoredResponse>(isolated ?
      `SELECT operation_id,response FROM ${schema}.review_responses WHERE run_id=$1 LIMIT 2` : `
      SELECT id::text AS operation_id,result->'evidence_response' AS response
      FROM verify_runtime.operations
      WHERE run_id=$1 AND status='COMPLETED' AND proposal->>'action_kind'='PROPOSE_EVIDENCE_RESPONSE'
      LIMIT 2`, [runId]);
    return { run, responses };
  } finally {
    await client.end(); // 只读事务随本次连接结束，不推进 Runtime 的状态。
  }
}

/** 比对独立重建的原件和真正被子 Run 读取的材料，返回不含客户记录、原文或令牌的审查视图。 */
export function projectNativeReplayReview(original: Json, graph: GraphSnapshot, identity: ReviewIdentity) {
  const { run, responses } = graph;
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

  const hasResponse = state.status === "PLANNED" && state.stop_reason === "EVIDENCE_RESPONSE_PROPOSED";
  requireThat(responses.length === (hasResponse ? 1 : 0));
  let graphReview: { status: "NOT_PROPOSED"; qa_acceptance: "NOT_EVALUATED"; stop_reason?: "NO_PROGRESS_LIMIT" | "DISCOVERY_BUDGET_EXHAUSTED" } |
    { status: "MATERIAL_SCOPE_MISMATCH"; qa_acceptance: "NOT_EVALUATED"; reported_disposition: "PROVIDED" | "PARTIAL";
      expected_disposition: "PROVIDED" | "PARTIAL"; response_sha256: string; mcp_read_ref: string } |
    { status: "PROPOSED"; qa_acceptance: "NOT_EVALUATED"; disposition: "PROVIDED" | "PARTIAL"; response_sha256: string; mcp_read_ref: string }
    = { status: "NOT_PROPOSED", qa_acceptance: "NOT_EVALUATED" };
  if (state.status === "STOPPED" && (state.stop_reason === "NO_PROGRESS_LIMIT" || state.stop_reason === "DISCOVERY_BUDGET_EXHAUSTED"))
    graphReview.stop_reason=state.stop_reason;
  if (hasResponse) {
    const { operation_id, response } = responses[0]!;
    requireThat(record(response));
    const { response_sha256, ...body } = response;
    const row = response.items?.[0], location = row?.supporting_locations?.[0];
    const ref = location?.receipt_ref;
    const receipts = Array.isArray(state.read_receipts) ? state.read_receipts.filter(receipt =>
      record(receipt) && receipt.receipt_ref === ref && receipt.status === "COMPLETED" && receipt.candidate_epoch === 1 &&
      receipt.transport === "MCP_NATIVE_REPLAY_RESULT" && receipt.material_ref === material.material_ref &&
      receipt.source_sha256 === material.sha256 && receipt.fragment_sha256 === material.sha256 &&
      receipt.content === material.content && receipt.start_line === 1 && receipt.end_line === 1) : [];
    requireThat(operation_id === response.operation_id && matches(operation_id, uuid) &&
      matches(response_sha256, hash) && evidenceReviewDigest(body) === response_sha256 &&
      response.schema_version === 2 && response.status === "PROPOSED" && response.qa_acceptance === "NOT_EVALUATED" &&
      response.run_id === identity.run_id && response.historical_run_id === bundle.historical_run_id &&
      response.tenant_id === bundle.tenant_id && response.candidate_sha === bundle.candidate_sha &&
      response.request_id === bundle.request_id && response.request_spec_sha256 === bundle.request_spec_sha256 &&
      response.request_spec_revision === bundle.request_spec_revision &&
      response.source_bundle_id === bundle.source_bundle_id && response.source_bundle_sha256 === bundle.source_bundle_sha256 &&
      response.obligation_id === bundle.obligation_id && response.items.length === 1 &&
      row?.item_id === bundle.request_items[0]!.item_id && row.association_status === "BOUND" &&
      (row.validated_disposition === "PROVIDED" || row.validated_disposition === "PARTIAL") &&
      row.validated_disposition === row.proposed_disposition && row.semantic_acceptance === "NOT_EVALUATED" &&
      row.evidence_refs?.length === 1 && row.evidence_refs[0] === material.material_ref &&
      typeof ref === "string" && /^read:[a-f0-9-]{36}$/.test(ref) && row.read_receipt_refs?.length === 1 &&
      row.read_receipt_refs[0] === ref && row.supporting_locations.length === 1 &&
      location?.material_ref === material.material_ref && location.start_line === 1 && location.end_line === 1 && receipts.length === 1);
    const required = facts.required_gap_refs;
    graphReview = { status: "PROPOSED", qa_acceptance: "NOT_EVALUATED", disposition: row.validated_disposition,
      response_sha256, mcp_read_ref: ref };
    if (casewise) {
      requireThat(Array.isArray(required) && Array.isArray(row.remaining_gaps));
      const expected = required.length ? "PARTIAL" : "PROVIDED";
      // 历史 Gate 若接受了凭空增加的缺项，继续展示原始响应和回执，同时阻止下游据此派发修复。
      if (row.validated_disposition !== expected || evidenceReviewDigest([...row.remaining_gaps].sort()) !== evidenceReviewDigest([...required].sort()))
        graphReview = {status:"MATERIAL_SCOPE_MISMATCH",qa_acceptance:"NOT_EVALUATED",reported_disposition:row.validated_disposition,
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
      Array.isArray(state.read_receipts) && state.read_receipts.some(receipt=>record(receipt) && receipt.status==="COMPLETED" &&
        receipt.candidate_epoch===1 && receipt.transport==="MCP_NATIVE_REPLAY_RESULT" && receipt.source_sha256===material.sha256 &&
        receipt.fragment_sha256===material.sha256 && receipt.material_ref===material.material_ref &&
        receipt.content===material.content && receipt.start_line===1 && receipt.end_line===1) ?
        confirmedCaseDisagreements(facts,state.latest_feedback) : []} : {}),
    scoped_counterexample: facts.scoped_counterexample === true, graph: graphReview,
    final_eligible: false, release_authorized: false } as const;
}

export interface NativeReplayReviewSource extends ReviewIdentity {
  tenant_id: string;
  reviewer_actor_id: string;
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
  requireThat(record(value) && Object.keys(value).length === 7 && (value.schema_version === 1 || value.schema_version === 2) &&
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
  const assertInstalled = async () => {
    for (const [path, bytes] of installedFiles)
      requireThat(bytes.equals(await readPhasePrivateFile(path, 16_384)), "NATIVE_REPLAY_REVIEW_INSTALLATION_CHANGED");
    await comparison.assertInstalled();
  };

  // 给 App 的受信交接返回同一截面的读回与 Graph 身份。浏览器只能取得投影后的 review。
  const readForHandoff = async (): Promise<NativeReplayReviewHandoff> => {
    await assertInstalled();
    const result = await comparison.read();
    const graph = await readGraphSnapshot(databaseUrl, identity.run_id, value.schema_version === 2);
    const review = projectNativeReplayReview(result, graph, identity);
    await assertInstalled();
    return { result, review, parent_bundle_sha256: String(comparison.plan.bundle_digest), review_bundle_sha256: graph.run.bundle_digest };
  };
  return { ...identity, tenant_id: value.tenant_id, reviewer_actor_id: value.reviewer_actor_id,
    async readCurrent() { return (await readForHandoff()).review; }, readForHandoff };
}
