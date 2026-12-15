import { lstat, readFile } from "node:fs/promises";
import { REVIEW_ROLES } from "./types.js";
import type { LocalIdentity } from "./auth.js";

export const DEFAULT_CONFIG = "artifacts/review-workbench/config.private.json";
export interface ReviewConfig {
  database_url:string;port:number;identities:LocalIdentity[];repair_reviews?:unknown;phase_plan_review_files?:string[];
  github_phase_plan_review_files?:string[];wording_review_files?:string[];r6_post_replay_evidence_files?:string[];
  native_replay_review_files?:string[];forecast_review_files?:string[];
}

/** pg 的 query.host 会覆盖 URL hostname；本地版禁用参数/fragment，校验实际连接边界。 */
export function assertLocalDatabase(value: string): void {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || url.search || url.hash) throw new Error("LOCAL_DATABASE_REQUIRED");
}

/** 启动/CLI 共用的私密文件校验。拒绝 symlink 和组/其他用户可读文件，不输出原文或连接串。 */
export async function privateText(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > 65_536) throw new Error("PRIVATE_FILE_REQUIRED");
  return readFile(path, "utf8");
}

export async function loadConfig(path = DEFAULT_CONFIG): Promise<ReviewConfig> {
  const data = JSON.parse(await privateText(path)) as ReviewConfig;
  assertLocalDatabase(data.database_url);
  if (!Number.isInteger(data.port) || data.port < 1024 || data.port > 65535) throw new Error("INVALID_PORT");
  // 同一 QA 可以持有多项任务，也允许多名 QA 转派。角色齐全与身份唯一是不同约束。
  if (!Array.isArray(data.identities) || data.identities.length < 3 || data.identities.length > 100) throw new Error("REVIEW_IDENTITIES_REQUIRED");
  for (const identity of data.identities) {
    if (!REVIEW_ROLES.includes(identity.actor?.role) || !identity.actor.id || !identity.actor.display_name ||
      !identity.actor.tenant_id || !/^[a-f0-9]{64}$/.test(identity.code_hash)) throw new Error("INVALID_IDENTITY");
  }
  for (const role of REVIEW_ROLES) {
    const ids = data.identities.filter(i => i.actor?.role === role);
    if (ids.length < 1) throw new Error("INVALID_IDENTITY");
  }
  if (new Set(data.identities.map(i => i.actor.id)).size !== data.identities.length || new Set(data.identities.map(i => i.code_hash)).size !== data.identities.length) throw new Error("DUPLICATE_IDENTITY");
  for(const [files,code] of [[data.phase_plan_review_files,"PHASE_PLAN_REVIEW_FILES_INVALID"],
    [data.github_phase_plan_review_files,"GITHUB_PHASE_PLAN_REVIEW_FILES_INVALID"],
    [data.wording_review_files,"WORDING_REVIEW_FILES_INVALID"],
    [data.r6_post_replay_evidence_files,"R6_POST_REPLAY_EVIDENCE_FILES_INVALID"],
    [data.native_replay_review_files,"NATIVE_REPLAY_REVIEW_FILES_INVALID"],[data.forecast_review_files,"FORECAST_REVIEW_FILES_INVALID"]] as const){
    if(files!==undefined&&(!Array.isArray(files)||files.length>16||
      !files.every(name=>typeof name==="string"&&name.length>=1&&name.length<=1024)||new Set(files).size!==files.length))throw new Error(code);
  }
  return data;
}
