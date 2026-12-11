import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import {digest,saasR6RecheckVerdict,type Json} from "@egap/verify-runtime/review-inputs";
import {repairApprovalId,type RepairApprovalStore} from "./repair-approvals.js";
import {readRepairQaEvidence} from "./repair-recheck-evidence.js";
import type {R6PostReplayReader} from "./r6-post-replay-evidence.js";
import {ReviewError,type Actor} from "./types.js";

export type RepairResultReader=(signal:AbortSignal)=>Promise<Json>;
type RepairView=Awaited<ReturnType<RepairApprovalStore["view"]>>;
const runId=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function fields(value:unknown):Json {
  return value!==null&&typeof value==="object"&&!Array.isArray(value)?value as Json:{};
}

/** 附加试验证据绑定已封存的修复产物。原受理复验和重评后的原键重放是两个独立观察。 */
function matchesPostReplay(view:RepairView,reader:R6PostReplayReader):boolean {
  const {brief}=view.reviewed_object;
  const outcome=view.outcome?.result,attachment=reader.attachment;
  return brief.source.product_id==="evid-support"&&brief.finding.requirement_ref==="R6"&&
    brief.recheck.source_result_protocol==="saas-reevaluation-admission-v1"&&
    view.attempt?.state==="DISPATCH_ADMITTED"&&outcome?.status==="CANDIDATE_PROPOSED"&&
    view.approval_id===attachment.approval_id&&outcome.candidate_commit===attachment.candidate_sha&&
    outcome.candidate_tree===attachment.candidate_tree;
}

/**
 * Workbench 只公开已核对的范围和摘要。候选版本相同也必须来自本批准的确切派发，
 * 否则另一回合的合成结果可能被错误地带到当前人员面前。
 */
function candidateReadback(view:RepairView,audit:Json) {
  const result=view.outcome?.result,attempt=view.attempt,brief=view.reviewed_object.brief;
  const scope=fields(audit.scope),dispatch=fields(audit.repair_dispatch),closure=fields(scope.closure);
  const github=brief.authority==="GITHUB_SCOPED_VERIFICATION"?brief.github_origin:undefined;
  const githubFollowUp=!github&&audit.status==="GITHUB_NATIVE_REPAIR_FOLLOWUP_AUDITED"?brief.follow_up:undefined;
  const native=Boolean(github||githubFollowUp);
  const diagnostic=scope.purpose==="EXECUTION_DIAGNOSTIC";
  const unsettled=diagnostic?audit.native_unsettled_action_ids:[];
  if(result?.status!=="CANDIDATE_PROPOSED"||attempt?.state!=="DISPATCH_ADMITTED"||
    brief.recheck.source_result_protocol!=="saas-reevaluation-admission-v1"||
    audit.status!==(github?"GITHUB_NATIVE_REPAIR_RECHECK_AUDITED":
      githubFollowUp?"GITHUB_NATIVE_REPAIR_FOLLOWUP_AUDITED":"HISTORICAL_REPAIR_RECHECK_AUDITED")||
    audit.business_executed!==false||audit.final_eligible!==false||audit.release_authorized!==false||
    dispatch.reviewed_object_digest!==view.reviewed_object_digest||dispatch.attempt_id!==attempt.id||dispatch.dispatch_id!==attempt.dispatch_id||
    scope.source_finding_ref!==brief.finding.ref||scope.requirement_ref!==brief.finding.requirement_ref||
    scope.obligation_ref!==brief.finding.obligation_ref||digest(scope.baseline??null)!==digest(brief.source.baseline)||
    digest(scope.previous_repair_input??null)!==digest(brief.source.candidate)||
    digest(scope.current_candidate??null)!==digest({commit:result.candidate_commit,tree:result.candidate_tree})||
    typeof scope.review_run_id!=="string"||!runId.test(scope.review_run_id)||
    typeof scope.evidence_digest!=="string"||!repairApprovalId.test(scope.evidence_digest)||
    scope.full_coverage!==false||scope.final_eligible!==false||scope.release_authorized!==false||
    diagnostic&&(scope.verdict!=="NOT_EVALUATED"||scope.closure!==undefined)||
    !Array.isArray(unsettled)||unsettled.length>512||unsettled.some(id=>typeof id!=="string"||!runId.test(id))||
    new Set(unsettled).size!==unsettled.length)
    throw new ReviewError("REPAIR_RECHECK_CURRENT_CANDIDATE_MISMATCH",409);
  // GitHub 修复复验使用新许可和独立 QA，先核对执行身份，再核对原 PR 或本次的直接前驱。
  if(native&&(diagnostic||
    scope.review_run_id===brief.review_run_id||scope.review_run_id===brief.original_plan_run_id||
    typeof scope.permit_id!=="string"||!runId.test(scope.permit_id)||
    closure.business_verdict!==scope.verdict||closure.candidate_sha!==result.candidate_commit||
    closure.permit_id!==scope.permit_id||closure.evidence_digest!==scope.evidence_digest||
    closure.release_authorized!==false||audit.qa_observations===undefined))
    throw new ReviewError("REPAIR_RECHECK_GITHUB_ORIGIN_MISMATCH",409);
  if(github&&(scope.github_origin_digest!==digest(github)||scope.permit_id===github.permit_id))
    throw new ReviewError("REPAIR_RECHECK_GITHUB_ORIGIN_MISMATCH",409);
  if(githubFollowUp) {
    const prior=githubFollowUp.recurrence;
    // C2 的 B、C1、C2 和本派发已在上面匹配。额外要求新的许可和本审批引用的同一 C1 失败。
    if(scope.permit_id===prior.permit_id||scope.review_run_id===prior.experiment_run_id||
      digest(scope.prior_recheck??null)!==digest({
      permit_id:prior.permit_id,experiment_run_id:prior.experiment_run_id,subject_digest:prior.subject_digest,
      evidence_digest:prior.evidence_digest,follow_up_brief_digest:githubFollowUp.brief_digest}))
      throw new ReviewError("REPAIR_RECHECK_GITHUB_FOLLOWUP_MISMATCH",409);
  }
  // 在途原动作来自受信账本，允许人员先查询；正式 QA 结论仍走已结算的独立结果来源。
  const complete=!diagnostic&&audit.pending_reconciliation===false&&(native?
    audit.execution_permission_now==="REVOKED"&&scope.read_status==="NATIVE_RECHECK_ORIGINALS_VERIFIED":
    audit.run_status==="STOPPED"&&scope.read_status==="REPAIR_RECHECK_READ_COMPLETE"&&scope.remaining_materials===0);
  const recorded=complete&&scope.status===saasR6RecheckVerdict.preserved&&scope.verdict===saasR6RecheckVerdict.preserved&&
    closure.business_verdict===saasR6RecheckVerdict.preserved&&
    closure.candidate_sha===result.candidate_commit&&closure.permit_id===scope.permit_id&&closure.evidence_digest===scope.evidence_digest&&
    closure.release_authorized===false;
  const followUp=complete&&scope.status===saasR6RecheckVerdict.needsReview&&scope.verdict===saasR6RecheckVerdict.needsReview;
  const status=recorded?saasR6RecheckVerdict.preserved:followUp?saasR6RecheckVerdict.needsReview:
    unsettled.length?"REPAIR_RECHECK_RECONCILIATION_REQUIRED":"REPAIR_RECHECK_PENDING";
  const qa=(recorded||followUp)&&audit.qa_observations!==undefined?readRepairQaEvidence(audit.qa_observations,scope,{
    baseline:brief.source.baseline.commit,candidate:result.candidate_commit,
    main_case:brief.recheck.main_case,control_case:brief.recheck.control_case,preserved:recorded}):undefined;
  return {status,...(unsettled.length?{unsettled_action_count:unsettled.length,unsettled_action_ids:unsettled.slice(0,8)}:{}),
    candidate_sha:result.candidate_commit,requirement_ref:brief.finding.requirement_ref,obligation_ref:brief.finding.obligation_ref,
    review_run_id:scope.review_run_id,evidence_digest:scope.evidence_digest,...(qa?{qa_observations:qa}:{}),
    final_eligible:false,release_authorized:false};
}

function actor(request:FastifyRequest):Actor {
  if(!request.reviewActor)throw new ReviewError("UNAUTHENTICATED",401);
  return request.reviewActor;
}
function id(request:FastifyRequest):string {
  const value=(request.params as {id?:unknown}).id;
  if(typeof value!=="string"||!repairApprovalId.test(value))throw new ReviewError("REPAIR_REVIEW_NOT_FOUND",404);
  return value;
}
function safe(handler:(request:FastifyRequest,reply:FastifyReply)=>Promise<unknown>) {
  return async(request:FastifyRequest,reply:FastifyReply)=>{
    try{return await handler(request,reply);}catch(error) {
      if(error instanceof ReviewError)return reply.code(error.status).send({error_code:error.code});
      return reply.code(500).send({error_code:"REPAIR_REVIEW_UNAVAILABLE"});
    }
  };
}
/** 复用会话、访问范围和 CSRF 钩子。保留/派发路径只在受信执行器一侧可用。 */
export function registerRepairReviewRoutes(app:FastifyInstance,store:RepairApprovalStore,
  resultReaders?:ReadonlyMap<string,RepairResultReader>,
  postReplayReaders?:ReadonlyMap<string,R6PostReplayReader>):void {
  app.get("/api/v1/repair-approvals",safe(async request=>({items:await store.list(actor(request))})));
  app.get("/api/v1/repair-approvals/:id",safe(async request=>{
    const view=await store.view(id(request),actor(request));
    const postReplay=postReplayReaders?.get(view.approval_id);
    return {...view,...(resultReaders?.has(view.approval_id)&&view.outcome?.result.status==="CANDIDATE_PROPOSED"?{recheck_view_available:true}:{}),
      ...(postReplay&&matchesPostReplay(view,postReplay)?{r6_post_replay_available:true}:{})};
  }));
  app.get("/api/v1/repair-approvals/:id/post-reevaluation-replay",{exposeHeadRoute:false},safe(async (request,reply)=>{
    const view=await store.view(id(request),actor(request)),source=postReplayReaders?.get(view.approval_id);
    if(!source)throw new ReviewError("R6_POST_REPLAY_NOT_REGISTERED",404);
    if(!matchesPostReplay(view,source))throw new ReviewError("R6_POST_REPLAY_CANDIDATE_MISMATCH",409);
    // 授权和 Git 树核对在启动读取之前完成。读取没有业务副作用，随连接断开或时限取消。
    const disconnected=new AbortController();
    const onClose=()=>{if(!reply.raw.writableEnded)disconnected.abort();};
    reply.raw.once("close",onClose);
    reply.raw.socket?.setTimeout?.(16_000);
    try {
      return await source.read(AbortSignal.any([AbortSignal.timeout(14_000),disconnected.signal]))
        .catch(()=>{throw new ReviewError("R6_POST_REPLAY_ORIGINALS_UNAVAILABLE",503);});
    } finally {reply.raw.off("close",onClose);}
  }));
  app.get("/api/v1/repair-approvals/:id/recheck",{exposeHeadRoute:false},safe(async (request,reply)=>{
    // 先检查人员的项目和审查范围，之后才打开独立 QA 原件读取端口。
    const view=await store.view(id(request),actor(request)),read=resultReaders?.get(view.approval_id);
    if(!read||view.outcome?.result.status!=="CANDIDATE_PROPOSED")throw new ReviewError("REPAIR_RECHECK_NOT_REGISTERED",404);
    // 原件重验最多 25 秒。已授权的这条读取单独延长响应连接，保留入站请求的原有时限。
    // 客户端离开后取消读取，让下一次请求可以获取原审查的租约。
    const disconnected=new AbortController();
    const onClose=()=>{if(!reply.raw.writableEnded)disconnected.abort();};
    reply.raw.once("close",onClose);
    reply.raw.socket?.setTimeout?.(28_000);
    try {
      const signal=AbortSignal.any([AbortSignal.timeout(25_000),disconnected.signal]);
      const audit=await read(signal).catch(()=>{throw new ReviewError("REPAIR_RECHECK_ORIGINALS_UNAVAILABLE",503);});
      return candidateReadback(view,audit);
    } finally {
      reply.raw.off("close",onClose);
    }
  }));
  app.post("/api/v1/repair-approvals/:id/decision",safe(async (request,reply)=>{
    const socket=reply.raw.socket;
    const previous=socket?.timeout;
    // GitHub 的决定会等待 App 从 PR 和独立证据双重回读。浏览器重试仍重放同一命令。
    socket?.setTimeout?.(63_000);
    try {return await store.decide(id(request),actor(request),request.body);}
    finally {socket?.setTimeout?.(previous??10_000);}
  }));
  app.post("/api/v1/repair-approvals/:id/revoke",safe(request=>store.revoke(id(request),actor(request),request.body)));
}
