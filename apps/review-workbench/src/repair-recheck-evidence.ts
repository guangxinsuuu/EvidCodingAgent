import { isSaasRepairRecheckResult, type Json, type RepairRecheckReviewBundle } from "@egap/verify-runtime/review-inputs";
import { ReviewError } from "./types.js";

const sides = ["baseline", "candidate"] as const;
const sha256 = /^[a-f0-9]{64}$/;
const qaRef = /^qa:[a-f0-9]{32}$/;
const caseNames = new Set(["late_usage", "post_claim_usage"]);
const qaStatuses = new Set(["PASS_SCOPED_DETERMINISTIC_CHECKS", "FAIL", "INCOMPLETE"]);
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const booleanObservation = (value: unknown) => typeof value === "boolean" ? value : null;

/** 只从本次已经重验并实际读取的四份原件投影两侧事实，缺观察保留为 null。 */
export function projectRepairQaEvidence(task: RepairRecheckReviewBundle) {
  const source = task.repair_recheck_source;
  if (!isSaasRepairRecheckResult(source.schema_version)) return;
  const original = (suffix: string) => {
    const ref = source.materials.find(entry => entry.material_ref === `repair-recheck:${source.evidence_digest}:${suffix}`);
    const material = task.materials.find(entry => entry.material_ref === ref?.material_ref && entry.sha256 === ref.sha256)!;
    return { material, body: JSON.parse(material.content) };
  };
  const { body: scope } = original("scope");
  return {
    main_case: scope.obligation.main_case,
    control_case: scope.obligation.control_case,
    rows: sides.map(side => {
      const { material, body } = original(`${side}-qa`);
      return { side, candidate_sha: body.candidate_sha, qa_status: body.scoped_result,
        main_new_job: booleanObservation(body.observation.actual?.main),
        control_new_job: booleanObservation(body.observation.actual?.control),
        qa_ref: body.original_ref, qa_output_sha256: body.output_sha256,
        material_ref: material.material_ref, material_sha256: material.sha256 };
    }),
  };
}

/** 工作台可显示的最小原件引用。HTTP 入口再次核对候选和本次已读材料列表，只返回列出的字段。 */
export function readRepairQaEvidence(value: unknown, scope: Json, expected: {
  baseline: string; candidate: string; main_case: unknown; control_case: unknown; preserved: boolean;
}) {
  const reject = () => { throw new ReviewError("REPAIR_RECHECK_QA_EVIDENCE_MISMATCH", 409); };
  if (!object(value) || !Array.isArray(value.rows) || value.rows.length !== sides.length ||
      typeof value.main_case !== "string" || typeof value.control_case !== "string" ||
      !caseNames.has(value.main_case) || !caseNames.has(value.control_case) || value.main_case === value.control_case ||
      value.main_case !== expected.main_case || value.control_case !== expected.control_case ||
      !Array.isArray(scope.materials)) return reject();
  const materials = scope.materials;
  const rows = sides.map((side, index) => {
    const row: unknown = (value.rows as unknown[])[index];
    const expectedRef = `repair-recheck:${scope.evidence_digest}:${side}-qa`;
    if (!object(row) || row.side !== side || row.candidate_sha !== expected[side] ||
        row.material_ref !== expectedRef || typeof row.material_sha256 !== "string" || !sha256.test(row.material_sha256) ||
        !materials.some(entry => object(entry) && entry.material_ref === expectedRef && entry.sha256 === row.material_sha256) ||
        typeof row.qa_status !== "string" || !qaStatuses.has(row.qa_status) ||
        typeof row.qa_ref !== "string" || !qaRef.test(row.qa_ref) ||
        typeof row.qa_output_sha256 !== "string" || !sha256.test(row.qa_output_sha256) ||
        ![row.main_new_job, row.control_new_job].every(observation => observation === null || typeof observation === "boolean") ||
        expected.preserved && (row.qa_status !== "PASS_SCOPED_DETERMINISTIC_CHECKS" ||
          row.main_new_job !== true || row.control_new_job !== true)) return reject();
    return { side, candidate_sha: row.candidate_sha, qa_status: row.qa_status, main_new_job: row.main_new_job,
      control_new_job: row.control_new_job, qa_ref: row.qa_ref, qa_output_sha256: row.qa_output_sha256,
      material_ref: row.material_ref, material_sha256: row.material_sha256 };
  });
  return { main_case: value.main_case, control_case: value.control_case, rows };
}
