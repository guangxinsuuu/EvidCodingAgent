import { readFileSync } from "node:fs";
import type {InstalledCheckBaselineReview} from "../check-binding.js";
import { freezeInstalledContract } from "../planning-capability-registry.js";
import { digest, requireThat, type Json } from "../types.js";

const capabilityDirectory = new URL("../../../../protocols/verify-agent/capabilities/", import.meta.url);
function readContract(name: string): Json {
  return freezeInstalledContract(JSON.parse(readFileSync(new URL(name, capabilityDirectory), "utf8")) as Json);
}

/** 本地客服包的原合同保留原身份。阶段模块、可信交接工具和 Runtime 共享这份安装来源。 */
export const capabilityContract = readContract("commercial-decision.v1.json");
export const capabilityContractDigest = digest(capabilityContract);
export const phaseContract = readContract("phase-review-plan.v2.json");

// 从安装目录登记实际产品基线。旧的纯函数夹具合同继续独立固定原始入口，
// 新登记只认经过兼容性对照的同一仓库、树、提交与入口字节。
const baselineReview=readContract("commercial-decision-baseline-review.v1.json");
const hex=(value:unknown,length:number)=>typeof value==="string"&&value.length===length&&/^[a-f0-9]+$/.test(value);
requireThat(baselineReview.schema_version===1&&baselineReview.authority==="LOCAL_COMPONENT_PLANNING"&&
  baselineReview.contract_digest===capabilityContractDigest&&baselineReview.product_id==="evid-support"&&
  baselineReview.repository_url==="https://github.com/guangxinsuuu/EvidSupportSUT.git"&&
  baselineReview.source_path==="src/genai_support/integrations/commercial.py"&&
  Array.isArray(baselineReview.baseline_commits)&&baselineReview.baseline_commits.length>0&&
  baselineReview.baseline_commits.every(commit=>hex(commit,40))&&
  new Set(baselineReview.baseline_commits).size===baselineReview.baseline_commits.length&&
  hex(baselineReview.baseline_tree,40)&&hex(baselineReview.source_sha256,64)&&
  hex(baselineReview.compatibility_evidence_sha256,64)&&baselineReview.execution_authorized===false,
  "COMMERCIAL_BASELINE_REVIEW_INVALID");
export const commercialBaselineReview=baselineReview as unknown as InstalledCheckBaselineReview;
export const commercialBaselineReviewDigest=digest(baselineReview);
