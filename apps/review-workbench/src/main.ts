import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { loadHistoricalCase } from "./importer.js";
import { createReviewServer } from "./server.js";
import { ReviewStore } from "./store.js";
import { WorkflowStore } from "./workflow-store.js";
import { loadEvidenceArchive } from "./evidence-archive.js";
import {RepairApprovalStore} from "./repair-approvals.js";
import {installRepairReviews} from "./repair-review-installation.js";
import type {RepairResultReader} from "./repair-review-routes.js";
import {PhasePlanReviewStore} from "./phase-plan-reviews.js";
import {loadLocalPhasePlanReviewSource} from "./phase-plan-source.js";
import {loadGitHubPhasePlanReviewSource} from "./github-phase-plan-source.js";
import {loadGitHubPhaseResultReader,type GitHubPhaseResultReader} from "./github-phase-result-source.js";
import {WordingReviewStore} from "./wording-reviews.js";
import {loadLocalWordingReviewSource} from "./wording-review-source.js";
import {loadR6PostReplayReaders} from "./r6-post-replay-evidence.js";
import {loadNativeReplayReviewSource,type NativeReplayReviewSource} from "./native-replay-workbench.js";
import {loadFrozenForecastSource,visibleForecast,type FrozenForecastSource} from "./forecast-review-routes.js";

/**
 * 启动：私密配置 → v1/v2 审查 schema → 固定历史材料/原件登记 → 同源 HTTP。
 * Web 只登记请求，独立 evidence-worker 消费；页面刷新不触发模型或 Runtime 对账。
 */
export async function main(): Promise<void> {
  const config = await loadConfig(process.argv[2]);
  const r6PostReplayReaders = await loadR6PostReplayReaders(config.r6_post_replay_evidence_files ?? []);
  const nativeReplayReviews = new Map<string, NativeReplayReviewSource>();
  for (const filename of config.native_replay_review_files ?? []) {
    const source = await loadNativeReplayReviewSource(filename);
    if (nativeReplayReviews.has(source.run_id) ||
        !config.identities.some(({ actor }) => actor.role === "QA" && actor.tenant_id === source.tenant_id && actor.id === source.reviewer_actor_id))
      throw new Error("NATIVE_REPLAY_REVIEW_ASSIGNMENT_INVALID");
    nativeReplayReviews.set(source.run_id, source);
  }
  const store = new ReviewStore(config.database_url);
  const forecastReviews=new Map<string,FrozenForecastSource>();
  for(const file of config.forecast_review_files??[]){
    const source=await loadFrozenForecastSource(file);
    if(forecastReviews.has(source.run_id)||!config.identities.some(i=>visibleForecast(i.actor,source)))throw new Error("FORECAST_REVIEW_ASSIGNMENT_INVALID");
    forecastReviews.set(source.run_id,source);
  }
  const workflow = new WorkflowStore(store.pool);
  const repairs = config.repair_reviews === undefined ? undefined : new RepairApprovalStore(store.pool);
  const repairResults = new Map<string,RepairResultReader>();
  const phaseSources = [...(config.phase_plan_review_files ?? []).map(file => ({ file, load: loadLocalPhasePlanReviewSource })),
    ...(config.github_phase_plan_review_files ?? []).map(file => ({ file, load: loadGitHubPhasePlanReviewSource }))];
  const phasePlans = phaseSources.length ? new PhasePlanReviewStore(store.pool) : undefined;
  const phaseResults = new Map<string,GitHubPhaseResultReader>();
  const wordingReviews = config.wording_review_files?.length ? new WordingReviewStore(store.pool) : undefined;
  const origin = `http://127.0.0.1:${config.port}`;
  const app = createReviewServer(store,{origin,identities:config.identities,workflow,nativeReplayReviews,forecastReviews,...(repairs?{repairs,repairResults,r6PostReplayReaders}:{}),
    ...(phasePlans?{phasePlans,phaseResults}:{}),...(wordingReviews?{wordingReviews}:{})});
  try {
    await store.migrate();
    await workflow.migrate();
    const legacy = await loadHistoricalCase(resolve("."));
    await store.importCase(legacy);
    const actors = config.identities.map(i => i.actor).filter(a => a.tenant_id === legacy.tenant_id);
    await workflow.seedCase({ legacy, archive: await loadEvidenceArchive(resolve(".")), actors,
      owner_id: actors.find(a => a.role === "BUSINESS")!.id, qa_assignee_id: actors.find(a => a.role === "QA")!.id });
    if(repairs) {
      await repairs.migrate();
      await installRepairReviews(repairs,config.repair_reviews,config.identities,repairResults);
    }
    if(phasePlans) {
      await phasePlans.migrate();
      for(const {file,load} of phaseSources) {
        const source=await load(file);
        if(!config.identities.some(({actor})=>actor.role==="QA"&&actor.tenant_id===source.tenant_id&&actor.id===source.reviewer_actor_id))
          throw new Error("PHASE_PLAN_REVIEW_QA_REQUIRED");
        const id=await phasePlans.install(source);
        if(load===loadGitHubPhasePlanReviewSource)phaseResults.set(id,await loadGitHubPhaseResultReader(file,source));
      }
    }
    if(wordingReviews) {
      await wordingReviews.migrate();
      for(const filename of config.wording_review_files!) {
        const source=await loadLocalWordingReviewSource(filename);
        if(!config.identities.some(({actor})=>actor.role==="QA"&&actor.tenant_id===source.tenant_id&&actor.id===source.reviewer_actor_id))
          throw new Error("WORDING_REVIEW_QA_REQUIRED");
        await wordingReviews.install(source);
      }
    }
    await app.listen({ host: "127.0.0.1", port: config.port });
  } catch (error) { await app.close(); await store.close(); throw error; }
  let closing = false;
  const stop = async (): Promise<void> => {
    if (closing) return; closing = true;
    const deadline = setTimeout(() => process.exit(1), 5_000); deadline.unref();
    try { await app.close(); await store.close(); } finally { clearTimeout(deadline); }
  };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  process.stdout.write(JSON.stringify({ event: "listening", address: origin, scope: "LOCAL_HISTORICAL_REVIEW", agent_dispatch: false }) + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { process.stderr.write("Review workbench startup failed; verify private configuration, database, and pinned report.\n"); process.exitCode = 1; });
}
