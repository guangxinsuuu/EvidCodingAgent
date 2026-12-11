import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { digest } from "@egap/verify-runtime/review-inputs";
import { assertLocalDatabase } from "./config.js";
import { parseGitHubRepairBrief } from "./github-repair-source.js";
import { readPhasePrivateFile } from "./phase-result-mcp.js";
import type { RepairReviewObject } from "./repair-approvals.js";
import { verifySaasRepairCustody } from "./repair-saas-custody.js";

/** 验原批准、真实派发和 Git Bundle，再把票据的 PR 与原许可绑定到同一批准行。 */
export async function verifyGitHubRepairCustody(filename: string) {
  const path = resolve(filename), bytes = await readPhasePrivateFile(path, 65536);
  const ticket = JSON.parse(bytes.toString("utf8")), subject = ticket.subject;
  const custody = await verifySaasRepairCustody(path);
  if (custody.subject_digest !== ticket.subject_digest || !subject.github_origin)
    throw new Error("REPAIR_GITHUB_RECHECK_CUSTODY_CONFLICT");
  const dsn = (await readPhasePrivateFile(ticket.workbench_dsn_file, 16384)).toString("utf8").trim();
  assertLocalDatabase(dsn);
  const client = new pg.Client({ connectionString: dsn, connectionTimeoutMillis: 2500, query_timeout: 4000,
    statement_timeout: 3500, application_name: "egap_github_repair_custody" });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows: [row] } = await client.query<{ reviewed_object: RepairReviewObject }>(
      "SELECT reviewed_object FROM egap_repair_reviews.approvals WHERE id=$1 AND review_run_id=$2",
      [subject.reviewed_object_digest, subject.original_review_run_id]);
    if (!row || digest(row.reviewed_object) !== subject.reviewed_object_digest)
      throw new Error("REPAIR_GITHUB_RECHECK_CUSTODY_CONFLICT");
    const { github_origin, original_plan_run_id, source } = parseGitHubRepairBrief(row.reviewed_object.brief);
    if (digest(github_origin) !== digest(subject.github_origin) || github_origin.permit_id !== ticket.original_permit_id ||
        original_plan_run_id !== subject.original_plan_run_id || !(await readPhasePrivateFile(path, 65536)).equals(bytes))
      throw new Error("REPAIR_GITHUB_RECHECK_ORIGIN_CONFLICT");
    return { status: "GITHUB_REPAIR_CUSTODY_VERIFIED", subject_digest: custody.subject_digest,
      repository: source.repository, release_authorized: false } as const;
  } finally { await client.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void verifyGitHubRepairCustody(process.argv[2]!).then(value => process.stdout.write(JSON.stringify(value) + "\n")).catch(() => {
    process.stderr.write(JSON.stringify({ status: "GITHUB_REPAIR_CUSTODY_UNVERIFIED" }) + "\n");
    process.exitCode = 1;
  });
}
