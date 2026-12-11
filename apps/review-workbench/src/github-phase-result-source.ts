import { dirname, resolve } from "node:path";
import { digest, type Json } from "@egap/verify-runtime/review-inputs";
import type { LocalPhasePlanReviewSource } from "./phase-plan-source.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import { ReviewError } from "./types.js";

export type GitHubPhaseResultReader = (draft: Json) => Promise<Json | null>;
const sha256 = /^[a-f0-9]{64}$/;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const runId = new RegExp(`^${uuid}$`), findingRef = new RegExp(`^finding:${uuid}$`);
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

/** 复用已校验的计划安装身份。结果走独立 GET，审批对象和浏览器都不承载 App 读取凭据。 */
export async function loadGitHubPhaseResultReader(filename: string,
  source: LocalPhasePlanReviewSource): Promise<GitHubPhaseResultReader> {
  const path = resolve(filename);
  const original = await readPhasePrivateFile(path, 16_384);
  const config = object(JSON.parse(original.toString("utf8")));
  const tokenPath = resolve(dirname(path), String(config.token_file));
  const tokenBytes = await readPhasePrivateFile(tokenPath, 256), token = tokenBytes.toString("utf8").trim();
  if (source.installation_digest !== digest({ kind: "GITHUB_PHASE_QA_SOURCE_V1", path, config, token_sha256: digest(token) }))
    throw new ReviewError("GITHUB_PHASE_RESULT_INSTALLATION_CHANGED", 503);
  const endpoint = new URL("/v1/scoped-phase-plan/result", String(config.endpoint));
  const installed = async () => {
    const [current, currentToken] = await Promise.all([readPhasePrivateFile(path, 16_384), readPhasePrivateFile(tokenPath, 256)]);
    if (!current.equals(original) || !currentToken.equals(tokenBytes))
      throw new ReviewError("GITHUB_PHASE_RESULT_INSTALLATION_CHANGED", 503);
  };
  return async draft => {
    await installed();
    const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (response.status === 404) {
      await response.body?.cancel();
      await installed();
      return null;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ReviewError("GITHUB_PHASE_RESULT_UNAVAILABLE", response.status === 409 ? 409 : 503);
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (let item = await reader.read(); !item.done; item = await reader.read()) {
        bytes += item.value.byteLength;
        if (bytes > 32 * 1024) throw new ReviewError("GITHUB_PHASE_RESULT_RESPONSE_LIMIT", 503);
        chunks.push(item.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const result = object(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
    const binding = object(draft.binding);
    const compared = object(object(object(draft.native_source).plan_basis).task).comparison;
    const observation = object(object(binding.scope).planned_observation);
    const observationBound = (value: unknown) => {
      const side = object(value), jobs = object(side.job_created);
      return typeof side.qa_output_sha256 === "string" && sha256.test(side.qa_output_sha256) &&
        (side.qa_status === "INCOMPLETE" ? side.job_created === null && side.assertion_satisfied === null :
          ["PASS_SCOPED_DETERMINISTIC_CHECKS", "FAIL"].includes(String(side.qa_status)) &&
          typeof jobs.main === "boolean" && typeof jobs.control === "boolean" && jobs.main === side.assertion_satisfied);
    };
    if (binding.authority !== "GITHUB_APP_PHASE_PLAN_QA_REVIEW" || result.status !== "GITHUB_CURRENT_PHASE_RESULT_MATCHED" ||
        result.review_run_id !== binding.run_id || digest(result.source ?? null) !== digest(binding.source) ||
        digest(result.comparison ?? null) !== digest(compared ?? null) ||
        ["obligation_ref", "main_case", "control_case", "observation_field"].some(field => result[field] !== observation[field]) ||
        typeof result.evidence_digest !== "string" || !sha256.test(result.evidence_digest) ||
        !observationBound(result.baseline) || !observationBound(result.candidate) ||
        result.current_candidate_coverage_updated !== false || result.final_eligible !== false ||
        result.release_authorized !== false || result.check_published !== false)
      throw new ReviewError("GITHUB_PHASE_RESULT_SCOPE_MISMATCH", 409);

    // App 只提供可呈现的受信引用。再用当前计划和独立 QA 摘要检查可选 Finding，避免跨候选展示。
    if (result.agent_finding !== undefined) {
      const finding = object(result.agent_finding), refs = finding.evidence_material_refs;
      const keys = ["status", "run_id", "finding_ref", "basis_ref", "obligation_ref", "candidate_sha",
        "native_evidence_digest", "result_materials_digest", "evidence_material_refs"];
      if (Object.keys(finding).length !== keys.length || !keys.every(key => Object.hasOwn(finding, key)) ||
          finding.status !== "SCOPED_FINDING_REGISTERED" || !runId.test(String(finding.run_id)) ||
          !findingRef.test(String(finding.finding_ref)) ||
          !/^finding-basis:[a-f0-9]{64}$/.test(String(finding.basis_ref)) ||
          finding.candidate_sha !== object(object(compared).candidate).commit || finding.obligation_ref !== result.obligation_ref ||
          finding.native_evidence_digest !== result.evidence_digest || typeof finding.result_materials_digest !== "string" ||
          !sha256.test(finding.result_materials_digest) || !Array.isArray(refs) || refs.length > 8 ||
          refs.some(ref => typeof ref !== "string" || ref.length > 512) || new Set(refs).size !== refs.length ||
          !["comparison", "plan", "baseline-qa", "candidate-qa"].every(suffix =>
            refs.includes(`phase-result:${finding.result_materials_digest}:${suffix}`)))
        throw new ReviewError("GITHUB_PHASE_RESULT_FINDING_SCOPE_MISMATCH", 409);
    }
    await installed();
    return result;
  };
}
