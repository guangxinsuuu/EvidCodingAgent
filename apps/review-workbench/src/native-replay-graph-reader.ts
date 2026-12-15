import pg from "pg";
import { evidenceReviewDigest, type ComponentEvidenceReviewInput,type EvidenceResponse, type NativeReplayEvidenceReviewInput } from "@egap/contracts";
import type {Json} from "@egap/verify-runtime/review-inputs";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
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
interface StoredResponse { operation_id: string; response: EvidenceResponse; assessment?: unknown }
export interface GraphSnapshot { run: StoredReview; responses: StoredResponse[] }

/** 工作台的只读连接只读取一个已安装 Run。单个 MVCC 截面核对材料、MCP 回执和证据响应。 */
export async function readGraphSnapshot(databaseUrl: string, runId: string, isolated: boolean, includeAssessment = false): Promise<GraphSnapshot> {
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
        SELECT current_user=$2 AND has_schema_privilege($1,'USAGE') AND NOT has_schema_privilege($1,'CREATE') AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE (n.nspname='verify_runtime' OR (n.nspname<>$1 AND n.nspname ~ '^egap_replay_[0-9a-f]{32}$'))
              AND c.relkind IN ('r','p','f','v','m') AND has_any_column_privilege(c.oid,'SELECT')
        ) AS limited`, [schema,"qa_replay_"+runId.replaceAll("-","")]);
      requireThat(scope?.limited, "NATIVE_REPLAY_REVIEW_READER_UNSCOPED");
    }
    const { rows: [run] } = await client.query<StoredReview>(
      `SELECT bundle,bundle_digest,state FROM ${isolated ? schema+".review_run" : "verify_runtime.runs"} WHERE id=$1`, [runId]);
    requireThat(run, "NATIVE_REPLAY_REVIEW_RUN_UNAVAILABLE");
    const { rows: responses } = await client.query<StoredResponse>(isolated ?
      `SELECT operation_id,response${includeAssessment ? ",assessment" : ""} FROM ${schema}.review_responses WHERE run_id=$1 LIMIT 2` : `
      SELECT id::text AS operation_id,result->'evidence_response' AS response
      FROM verify_runtime.operations
      WHERE run_id=$1 AND status='COMPLETED' AND proposal->>'action_kind'='PROPOSE_EVIDENCE_RESPONSE'
      LIMIT 2`, [runId]);
    return { run, responses };
  } finally {
    await client.end(); // 只读事务随本次连接结束，不推进 Runtime 的状态。
  }
}

type Transport = "MCP_NATIVE_REPLAY_RESULT" | "MCP_NATIVE_JOB_GAP" | "MCP_JOB_FOLLOWUP" | "MCP_COMPONENT_RESULT";
type ExperimentReview=NativeReplayEvidenceReviewInput|ComponentEvidenceReviewInput;

/** 比较器和单个 Job 调查共享回执核对。每个调用方固定自己的 MCP 工具身份。 */
export function exactNativeReads(graph:GraphSnapshot,bundle:ExperimentReview,transport:Transport):Json[] {
  const receipts=graph.run.state.read_receipts;
  return Array.isArray(receipts) ? receipts.filter((r:unknown):r is Json =>
    record(r) && matches(r.receipt_ref,/^read:[a-f0-9-]{36}$/) && r.status==="COMPLETED" && r.candidate_epoch===1 &&
    r.transport===transport && r.start_line===1 && r.end_line===1 && bundle.materials.some(material=>r.material_ref===material.material_ref &&
      r.source_sha256===material.sha256 && r.fragment_sha256===material.sha256 && r.content===material.content)) : [];
}

/** 只读视图中的成功操作必须与当前 Run 的材料、请求、原件摘要及唯一引用一致。 */
export function checkedNativeResponse(graph:GraphSnapshot,bundle:ExperimentReview,runId:string,transport:Transport) {
  const {state}=graph.run, {responses}=graph;
  const hasResponse=state.status==="PLANNED" && state.stop_reason==="EVIDENCE_RESPONSE_PROPOSED";
  requireThat(state.run_id===runId && responses.length===(hasResponse ? 1 : 0));
  if (!hasResponse) return;
  const { operation_id, response } = responses[0]!;
  requireThat(record(response));
  const { response_sha256, ...body } = response;
  const receipts = exactNativeReads(graph, bundle, transport);
  requireThat(operation_id === response.operation_id && matches(operation_id, uuid) &&
    matches(response_sha256, hash) && evidenceReviewDigest(body) === response_sha256 &&
    response.schema_version === 2 && response.status === "PROPOSED" && response.qa_acceptance === "NOT_EVALUATED" &&
    response.run_id === runId && response.historical_run_id === bundle.historical_run_id &&
    response.tenant_id === bundle.tenant_id && response.candidate_sha === bundle.candidate_sha &&
    response.request_id === bundle.request_id && response.request_spec_sha256 === bundle.request_spec_sha256 &&
    response.request_spec_revision === bundle.request_spec_revision &&
    response.source_bundle_id === bundle.source_bundle_id && response.source_bundle_sha256 === bundle.source_bundle_sha256 &&
    response.obligation_id === bundle.obligation_id && response.task_id===bundle.task_id && response.case_id===bundle.case_id &&
    response.case_scope_revision===bundle.case_scope_revision && Array.isArray(response.items) && response.items.length===bundle.request_items.length);
  const items=bundle.request_items.map(item=>{
    const material=bundle.materials.find(m=>m.kind===item.kind)!;
    const row=response.items.find(r=>r.item_id===item.item_id), location=row?.supporting_locations?.[0], ref=location?.receipt_ref;
    requireThat(row && row.association_status==="BOUND" && (row.validated_disposition==="PROVIDED" || row.validated_disposition==="PARTIAL") &&
      row.validated_disposition===row.proposed_disposition && row.semantic_acceptance==="NOT_EVALUATED" &&
      row.evidence_refs?.length===1 && row.evidence_refs[0]===material.material_ref && typeof ref==="string" && /^read:[a-f0-9-]{36}$/.test(ref) &&
      row.read_receipt_refs?.length===1 && row.read_receipt_refs[0]===ref && row.supporting_locations.length===1 &&
      location?.material_ref===material.material_ref && location.start_line===1 && location.end_line===1 &&
      receipts.filter(r=>r.receipt_ref===ref && r.material_ref===material.material_ref).length===1);
    return {row,ref,disposition:row.validated_disposition};
  });
  requireThat(new Set(items.map(item=>item.ref)).size===items.length);
  return {...items[0]!,items,response_sha256,assessment:responses[0]!.assessment};
}
