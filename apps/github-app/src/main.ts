import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { installedBusinessPack, ProjectReviewAdmission, Runtime, type Limits, type RegisteredReviewProject,
  type RuntimeConfig } from "@egap/verify-runtime";
import { createVerifyServer } from "@egap/verify-runtime/server";
import { isFinalTargetBranch,ProtectedFinalStore } from "@egap/verify-runtime/protected-final";
import {parseActiveReleaseKeys,ProtectedFinalReleaseApprovals} from "@egap/verify-runtime/protected-final-release";
import {assessActiveFinalBranchRules,auditFinalBranchProtection} from "./branch-policy.js";
import {dispatchGitHubFinalPublication} from "./final-publication.js";
import { GitHubAppError } from "./errors.js";
import { GitHubClient, GitHubProtectionObserver, publicWebhookUrl, type GitHubRepositoryRegistration } from "./github.js";
import { localGraphDriver } from "./graph-driver.js";
import { GitHubInbox } from "./inbox.js";
import { refreshNextPullRequest, type IntakeProject } from "./intake-worker.js";
import {auditLiveAdvisory} from "./live-audit.js";
import { evidenceWorkbenchOrigin, GitHubNativeR6Checks } from "./native-evidence-check.js";
import { previewNativeR6Evidence, readNativeR6Audit } from "./native-evidence-preview.js";
import { loadR6PostReplayReaders } from "../../review-workbench/dist/r6-post-replay-evidence.js";
import { loadNativeReplayComparison } from "../../review-workbench/dist/native-replay-comparison-source.js";
import { loadNativeReplayReviewSource } from "../../review-workbench/dist/native-replay-workbench.js";
import { previewGitHubNativePhaseResult, readGitHubNativePhaseResult } from "./native-phase-result.js";
import { previewGitHubReplayFinding, previewGitHubReplayRepairBrief } from "./native-replay-finding.js";
import { previewGitHubReplayResult } from "./native-replay-preview.js";
import { previewCurrentPhasePlan, readCurrentPhasePlanForQA } from "./phase-preview.js";
import { createPhaseQAReader } from "./phase-qa-reader.js";
import { createGitHubPhaseFindingReader, previewGitHubRepairBrief, previewGitHubRepairDraft } from "./phase-result-finding.js";
import { runGitHubPhaseResultReview } from "./phase-result-review.js";
import {auditGitHubFinalChecks,auditGitHubFinalReservation,parseFinalPreviewRequest,previewGitHubFinal,qualifyGitHubFinal,
  reconcileGitHubFinalPublication} from "./final-preview.js";
import { GitHubPublicationStore } from "./publication-store.js";
import { publishNextAdvisory } from "./publication-worker.js";
import { GitHubReleaseAssembler,previewPullRequest,type ReviewRequestTemplate } from "./review-assembly.js";
import { GitHubReviewStore } from "./review-store.js";
import { cancelSupersededReview, planNextReview, type PlanningProject } from "./review-worker.js";
import { createGitHubApp } from "./server.js";
import { advisoryInstallManifest } from "./install-manifest.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));

interface ProjectConfig {
  readonly tenant_id: string;
  readonly project_id: string;
  readonly product_id: string;
  readonly business_pack_id: string;
  readonly business_pack_revision?: string;
  readonly repository: GitHubRepositoryRegistration;
  readonly target_refs: readonly string[];
  readonly comparison: RegisteredReviewProject["comparison"];
  readonly request: ReviewRequestTemplate;
  readonly change_intents_file?: string;
  readonly evidence_workbench_origin?: string;
  readonly phase_planning: boolean;
  readonly post_reevaluation_planning?: boolean;
  readonly allow_draft_advisory?: boolean;
  readonly planning_prerequisite_reads?: RuntimeConfig["planningPrerequisiteReads"];
  readonly limits: Limits;
}

interface PhaseQAReaderGrantConfig {
  readonly repository_id: string;
  readonly pull_request: number;
  readonly token_file: string;
  readonly native_result?: { config_file: string; permit_id: string; permit_reader_dsn_file: string };
  readonly native_repair?: { token_file: string; finding_ref: string };
  readonly native_replay_repair?: { token_file: string; finding_ref: string; review_config_file: string };
}

const scopedFindingRef = /^finding:[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const replayFindingRef = /^replay-finding:[a-f0-9]{64}$/;

interface AppConfig {
  readonly app_id: string;
  readonly app_private_key_file: string;
  readonly webhook_secret_file: string;
  readonly runtime_token_key_file: string;
  readonly database_url_file: string;
  readonly model: RuntimeConfig["model"];
  readonly registry_python?: string;
  readonly graph_python?: string;
  readonly installed_platform_commit?: string;
  readonly port?: number;
  readonly qa_phase_reader?: { port: number; grants: readonly PhaseQAReaderGrantConfig[] };
  readonly projects: readonly ProjectConfig[];
}

async function privateText(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 128 * 1024)
      throw new GitHubAppError("GITHUB_PRIVATE_CONFIG_REQUIRED");
    // 同一 fd 检查和读取，避免符号链接及检查与读取之间替换文件。
    const bytes = Buffer.alloc(128 * 1024 + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === bytes.length) throw new GitHubAppError("GITHUB_PRIVATE_CONFIG_TOO_LARGE");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)).trim();
  } finally { await file.close(); }
}

async function workerLoop(name: string, signal: AbortSignal, step: () => Promise<boolean>): Promise<void> {
  while (!signal.aborted) {
    let didWork = false;
    try { didWork = await step(); }
    catch { process.stderr.write(JSON.stringify({ worker: name, status: "RETRY_PENDING" }) + "\n"); }
    if (!didWork && !signal.aborted) await delay(750, undefined, { signal }).catch(() => {});
  }
}

async function loadAppConfig(filename:string):Promise<AppConfig> {
  const config=JSON.parse(await privateText(filename)) as AppConfig;
  if(!config||!Array.isArray(config.projects)||config.projects.length<1||
    config.projects.some(project=>!project||
      (project.change_intents_file!==undefined&&(typeof project.change_intents_file!=="string"||!project.change_intents_file.trim()))||
      (project.allow_draft_advisory!==undefined&&typeof project.allow_draft_advisory!=="boolean")||
      (project.post_reevaluation_planning!==undefined&&typeof project.post_reevaluation_planning!=="boolean")||
      (project.post_reevaluation_planning===true&&(project.phase_planning!==true||project.product_id!=="evid-support"))||
      (project.planning_prerequisite_reads!==undefined&&project.planning_prerequisite_reads!=="SINGLE_WINDOW_V1"))||
    (config.installed_platform_commit!==undefined&&(typeof config.installed_platform_commit!=="string"||
      !/^[a-f0-9]{40}$/.test(config.installed_platform_commit)||config.installed_platform_commit==="0".repeat(40)))||
    (config.port!==undefined&&(!Number.isInteger(config.port)||config.port<0||config.port>65_535)))
    throw new GitHubAppError("GITHUB_APP_CONFIG_INVALID");
  for (const project of config.projects) {
    if (project.evidence_workbench_origin === undefined) continue;
    if (typeof project.evidence_workbench_origin !== "string") throw new GitHubAppError("GITHUB_APP_CONFIG_INVALID");
    evidenceWorkbenchOrigin(project.evidence_workbench_origin);
  }
  const reader = config.qa_phase_reader;
  if (reader !== undefined && (!reader || !Number.isSafeInteger(reader.port) || reader.port < 1024 || reader.port > 65_535 ||
    reader.port === (config.port ?? 4180) || !Array.isArray(reader.grants) || reader.grants.length < 1 || reader.grants.length > 16 ||
    reader.grants.some(grant => {
      if (!grant || !Number.isSafeInteger(grant.pull_request) || grant.pull_request < 1 ||
          typeof grant.token_file !== "string" || !grant.token_file.trim()) return true;
      const projects = config.projects.filter(project => project.repository.repository_id === grant.repository_id && project.phase_planning);
      if (projects.length !== 1) return true;
      const result = grant.native_result;
      const repair = grant.native_repair;
      const replay = grant.native_replay_repair;
      if (replay !== undefined && (result || repair || projects[0]!.product_id !== "evid-support" ||
          projects[0]!.post_reevaluation_planning !== true || !replay || Object.keys(replay).length !== 3 ||
          [replay.token_file, replay.review_config_file].some(value => typeof value !== "string" || !value.trim()) ||
          typeof replay.finding_ref !== "string" || !replayFindingRef.test(replay.finding_ref))) return true;
      if (repair !== undefined && (!result || !repair || Object.keys(repair).length !== 2 ||
          typeof repair.token_file !== "string" || !repair.token_file.trim() ||
          typeof repair.finding_ref !== "string" || !scopedFindingRef.test(repair.finding_ref))) return true;
      return result !== undefined && (projects[0]!.product_id !== "evid-support" || !result || Object.keys(result).length !== 3 ||
        [result.config_file, result.permit_reader_dsn_file].some(value => typeof value !== "string" || !value.trim()) ||
        typeof result.permit_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(result.permit_id));
    })))
    throw new GitHubAppError("GITHUB_QA_READER_CONFIG_INVALID");
  return config;
}

function projectAdmission(project:ProjectConfig,repositoryUrl:string) {
  return new ProjectReviewAdmission({tenant_id:project.tenant_id,project_id:project.project_id,product_id:project.product_id,
    comparison:project.comparison,business_pack:installedBusinessPack(project.business_pack_id,project.business_pack_revision),
    repository:{kind:"GITHUB_PULL_REQUEST",installation_id:project.repository.installation_id,
      repository_id:project.repository.repository_id,allowed_target_refs:project.target_refs,repository_url:repositoryUrl}});
}

/** 部署配置是产品包与 PR 意图目录的唯一入口。Workbench/候选均无法指定这些文件。 */
async function buildAssembler(config:AppConfig,configFilename:string,project:ProjectConfig,github:GitHubClient,scratchDirectory:string) {
  const python=config.registry_python??join(root,"tools","registry",".venv","bin","python");
  if(!isAbsolute(python))throw new GitHubAppError("GITHUB_PYTHON_PATH_MUST_BE_ABSOLUTE");
  const changeIntents=project.change_intents_file===undefined?undefined:
    JSON.parse(await privateText(resolve(dirname(configFilename),project.change_intents_file)));
  const admission=projectAdmission(project,github.repositoryUrl);
  const assembler=new GitHubReleaseAssembler({admission,source:github,request:project.request,phasePlanning:project.phase_planning,
    python,scratchDirectory,changeIntents,...(project.allow_draft_advisory===true?{allowDraftAdvisory:true}:{}),
    ...(project.post_reevaluation_planning===true?{postReevaluationPlanning:true}:{}),
    ...(project.planning_prerequisite_reads?{planningPrerequisiteReads:project.planning_prerequisite_reads}:{}),
    ...(config.installed_platform_commit?{installedPlatformCommit:config.installed_platform_commit}:{})});
  return {admission,assembler};
}

async function openPrCommand(configFile: string, selector: string) {
  const match = /^([1-9][0-9]{0,19})\/([1-9][0-9]{0,15})$/.exec(selector);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new GitHubAppError("GITHUB_PREVIEW_PR_USAGE", 400);
  const filename = resolve(configFile), config = await loadAppConfig(filename);
  const projects = config.projects.filter(project => project.repository.repository_id === match[1]);
  if (projects.length !== 1) throw new GitHubAppError("GITHUB_PREVIEW_REPOSITORY_NOT_REGISTERED", 409);
  const project = projects[0]!, pem = await privateText(resolve(dirname(filename), config.app_private_key_file));
  return { filename, config, project, pullRequest: Number(match[2]), github: new GitHubClient(config.app_id, pem, project.repository) };
}

/** 预览共用登记仓库和只读 App 令牌，原生结果还需操作员提供固定许可和审计配置。 */
async function previewPr(args:string[],kind:"inputs"|"qa"|"r6-evidence"|"r6-replay-result"|"r6-replay-finding"|"native-phase-result"|"native-repair-draft"|"native-repair-brief"="inputs") {
  const repair = kind === "native-repair-draft" || kind === "native-repair-brief";
  const readsNative = kind === "native-phase-result" || repair;
  const readsReplay = kind === "r6-replay-result" || kind === "r6-replay-finding";
  const r6Source = args[4] === "--result-config" || args[4] === "--github-result-config";
  const argsValid=readsReplay ?
    args.length===8 && args[4]==="--comparison-config" && Boolean(args[5]) &&
      args[6]==="--evidence-sha256" && /^[a-f0-9]{64}$/.test(args[7]??"") :
    kind==="r6-evidence"?(
    r6Source && Boolean(args[5]) && (args.length === 6 ||
      args.length === 8 && args[6] === "--post-replay-config" && Boolean(args[7]))
  ):
    readsNative ? (repair ? args.length === 12 && args[10] === "--finding-ref" &&
      scopedFindingRef.test(args[11] ?? "") : args.length === 10) &&
      args[4]==="--native-config"&&Boolean(args[5])&&
      args[6]==="--permit-id"&&Boolean(args[7])&&args[8]==="--permit-reader-dsn-file"&&Boolean(args[9]):
    args.length===4;
  if(!argsValid||args[0]!=="--config"||!args[1]||args[2]!=="--pull-request"||!args[3])
    throw new GitHubAppError("GITHUB_PREVIEW_PR_USAGE",400);
  const { filename, config, project, pullRequest, github } = await openPrCommand(args[1], args[3]);
  const scratchDirectory=await mkdtemp(join(tmpdir(),"egap-pr-preview-"));
  try {
    const {admission,assembler}=await buildAssembler(config,filename,project,github,scratchDirectory);
    if(kind==="inputs") {
      process.stdout.write(JSON.stringify(await previewPullRequest(assembler,github,pullRequest))+"\n");
      return;
    }
    if(kind==="r6-evidence") {
      const resultFile=resolve(args[5]!);
      // 附加来源由操作员安装。预览保留本地或 PR 修复的归属，只有审批和候选均匹配才读原件。
      const replay=args[7]?(await loadR6PostReplayReaders([resolve(args[7])])).values().next().value:undefined;
      process.stdout.write(JSON.stringify(await previewNativeR6Evidence(assembler,github,pullRequest,
        ()=>readNativeR6Audit(resultFile,args[4]==="--github-result-config"?"github":"local"),replay))+"\n");
      return;
    }
    // QA 读取现有 App/Runtime 账本。查询不迁移数据库、创建审查、启动模型或写 Check。
    const inbox=new GitHubInbox(await privateText(resolve(dirname(filename),config.database_url_file)));
    try {
      if (readsReplay) {
        const comparison = await loadNativeReplayComparison(resolve(args[5]!), args[7]!);
        if (!comparison.github) throw new GitHubAppError("GITHUB_R6_REPLAY_RESULT_SOURCE_REQUIRED",409);
        const readPlan = () => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, pullRequest);
        const readComparison = async () => ({ result: await comparison.read(), parent_bundle_sha256: String(comparison.plan.bundle_digest) });
        const result = kind === "r6-replay-finding" ? await previewGitHubReplayFinding(inbox, readPlan, readComparison) :
          await previewGitHubReplayResult(readPlan, readComparison);
        process.stdout.write(JSON.stringify(result)+"\n");
        return;
      }
      if (readsNative) {
        const readPlan = () => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, pullRequest);
        const readOriginal = () => readGitHubNativePhaseResult(resolve(args[5]!), args[7]!, resolve(args[9]!));
        // 草案只投影同一份当前证据和已登记 Finding，无修复授权副作用。
        const prepare = kind === "native-repair-brief" ? previewGitHubRepairBrief : previewGitHubRepairDraft;
        const result = repair ? await prepare(inbox, admission, assembler.scope, args[11]!, readPlan, readOriginal) :
          await previewGitHubNativePhaseResult(readPlan, readOriginal);
        process.stdout.write(JSON.stringify(result)+"\n");
        return;
      }
      process.stdout.write(JSON.stringify(await previewCurrentPhasePlan(inbox,github,admission,assembler.scope,pullRequest))+"\n");
    } finally {await inbox.close();}
  } finally {await rm(scratchDirectory,{recursive:true,force:true});}
}

/** 操作员从当前 PR 选择一次已结算的原许可。结果审查独立记账，与 Check 发布入口分离。 */
async function reviewNativePhaseResult(args: string[]) {
  const [mode, ...rest] = args;
  const usage = () => new GitHubAppError("GITHUB_PHASE_RESULT_REVIEW_USAGE", 400);
  if (mode !== "intake" && mode !== "investigate" && mode !== "recover") throw usage();
  let values;
  try {
    values = parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      config: { type: "string" }, "pull-request": { type: "string" }, "native-config": { type: "string" },
      "permit-id": { type: "string" }, "permit-reader-dsn-file": { type: "string" },
      "recovery-call-id": { type: "string" } } }).values;
  } catch { throw usage(); }
  const { config: configPath, "pull-request": selector, "native-config": nativeConfig,
    "permit-id": permitId, "permit-reader-dsn-file": readerFile, "recovery-call-id": recoveryCallId } = values;
  if (!configPath || !selector || !nativeConfig || !permitId || !readerFile ||
      (mode === "recover") !== Boolean(recoveryCallId)) throw usage();
  const { filename, config, project, pullRequest, github } = await openPrCommand(configPath, selector);
  if (!project.phase_planning || project.product_id !== "evid-support") throw usage();
  const installationFile = resolve(nativeConfig), reader = resolve(readerFile);
  const databaseUrl = await privateText(resolve(dirname(filename), config.database_url_file));
  const inbox = new GitHubInbox(databaseUrl);
  const scratch = await mkdtemp(join(tmpdir(), "egap-github-result-review-"));
  try {
    const { admission, assembler } = await buildAssembler(config, filename, project, github, scratch);
    const value = await runGitHubPhaseResultReview({ inbox, databaseUrl, project: admission, scope: assembler.scope,
      installationFile, permitId, model: config.model,
      graphPython: config.graph_python ?? join(root, "services", "verify-agent", ".venv", "bin", "python"),
      readPlan: () => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, pullRequest),
      readOriginal: () => readGitHubNativePhaseResult(installationFile, permitId, reader, true) },
    mode === "recover" ? { recovery_call_id: recoveryCallId! } : mode);
    process.stdout.write(JSON.stringify(value) + "\n");
  } finally {
    await inbox.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** 仅操作员命令可触发 R6 Check，Webhook 与模型均无法提供批准摘要或提交 Check 内容。 */
async function nativeR6Check(args: string[]) {
  const [mode, ...rest] = args;
  const usage = () => new GitHubAppError("GITHUB_NATIVE_R6_CHECK_USAGE", 400);
  if (mode !== "prepare" && mode !== "publish" && mode !== "reconcile" && mode !== "audit") throw usage();
  const readback = mode === "reconcile" || mode === "audit";
  let values;
  try {
    values = parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      config: { type: "string" }, "pull-request": { type: "string" }, "result-config": { type: "string" },
      "github-result-config": { type: "string" }, "post-replay-config": { type: "string" },
      "approval-sha256": { type: "string" }, "webhook-url": { type: "string" }, delivery: { type: "string" },
    } }).values;
  } catch { throw usage(); }
  const { config: path, "pull-request": selector, "result-config": resultFile, "approval-sha256": approval,
    "github-result-config": githubResultFile, "post-replay-config": replayFile, "webhook-url": webhookUrl, delivery } = values;
  const evidenceFile = githubResultFile ?? resultFile;
  if (!path || !selector || (readback ? evidenceFile !== undefined : !evidenceFile ||
      (githubResultFile !== undefined && resultFile !== undefined)) ||
      (replayFile !== undefined && (!replayFile || readback || !githubResultFile)) ||
      (mode === "prepare" ? approval !== undefined : !approval || !/^[a-f0-9]{64}$/.test(approval))) throw usage();
  if (!readback && !githubResultFile) throw new GitHubAppError("GITHUB_NATIVE_R6_PR_REPAIR_REQUIRED", 409);
  if (mode === "audit" ? !webhookUrl || !delivery || !/^[1-9][0-9]{0,19}$/.test(delivery) :
    webhookUrl !== undefined || delivery !== undefined) throw usage();
  const { filename, config, project, pullRequest, github } = await openPrCommand(path, selector);
  const inbox = new GitHubInbox(await privateText(resolve(dirname(filename), config.database_url_file)));
  try {
    const checks = new GitHubNativeR6Checks(inbox, github, { app_id: config.app_id, pull_request: pullRequest,
      installation_id: project.repository.installation_id, repository_id: project.repository.repository_id,
      scope_sha256: projectAdmission(project, github.repositoryUrl).scopeDigest }, project.evidence_workbench_origin);
    if (mode === "audit") {
      const result = await checks.auditLive(approval!, await github.readDeliveryProof(delivery!, webhookUrl!));
      process.stdout.write(JSON.stringify(result) + "\n");
      if (result.status !== "GITHUB_LIVE_R6_EVIDENCE_VERIFIED") process.exitCode = 2;
      return;
    }
    if (mode === "reconcile") {
      const result = await checks.reconcile(approval!);
      process.stdout.write(JSON.stringify(result) + "\n");
      if (result.remote_observation !== "READBACK_VERIFIED") process.exitCode = 2;
      return;
    }
    const scratch = await mkdtemp(join(tmpdir(), "egap-r6-check-"));
    try {
      const { assembler } = await buildAssembler(config, filename, project, github, scratch);
      // prepare 和 publish 都重读准确原件。reconcile/audit 只使用派发时冻结的身份与 Check 请求。
      const replay = replayFile ? (await loadR6PostReplayReaders([resolve(replayFile)])).values().next().value : undefined;
      const evidence = await previewNativeR6Evidence(assembler, github, pullRequest,
        () => readNativeR6Audit(resolve(githubResultFile!), "github"), replay);
      const result = mode === "prepare" ? await checks.prepare(evidence) : await checks.publish(evidence, approval!);
      process.stdout.write(JSON.stringify(result) + "\n");
      if (mode === "publish" && !result.check_published) process.exitCode = 2;
    } finally { await rm(scratch, { recursive: true, force: true }); }
  } finally { await inbox.close(); }
}

/** 配置前先核对精确的安装范围。只读 PEM 文件，输出可填入 projects[].repository 的公开身份。 */
async function discoverInstallation(args:string[]) {
  let values;
  try {
    values=parseArgs({args,strict:true,allowPositionals:false,options:{
      "app-id":{type:"string"},"private-key-file":{type:"string"},repository:{type:"string"},"repository-id":{type:"string"},
    }}).values;
  } catch {throw new GitHubAppError("GITHUB_DISCOVER_INSTALLATION_USAGE",400);}
  const {"app-id":appId,"private-key-file":keyFile,repository,"repository-id":repositoryId}=values;
  const [owner,name,...extra]=repository?.split("/")??[];
  if(!appId||!keyFile||!repositoryId||!owner||!name||extra.length)
    throw new GitHubAppError("GITHUB_DISCOVER_INSTALLATION_USAGE",400);
  const result=await GitHubClient.discoverInstallation(appId,await privateText(resolve(keyFile)),
    {owner,name,repository_id:repositoryId});
  process.stdout.write(JSON.stringify(result)+"\n");
}

/** 运维读取现有真实 ping 的结果。按 App 验证传输，仓库安装与正常 PR 回路由 preflight 单独核对。 */
async function verifyWebhookPing(args:string[]) {
  if(args.length!==6||args[0]!=="--config"||args[2]!=="--webhook-url"||args[4]!=="--delivery"||!/^[1-9][0-9]{0,19}$/.test(args[5]!))
    throw new GitHubAppError("GITHUB_VERIFY_PING_USAGE",400);
  const filename=resolve(args[1]!),config=await loadAppConfig(filename);
  const [pem,webhookSecret]=await Promise.all([privateText(resolve(dirname(filename),config.app_private_key_file)),
    privateText(resolve(dirname(filename),config.webhook_secret_file))]);
  const github=new GitHubClient(config.app_id,pem,config.projects[0]!.repository);
  process.stdout.write(JSON.stringify(await github.readWebhookPing(args[5]!,args[3]!,webhookSecret))+"\n");
}

/** 只用于实际部署前的安装核对，既不启动 Worker，也不写 GitHub Check 或 PostgreSQL。 */
async function preflight(args:string[]) {
  const delivery=args.length===6&&args[4]==="--delivery"?/^([1-9][0-9]{0,19})\/([1-9][0-9]{0,19})$/.exec(args[5]!):null;
  if(args[0]!=="--config"||args[2]!=="--webhook-url"||(args.length!==4&&!delivery))
    throw new GitHubAppError("GITHUB_PREFLIGHT_USAGE");
  const filename=resolve(args[1]!),webhookUrl=publicWebhookUrl(args[3]!).href;
  const config=await loadAppConfig(filename);
  const [pem,webhookSecret]=await Promise.all([
    privateText(resolve(dirname(filename),config.app_private_key_file)),
    privateText(resolve(dirname(filename),config.webhook_secret_file)),
  ]);
  if(Buffer.byteLength(webhookSecret)<32||Buffer.byteLength(webhookSecret)>1024)
    throw new GitHubAppError("INVALID_WEBHOOK_SECRET");
  const seen=new Set<string>();
  const clients=config.projects.map(project=>{
    const client=new GitHubClient(config.app_id,pem,project.repository);
    const scoped=projectAdmission(project,client.repositoryUrl);
    const key=`${project.repository.installation_id}:${project.repository.repository_id}`;
    if(seen.has(key))throw new GitHubAppError("GITHUB_DUPLICATE_REPOSITORY_REGISTRATION");
    seen.add(key);
    return {project_id:scoped.profile.project_id,scope:scoped.scopeDigest,repository:project.repository,client};
  });
  if(delivery) {
    await clients[0]!.client.verifyWebhookConfiguration(webhookUrl);
    for(const entry of clients)await entry.client.verifyInstallation();
    const matching=clients.filter(entry=>entry.repository.repository_id===delivery[1]);
    if(matching.length!==1)throw new GitHubAppError("GITHUB_AUDIT_REPOSITORY_NOT_REGISTERED");
    const project=matching[0]!;
    const proof=await project.client.readDeliveryProof(delivery[2]!,webhookUrl);
    const inbox=new GitHubInbox(await privateText(resolve(dirname(filename),config.database_url_file)));
    try {
      const audit=await auditLiveAdvisory(inbox,project.client,project.scope,proof);
      process.stdout.write(JSON.stringify(audit)+"\n");
      if(audit.status!=="GITHUB_LIVE_ADVISORY_VERIFIED")process.exitCode=2;
    } finally {await inbox.close();}
    return;
  }
  // Webhook 和仓库访问是独立条件。诊断全部已配置的项目，避免第一个缺项隐藏其他阻塞。
  const code=(error:unknown)=>error instanceof GitHubAppError?error.code:"GITHUB_PREFLIGHT_UNAVAILABLE";
  const webhook=await clients[0]!.client.inspectWebhookConfiguration(webhookUrl).catch(error=>({
    configuration:"UNVERIFIED",issues:[code(error)],delivery_verified:false}));
  const projects=[];
  for(const entry of clients) {
    try {projects.push({project_id:entry.project_id,...await entry.client.verifyInstallation()});}
    catch(error) {
      const errorCode=code(error);
      const scopeEvidence=["GITHUB_SOURCE_UNAVAILABLE","GITHUB_PREFLIGHT_APP_CAPABILITY_MISSING"].includes(errorCode)?
        await entry.client.inspectInstallationScope():null;
      projects.push({project_id:entry.project_id,installation_id:entry.repository.installation_id,
        repository_id:entry.repository.repository_id,error_code:errorCode,...(scopeEvidence?{scope_evidence:scopeEvidence}:{})});
    }
  }
  const blocked=webhook.issues.length>0||projects.some(project=>"error_code" in project);
  process.stdout.write(JSON.stringify({status:blocked?"GITHUB_INSTALLATION_PREFLIGHT_GAPS":"GITHUB_INSTALLATION_PREFLIGHT_OK",
    scope:"ADVISORY_PLANNING",webhook,projects,check_published:false,release_authorized:false})+"\n");
  if(blocked)process.exitCode=2;
}

/** 所有 Final 入口按部署选择唯一安装、项目和目标分支。历史回读只需要这一层登记信息。 */
async function loadFinalRegistration(filename:string,requestFile:string) {
  const [config,source]=await Promise.all([loadAppConfig(filename),privateText(requestFile)]);
  const request=parseFinalPreviewRequest(JSON.parse(source));
  const scope=request.expected_scope;
  const target=request.expected_scope.github_target!;
  const scoped=config.projects.filter(project=>project.repository.installation_id===target.installation_id&&
    project.repository.repository_id===target.repository_id);
  if(config.app_id!==target.app_id||scoped.length!==1)throw new GitHubAppError("GITHUB_FINAL_PREVIEW_INSTALLATION_MISMATCH",403);
  const entry=scoped[0]!;
  if(scope.tenant_id!==entry.tenant_id||scope.project_id!==entry.project_id||!entry.target_refs.includes(target.target_ref))
    throw new GitHubAppError("GITHUB_FINAL_PREVIEW_PROJECT_MISMATCH",403);
  return {config,request,entry};
}

/** 实时预检与准备使用独立只读 Registry 和原咨询 App 客户端，历史回读无需访问两者。 */
async function loadFinalSubject(filename:string,requestFile:string) {
  const {config,request,entry}=await loadFinalRegistration(filename,requestFile);
  const [pem,dsn]=await Promise.all([privateText(resolve(dirname(filename),config.app_private_key_file)),
    privateText(resolve(dirname(requestFile),request.final_database_url_file))]);
  const github=new GitHubClient(config.app_id,pem,entry.repository);
  return {config,request,entry,github,project:projectAdmission(entry,github.repositoryUrl),final:new ProtectedFinalStore(dsn)};
}

/** 只读预检使用独立 Final Registry 连接。日常评审 Worker 无需接触这一套配置。 */
async function finalPreview(args:string[],mode:"preview"|"qualify"|"audit-checks"="preview") {
  if(args.length!==4||args[0]!=="--config"||args[2]!=="--request")throw new GitHubAppError("GITHUB_FINAL_PREVIEW_USAGE");
  const {request,project,github,final}=await loadFinalSubject(resolve(args[1]!),resolve(args[3]!));
  try {
    const result=mode==="audit-checks"?await auditGitHubFinalChecks(request,project,github,final):
      mode==="qualify"?await qualifyGitHubFinal(request,project,github,final):await previewGitHubFinal(request,project,github,final);
    process.stdout.write(JSON.stringify(result)+"\n");
    if(!["GITHUB_FINAL_SHADOW_MATCHED","GITHUB_FINAL_QUALIFICATION_OBSERVED","GITHUB_FINAL_NO_PASSING_CHECK_OBSERVED"].includes(result.status))
      process.exitCode=2;
  } finally {await final.close();}
}

/** 已登记安装和目标 → Metadata-read → 对照期望的 Check 发布者。无发布者参数仅观测旧规则。 */
async function finalBranchPolicy(args:string[]) {
  const [configFlag,name,repositoryFlag,repositoryId,targetFlag,targetRef,modeFlag,mode,publisherFlag,publisher,protectionFlag,
    observerFlag,observerFile]=args;
  const auditProtection=(args.length===11||args.length===13)&&protectionFlag==="--audit-protection";
  const observerSupplied=args.length===13&&observerFlag==="--observer-token-file"&&Boolean(observerFile?.trim());
  if((args.length!==8&&((args.length!==10&&!auditProtection)||publisherFlag!=="--publisher-app-id"||!publisher||!/^[1-9][0-9]{0,19}$/.test(publisher)))||
    (args.length===13&&!observerSupplied)||
    configFlag!=="--config"||repositoryFlag!=="--repository-id"||targetFlag!=="--target-ref"||
    modeFlag!=="--mode"||!repositoryId||!/^[1-9][0-9]{0,19}$/.test(repositoryId)||!isFinalTargetBranch(targetRef)||
    (mode!=="PULL_REQUEST_TEST_MERGE"&&mode!=="MERGE_GROUP"))throw new GitHubAppError("GITHUB_FINAL_BRANCH_POLICY_USAGE");
  const filename=resolve(name!),config=await loadAppConfig(filename);
  if(publisher===config.app_id)throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_NOT_INDEPENDENT",400);
  const project=config.projects.filter(entry=>entry.repository.repository_id===repositoryId&&entry.target_refs.includes(targetRef));
  if(project.length!==1)throw new GitHubAppError("GITHUB_FINAL_BRANCH_POLICY_PROJECT_MISMATCH",403);
  const pem=await privateText(resolve(dirname(filename),config.app_private_key_file));
  const github=new GitHubClient(config.app_id,pem,project[0]!.repository);
  const targetAppId=publisher??config.app_id;
  const observer=observerSupplied?await GitHubProtectionObserver.forRepository(project[0]!.repository,await privateText(resolve(observerFile!))):undefined;
  const result=auditProtection?await auditFinalBranchProtection(github,targetRef,targetAppId,mode,observer):
    assessActiveFinalBranchRules(await github.readActiveBranchRules(targetRef),targetAppId,mode);
  process.stdout.write(JSON.stringify({...result,repository_id:repositoryId,target_ref:targetRef,
    independent_publisher_requested:Boolean(publisher),observed_at:new Date().toISOString()})+"\n");
  if(result.issues.length)process.exitCode=2;
}

/** 单独解析发布 App 配置。提供签名候选目标时，读私钥前就拒绝 App 或仓库不匹配。 */
async function loadFinalPublisher(installed:AppConfig,filename:string,expected?:{app_id:string;repository_id:string}) {
  const raw=await privateText(filename);
  const value=JSON.parse(raw) as {schema_version:1;app_id:string;installation_id:string;repository_id:string;app_private_key_file:string};
  const fields=["schema_version","app_id","installation_id","repository_id","app_private_key_file"];
  if(!value||typeof value!=="object"||Object.keys(value).length!==fields.length||!fields.every(field=>Object.hasOwn(value,field))||
    value.schema_version!==1||![value.app_id,value.installation_id,value.repository_id,installed.app_id]
      .every(id=>typeof id==="string"&&/^[1-9][0-9]{0,19}$/.test(id))||
    typeof value.app_private_key_file!=="string"||!value.app_private_key_file.trim())
    throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_CONFIG_INVALID",400);
  if(value.app_id===installed.app_id)throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_NOT_INDEPENDENT",400);
  if(expected&&(value.app_id!==expected.app_id||value.repository_id!==expected.repository_id))
    throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_SCOPE_MISMATCH",409);
  const scoped=installed.projects.filter(entry=>entry.repository.repository_id===value.repository_id);
  if(scoped.length!==1)throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_PROJECT_MISMATCH",403);
  const pem=await privateText(resolve(dirname(filename),value.app_private_key_file));
  return new GitHubClient(value.app_id,pem,{...scoped[0]!.repository,installation_id:value.installation_id});
}

/** 读取独立部署的发布者私钥来验证安装。咨询 Worker 的启动路径和配置不加载这把私钥。 */
async function finalPublisherPreflight(args:string[]) {
  if(args.length!==4||args[0]!=="--config"||args[2]!=="--publisher")
    throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_PREFLIGHT_USAGE",400);
  const installed=await loadAppConfig(resolve(args[1]!)),publisher=await loadFinalPublisher(installed,resolve(args[3]!));
  process.stdout.write(JSON.stringify(await publisher.verifyFinalPublisherInstallation(installed.app_id))+"\n");
}

/** 批准入口共用同一私有请求索引。按用途读取相应凭据。 */
async function loadFinalApprovalRequest(args:string[]) {
  if(args.length!==6||args[0]!=="--config"||args[2]!=="--request"||args[4]!=="--approval")
    throw new GitHubAppError("GITHUB_FINAL_RESERVATION_AUDIT_USAGE",400);
  const approvalFile=resolve(args[5]!),readPath=(name:string)=>resolve(dirname(approvalFile),name);
  const value=JSON.parse(await privateText(approvalFile)) as {schema_version:1|2;approval_id:string;publisher_config_file:string;
    release_database_url_file:string;keys_file:string;protection_token_file?:string};
  const files=["publisher_config_file","release_database_url_file","keys_file",...(value?.schema_version===2?["protection_token_file" as const]:[])] as const;
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==files.length+2||![1,2].includes(value.schema_version)||
    typeof value.approval_id!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.approval_id)||
    !files.every(key=>Object.hasOwn(value,key)&&typeof value[key]==="string"&&value[key].trim()))
    throw new GitHubAppError("GITHUB_FINAL_RESERVATION_AUDIT_CONFIG_INVALID",400);
  return {configFile:resolve(args[1]!),requestFile:resolve(args[3]!),approvalId:value.approval_id,
    publisherFile:readPath(value.publisher_config_file),dsnFile:readPath(value.release_database_url_file),
    protectionTokenFile:value.schema_version===2?readPath(value.protection_token_file!):undefined,
    keysNow:async()=>parseActiveReleaseKeys(JSON.parse(await privateText(readPath(value.keys_file))))};
}

/** 私有批准索引 → 本地历史回读。选择远端对账时仅以咨询 App 的 Checks read 查询原身份。 */
async function finalPublicationReadback(args:string[],remote=false) {
  const {configFile,requestFile,approvalId,dsnFile,keysNow}=await loadFinalApprovalRequest(args);
  const {config,request,entry}=await loadFinalRegistration(configFile,requestFile);
  const [dsn,keys]=await Promise.all([privateText(dsnFile),keysNow()]);
  const reader=new ProtectedFinalReleaseApprovals(dsn,undefined,()=>keys);
  try {
    const result=remote?await reconcileGitHubFinalPublication(request,approvalId,new GitHubClient(config.app_id,
      await privateText(resolve(dirname(configFile),config.app_private_key_file)),entry.repository),reader):
      await reader.inspectPreparedCheck(request.expected_scope,approvalId,request.decision_ref);
    process.stdout.write(JSON.stringify(result)+"\n");
    if(remote&&!['GITHUB_FINAL_REMOTE_RECEIPT_RECONCILED','GITHUB_FINAL_DISPATCH_NOT_STARTED'].includes(result.status))process.exitCode=2;
  } catch(error){
    if(error instanceof Error&&/^FINAL_RELEASE_[A-Z_]+$/.test(error.message))throw new GitHubAppError(error.message,409);
    throw error;
  } finally {await reader.close();}
}

/**
 * 本机批准索引 → 两套 App 身份、准确合并树和当前规则 → 当前批准。
 * 只有 final-publication-prepare 入口可以把审计通过的这一份对象登记到本地账本。
 */
async function finalReservationAudit(args:string[],mode:"audit"|"prepare"|"dispatch"="audit") {
  const {configFile,requestFile,approvalId,publisherFile,dsnFile,keysNow,protectionTokenFile}=await loadFinalApprovalRequest(args);
  const {config,request,entry,project,github,final}=await loadFinalSubject(configFile,requestFile);
  try {
    const target=request.expected_scope.github_target!;
    if(!target.final_check_app_id)throw new GitHubAppError("GITHUB_FINAL_QUALIFICATION_PUBLISHER_UNBOUND",409);
    const [publisher,dsn]=await Promise.all([loadFinalPublisher(config,publisherFile,{
      app_id:target.final_check_app_id,repository_id:target.repository_id}),privateText(dsnFile)]);
    // 远端检查可能耗时，账本每次调用前按当前的安装配置重读负责人的公钥。
    const withLedger=async <T>(visit:(store:ProtectedFinalReleaseApprovals)=>Promise<T>)=>{
      const keys=await keysNow();
      const store=new ProtectedFinalReleaseApprovals(dsn,final,()=>keys);
      try {return await visit(store);}
      finally {await store.close();}
    };
    if(mode==="dispatch"){
      const observer=protectionTokenFile?await GitHubProtectionObserver.forRepository(entry.repository,await privateText(protectionTokenFile)):undefined;
      const result=await dispatchGitHubFinalPublication(request,approvalId,project,github,publisher,final,{
        inspectPreparedCheck:(...call)=>withLedger(store=>store.inspectPreparedCheck(...call)),
        readReservation:(...call)=>withLedger(store=>store.readReservation(...call)),
        beginPreparedCheck:(...call)=>withLedger(store=>store.beginPreparedCheck(...call)),
        recordPreparedCheckObservation:(...call)=>withLedger(store=>store.recordPreparedCheckObservation(...call)),
      },observer);
      process.stdout.write(JSON.stringify(result)+"\n");
      if(result.status!=="GITHUB_FINAL_CHECK_PUBLISHED")process.exitCode=2;
      return;
    }
    const result=await auditGitHubFinalReservation(request,approvalId,project,github,publisher,final,{
      readReservation:(...call)=>withLedger(store=>store.readReservation(...call)),
    });
    if(mode==="prepare"&&result.status==="GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT"&&result.installation) {
      const {app_id,installation_id,repository_id}=result.installation;
      const staged=await withLedger(store=>store.prepareCheck(request.expected_scope,approvalId,request.decision_ref,
        {app_id,installation_id,repository_id}));
      process.stdout.write(JSON.stringify(staged)+"\n");
      return;
    }
    process.stdout.write(JSON.stringify(result)+"\n");
    if(result.status!=="GITHUB_FINAL_RESERVATION_CURRENT_AT_AUDIT")process.exitCode=2;
  } catch(error){
    if(error instanceof Error&&/^FINAL_RELEASE_[A-Z_]+$/.test(error.message))
      throw new GitHubAppError(error.message,409);
    throw error;
  } finally {await final.close();}
}

/**
 * 操作员私有配置 → 项目注册 → PostgreSQL/Runtime → 对外验签入口与四条后台队列。
 * 外层 TLS 入口仅转发 Webhook；每个 Runtime 使用独立回环端口，Python 只拿单 Run token。
 */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  if(argv[0]==="manifest") {
    process.stdout.write(JSON.stringify(advisoryInstallManifest(argv.slice(1)),null,2)+"\n");
    return;
  }
  if(argv[0]==="preflight")return preflight(argv.slice(1));
  if(argv[0]==="verify-ping")return verifyWebhookPing(argv.slice(1));
  if(argv[0]==="discover-installation")return discoverInstallation(argv.slice(1));
  if(argv[0]==="preview-pr")return previewPr(argv.slice(1));
  if(argv[0]==="preview-qa")return previewPr(argv.slice(1),"qa");
  if(argv[0]==="preview-r6-evidence")return previewPr(argv.slice(1),"r6-evidence");
  if(argv[0]==="preview-r6-replay-result")return previewPr(argv.slice(1),"r6-replay-result");
  if(argv[0]==="preview-r6-replay-finding")return previewPr(argv.slice(1),"r6-replay-finding");
  if(argv[0]==="preview-native-phase-result")return previewPr(argv.slice(1),"native-phase-result");
  if (argv[0] === "preview-native-repair-draft") return previewPr(argv.slice(1), "native-repair-draft");
  if (argv[0] === "preview-native-repair-brief") return previewPr(argv.slice(1), "native-repair-brief");
  if(argv[0]==="review-native-phase-result")return reviewNativePhaseResult(argv.slice(1));
  if(argv[0]==="r6-evidence-check")return nativeR6Check(argv.slice(1));
  if(argv[0]==="final-preview")return finalPreview(argv.slice(1));
  if(argv[0]==="final-qualification")return finalPreview(argv.slice(1),"qualify");
  if(argv[0]==="final-check-audit")return finalPreview(argv.slice(1),"audit-checks");
  if(argv[0]==="final-branch-policy")return finalBranchPolicy(argv.slice(1));
  if(argv[0]==="final-publisher-preflight")return finalPublisherPreflight(argv.slice(1));
  if(argv[0]==="final-reservation-audit")return finalReservationAudit(argv.slice(1));
  if(argv[0]==="final-publication-prepare")return finalReservationAudit(argv.slice(1),"prepare");
  if(argv[0]==="final-publication-dispatch")return finalReservationAudit(argv.slice(1),"dispatch");
  if(argv[0]==="final-publication-inspect")return finalPublicationReadback(argv.slice(1));
  if(argv[0]==="final-publication-reconcile")return finalPublicationReadback(argv.slice(1),true);
  if (argv.length !== 2 || argv[0] !== "--config") throw new GitHubAppError("GITHUB_CONFIG_FILE_REQUIRED");
  const path = resolve(argv[1]!);
  const config=await loadAppConfig(path);
  const configFile = (name: string) => resolve(dirname(path), name);
  const [pem, webhookSecret, runtimeKey, databaseUrl, plannerPrompt] = await Promise.all([
    privateText(configFile(config.app_private_key_file)), privateText(configFile(config.webhook_secret_file)),
    privateText(configFile(config.runtime_token_key_file)), privateText(configFile(config.database_url_file)),
    readFile(join(root, "services", "verify-agent", "planner-prompt.txt"), "utf8"),
  ]);
  if (!/^[0-9a-f]{64}$/.test(runtimeKey)) throw new GitHubAppError("GITHUB_RUNTIME_TOKEN_KEY_INVALID");
  if ([config.graph_python, config.registry_python].some(python => python !== undefined && !isAbsolute(python)))
    throw new GitHubAppError("GITHUB_PYTHON_PATH_MUST_BE_ABSOLUTE");
  const graphPython = config.graph_python ?? join(root, "services", "verify-agent", ".venv", "bin", "python");
  const scratchDirectory = join(root, "tmp", "github-app");
  await mkdir(scratchDirectory, { mode: 0o700, recursive: true });

  const inbox = new GitHubInbox(databaseUrl);
  const reviews = new GitHubReviewStore(inbox);
  const publications = new GitHubPublicationStore(inbox);
  const routes = new Map<string, IntakeProject>();
  const planning = new Map<string, PlanningProject>();
  const checkByProfile = new Map<string, GitHubClient>();
  const checkByScope = new Map<string, GitHubClient>();
  const runtimeByScope = new Map<string, Runtime>();
  const runtimeServers: ReturnType<typeof createVerifyServer>[] = [];
  const qaGrants: Parameters<typeof createPhaseQAReader>[0][number][] = [];
  let qaReader: ReturnType<typeof createPhaseQAReader> | undefined;
  const workers: Promise<void>[] = [];
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const receiver = createGitHubApp({ webhookSecret, inbox,
    isInstalledProject: (installation, repository) => routes.has(`${installation}:${repository}`),
    lifecycle:{registeredRepositories:installation=>[...routes.keys()].flatMap(route=>{
      const [owner,repository]=route.split(":");
      return owner===installation&&repository?[repository]:[];
    }),recordRemoval:(delivery,repositories)=>reviews.recordInstallationRemoval(delivery,repositories)} });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await inbox.migrate();
    await reviews.migrate();
    for (const project of config.projects) {
      const routeKey = `${project.repository.installation_id}:${project.repository.repository_id}`;
      if (routes.has(routeKey)) throw new GitHubAppError("GITHUB_DUPLICATE_REPOSITORY_REGISTRATION");
      const github = new GitHubClient(config.app_id, pem, project.repository);
      const {admission,assembler}=await buildAssembler(config,path,project,github,scratchDirectory);
      const runtime = new Runtime({ databaseUrl, model: config.model, plannerPrompt, registeredProject: admission.profile,
        ...(assembler.planningPrerequisiteReads?{planningPrerequisiteReads:assembler.planningPrerequisiteReads}:{}),
        registeredRunFence: { admit: reviews.admitRuntime.bind(reviews), mayDispatch: reviews.runtimeMayDispatch.bind(reviews),
          leaseCurrent:reviews.runtimeLeaseCurrent.bind(reviews) } });
      runtimeByScope.set(assembler.scope.scope_sha256, runtime);
      await runtime.store.migrate();
      const server = createVerifyServer(runtime);
      runtimeServers.push(server);
      const local = await server.listen({ host: "127.0.0.1", port: 0 });
      const graph = localGraphDriver(graphPython, local, (config.model.timeoutMs + 20_000) * 12);
      routes.set(routeKey, { scope: assembler.scope, github });
      planning.set(assembler.scope.profile_sha256, { assembler, github, runtime, graph, limits: project.limits });
      checkByProfile.set(assembler.scope.profile_sha256, github);
      checkByScope.set(assembler.scope.scope_sha256, github);
      // QA 使用独立回环端口和单 PR 的读凭据，App PEM 和 Runtime token 仍在原进程。
      for (const grant of config.qa_phase_reader?.grants ?? []) {
        if (!project.phase_planning || grant.repository_id !== project.repository.repository_id) continue;
        const { installation_id: installation, repository_id: repository } = project.repository;
        const readPlan = () => readCurrentPhasePlanForQA(inbox, github, admission, assembler.scope, grant.pull_request);
        const result = grant.native_result;
        const repair = grant.native_repair;
        const replay = grant.native_replay_repair;
        const readFinding = createGitHubPhaseFindingReader(inbox, admission, assembler.scope);
        const replayReview = replay && await loadNativeReplayReviewSource(configFile(replay.review_config_file));
        // 安装方登记一份固定许可。读取结果使用单独端点，草案字节与已封存的审批身份保持稳定。
        qaGrants.push({ token: await privateText(configFile(grant.token_file)), async readDraft() {
          return (await readPlan()).draft;
        }, ...(result ? { readResult: () => previewGitHubNativePhaseResult(readPlan,
          () => readGitHubNativePhaseResult(configFile(result.config_file), result.permit_id, configFile(result.permit_reader_dsn_file)), readFinding) } : {}),
        ...(result && repair ? { repair: { token: await privateText(configFile(repair.token_file)),
          readBrief: () => previewGitHubRepairBrief(inbox, admission, assembler.scope, repair.finding_ref, readPlan,
            () => readGitHubNativePhaseResult(configFile(result.config_file), result.permit_id, configFile(result.permit_reader_dsn_file))) } } : {}),
        ...(replay && replayReview ? { repair: { token: await privateText(configFile(replay.token_file)),
          readBrief: () => previewGitHubReplayRepairBrief(inbox, admission.profileDigest, replay.finding_ref, readPlan,
            replayReview.readForHandoff) } } : {}),
        async readAccess() {
          const before = await reviews.installationAccess(installation, repository);
          if (before.blocked) throw new GitHubAppError("GITHUB_QA_READER_ACCESS_DENIED", 403);
          await github.readPullRequest(grant.pull_request);
          const after = await reviews.installationAccess(installation, repository);
          if (after.blocked || after.generation !== before.generation)
            throw new GitHubAppError("GITHUB_QA_READER_ACCESS_DENIED", 403);
          return { installation_id: installation, repository_id: repository, pull_request: grant.pull_request };
        } });
      }
    }
    const address = await receiver.listen({ host: "127.0.0.1", port: config.port ?? 4180 });
    let qaAddress: string | undefined;
    if (config.qa_phase_reader) {
      qaReader = createPhaseQAReader(qaGrants);
      qaAddress = await qaReader.listen({ host: "127.0.0.1", port: config.qa_phase_reader.port });
    }
    process.stdout.write(JSON.stringify({ status: "LISTENING", receiver: address, scope: "ADVISORY_PLANNING",
      ...(qaAddress ? { qa_phase_reader: qaAddress } : {}) }) + "\n");
    const tokenKey = Buffer.from(runtimeKey, "hex");
    workers.push(workerLoop("pull-request-intake", lifetime.signal, () => refreshNextPullRequest(inbox, reviews, routes)));
    workers.push(workerLoop("review-planning", lifetime.signal, () => planNextReview(reviews, planning, tokenKey, lifetime.signal)));
    workers.push(workerLoop("review-cancellation", lifetime.signal, () => cancelSupersededReview(reviews, runtimeByScope)));
    workers.push(workerLoop("check-publication", lifetime.signal, () => publishNextAdvisory(publications, checkByProfile, checkByScope)));
    await Promise.all(workers);
  } finally {
    lifetime.abort();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await Promise.allSettled([receiver.close(), qaReader?.close()]);
    await Promise.allSettled(workers);
    // 先等待已接收的 Runtime handler 完成真实用量结算，再关闭数据库连接。
    await Promise.allSettled(runtimeServers.map(server => server.close()));
    await Promise.allSettled([...runtimeByScope.values()].map(runtime => runtime.close()));
    await inbox.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{
    const code=error instanceof GitHubAppError ? error.message:"GITHUB_APP_LOCAL_DEPENDENCY_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"GITHUB_APP_FAILED",code})+"\n");process.exitCode=1;
  });
}
