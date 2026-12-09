import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {digest,type PhaseResultSourcePort,type PhaseResultReviewBundle} from "@egap/verify-runtime/review-inputs";
import {authorizePhaseResultTask} from "./phase-result-task.js";
import {RegisteredPhaseResults,McpPhaseResultReader} from "./phase-result-mcp.js";
import type {ArchiveRead} from "./evidence-mcp.js";

/**
 * Runtime 的来源授权走受信 registry，实际 READ 走本机 MCP HTTP。
 * identity 冻结安装侧实现及结果绑定，不包含临时监听端口和 bearer；合法重启
 * 可以换进程/端口，但不能换结果、规则或适配器实现后继续旧预算身份。
 */
export class McpPhaseResultSource implements PhaseResultSourcePort {
  readonly identity;
  private readonly boundTask:PhaseResultReviewBundle;
  constructor(private readonly registry:RegisteredPhaseResults,private readonly reader:McpPhaseResultReader,
    boundTask:PhaseResultReviewBundle) {
    this.boundTask=structuredClone(boundTask);
    const modules=Object.fromEntries(["phase-result-mcp.js","phase-result-task.js","phase-result-source.js","evidence-mcp.js"].map(name=>
      [name,createHash("sha256").update(readFileSync(new URL(name,import.meta.url))).digest("hex")]));
    this.identity={kind:"LOCAL_PHASE_RESULT_MCP",protocol:"2025-06-18",binding_digest:digest(boundTask.phase_result_source),
      ...(boundTask.phase_result_source.review_profile?{review_profile:boundTask.phase_result_source.review_profile}:{}),
      adapter_build_sha256:digest(modules)};
  }
  async authorize(bundle:PhaseResultReviewBundle) {
    if(digest(bundle.phase_result_source)!==this.identity.binding_digest || digest(bundle)!==digest(this.boundTask))
      throw new Error("PHASE_RESULT_SOURCE_TASK_MISMATCH");
    return authorizePhaseResultTask(bundle,this.registry);
  }
  async read(input:ArchiveRead) {
    if(input.run_id!==this.boundTask.phase_result_source.review_run_id)throw new Error("PHASE_RESULT_SOURCE_RUN_MISMATCH");
    // MCP 再按材料摘要/行范围和最新来源权限检查。这里不缓存前一次 authorize。
    return this.reader.read(input);
  }
}
