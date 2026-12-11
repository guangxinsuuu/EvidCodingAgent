import {lstat,mkdtemp,rm} from "node:fs/promises";
import path from "node:path";
import {digest} from "@egap/verify-runtime/review-inputs";
import {phasePrivateDirectory,publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {assertRepairProvider,localRepairReservation,validateRepairDispatchReceipt,type RepairApprovalStore,type RepairAttemptResult,type RepairDispatchReceipt,type RepairReservation} from "./repair-approvals.js";
import {freezeRepairCandidate,prepareRepairWorkspace,readApprovedComparison,readSealedRepairCandidate,validateRepairEdits,
  type ApprovedComparisonDelta,type RepairWorkspace} from "./repair-candidate.js";
import {observedContractRepairContext,type ScopedRepairBehavior} from "./repair-behavior-context.js";
import {gitBaselineRestoreContext} from "./git-baseline-restore.js";
import {anchoredScopeRepairContext,checkedScopeRepairContext,comparisonScopeRepairContext,coordinateScopeRepairContext,followUpComparisonRepairContext,followUpRestoreRepairContext,referenceScopeRepairContext,usesCheckedScopeContext,isRepairScopeRequest,
  type RepairScopeRequest} from "./repair-scope-request.js";

export interface CodingInput {
  task:{requirement_ref:string;obligation_ref:string;observation_field:string;expected_value:unknown;observed:unknown};
  files:ReadonlyArray<{path:string;sha256:string;source:string}>;
  deadline:string;
  dispatch_id:string;
  comparison?:{baseline_commit:string;repair_input_commit:string;files:ApprovedComparisonDelta[];
    retained_assertion:unknown;original_evidence_digest:string;
    verified_behavior?:ScopedRepairBehavior;
    previous_repair?:{input_commit:string;verdict:string;observations:unknown;evidence_digest:string}};
  recordProviderEvidence(kind:"launch"|"model-request"|"model-response"|"cleanup",value:unknown):Promise<void>;
}
export interface CodingProposalPort {
  identity:RepairDispatchReceipt["provider"];
  readonly sourceContext?:"VERSIONED_DIFF_V1"|"VERSIONED_FOLLOWUP_V1"|"VERSIONED_FOLLOWUP_V2"|
    typeof observedContractRepairContext|typeof checkedScopeRepairContext|typeof anchoredScopeRepairContext|typeof referenceScopeRepairContext|
    typeof coordinateScopeRepairContext|typeof comparisonScopeRepairContext|typeof followUpComparisonRepairContext|
    typeof followUpRestoreRepairContext|typeof gitBaselineRestoreContext;
  propose(input:CodingInput,signal:AbortSignal):Promise<{proposal:unknown;usage:RepairDispatchReceipt["usage"]}>;
}
/** 适配器可能已收取模型回执，但后续的提案格式或沙盒终态失败。原消耗独立结算。 */
export class RepairProviderError extends Error {
  constructor(code:string,readonly usage:RepairDispatchReceipt["usage"],readonly outcome:"UNKNOWN"|"PROPOSAL_REJECTED"="UNKNOWN"){
    super(code);
  }
}
function failure(error:unknown,fallback:string):string {
  // 只将 Worker 自己的稳定错误码写入回执。stdout、源码、DSN 与外部异常原文留在原域。
  return error instanceof Error&&/^REPAIR_[A-Z0-9_]{1,90}$/.test(error.message)?error.message:fallback;
}
function sourceInput(workspace:RepairWorkspace):CodingInput["files"] {
  return workspace.files.map(({path,sha256,source})=>({path,sha256,source}));
}

/** Worker 自己限制等待时间。适配器收到取消信号后应回收隔离进程。超时仍按未知结算。 */
async function requestProposal(provider:CodingProposalPort,input:CodingInput,expires:number) {
  const remaining=expires-Date.now();
  if(remaining<=0)throw new Error("REPAIR_DISPATCH_DEADLINE_ELAPSED");
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>{
      reject(new Error("REPAIR_DISPATCH_DEADLINE_ELAPSED"));
      controller.abort();
    },remaining);
  });
  try {return await Promise.race([timeout,provider.propose(input,controller.signal)]);}
  finally {clearTimeout(timer);}
}

/** PostgreSQL 响应丢失时只补登本 Worker 原子封存的回执；没有原件便继续显示可能在途。 */
async function recoverReceipt(store:RepairApprovalStore,request:RepairReservation,dispatchId:string|null,folder:string) {
  const saved=await store.outcome(request);
  if(saved)return saved;
  if(!dispatchId)throw new Error("REPAIR_DISPATCH_RECEIPT_INVALID");
  const file=path.join(folder,"outcome.private.json");
  const info=await lstat(file).catch(error=>{if(error?.code==="ENOENT")return undefined;throw error;});
  if(!info)return undefined;
  const original=JSON.parse((await readPhasePrivateFile(file,128*1024)).toString("utf8"));
  if(original.schema_version!==1||original.input_digest!==request.payload_digest||original.dispatch_id!==dispatchId||
     original.receipt_digest!==digest(original.receipt))throw new Error("REPAIR_RECOVERY_OUTCOME_CONFLICT");
  const receipt:unknown=original.receipt;
  validateRepairDispatchReceipt(receipt);
  if(receipt.result.status==="CANDIDATE_PROPOSED") {
    await readSealedRepairCandidate(folder,receipt.result,{attempt_id:request.attempt_id,dispatch_id:dispatchId,
      reviewed_object_digest:request.reviewed_object_digest});
  }
  await store.settleDispatch(request,dispatchId,receipt);
  return receipt;
}

/**
 * 授权 → 精确修复输入对象 → 单次派发 → 结构化提案 → 可信 Git 收集器。模型不访问
 * 工作库、最终验收资产或发布接口。进程重启只回读同一尝试，无法自动重发。
 */
export async function runLocalRepair(store:RepairApprovalStore,approvalId:string,sourceCheckout:string,
  artifactRoot:string,provider:CodingProposalPort) {
  const providerIdentity=structuredClone(provider.identity);
  validateRepairDispatchReceipt({provider:providerIdentity,result:{status:"NO_CHANGE_PROPOSED"},
    usage:{input_tokens:null,output_tokens:null},business_verified:false,release_authorized:false});
  const reviewed=store.executionObject(approvalId);
  assertRepairProvider(reviewed,providerIdentity);
  // 新材料范围需要由当前批准明确绑定。旧编码通道不能读取后续复验原件。
  const compareFollowUp=provider.sourceContext===followUpComparisonRepairContext;
  const restoreFollowUp=provider.sourceContext===followUpRestoreRepairContext||provider.sourceContext===gitBaselineRestoreContext;
  const followUpContext=compareFollowUp||restoreFollowUp||provider.sourceContext==="VERSIONED_FOLLOWUP_V1"||provider.sourceContext==="VERSIONED_FOLLOWUP_V2";
  if(Boolean(reviewed.brief.follow_up)!==followUpContext)
    throw new Error("REPAIR_FOLLOWUP_PROVIDER_CONTEXT_MISMATCH");
  if(restoreFollowUp&&!reviewed.continuation_of)throw new Error("REPAIR_CONTINUATION_PRIOR_OUTCOME_REQUIRED");
  // 后续通道的业务观察来自 latest.recurrence。原反例上下文仍随批准存证，编码器本轮只消费 C1 复验。
  const verifiedBehavior=followUpContext?undefined:reviewed.brief.recheck.behavior_context;
  const checkedScope=usesCheckedScopeContext(provider.sourceContext);
  if(Boolean(verifiedBehavior)!==(checkedScope||provider.sourceContext===observedContractRepairContext))
    throw new Error("REPAIR_BEHAVIOR_PROVIDER_CONTEXT_MISMATCH");
  const request=localRepairReservation(reviewed);
  const attemptFolder=path.join(artifactRoot,request.attempt_id);
  const settled=await store.outcome(request);
  if(settled)return {state:"SETTLED",receipt:settled} as const;
  const reserved=await store.reserve(request);
  if(reserved.state==="DISPATCH_ADMITTED") {
    const finished=await recoverReceipt(store,request,reserved.dispatch_id,attemptFolder);
    return finished?{state:"SETTLED",receipt:finished} as const :
      {state:"POSSIBLY_IN_FLIGHT",attempt_id:request.attempt_id,dispatch_id:reserved.dispatch_id} as const;
  }
  if(reserved.state!=="RESERVED")throw new Error("REPAIR_RESERVATION_BLOCKED");
  await phasePrivateDirectory(artifactRoot);
  const scratch=await mkdtemp(path.join(artifactRoot,".repair-input-"));
  try {
    const workspace=await prepareRepairWorkspace(scratch,sourceCheckout,reviewed);
    const latest=reviewed.brief.follow_up;
    // 追加上轮独立实验的事实，让编码器以当前 C1 作修复输入。历史 C0 判断留作来源。
    const comparison=provider.sourceContext?{baseline_commit:workspace.baseline,repair_input_commit:workspace.parent,
      files:await readApprovedComparison(workspace),retained_assertion:reviewed.brief.recheck.acceptance_assertion,
      original_evidence_digest:reviewed.brief.recheck.evidence_digest,
      ...(verifiedBehavior?{verified_behavior:verifiedBehavior}:{}),
      ...(latest?{previous_repair:{input_commit:latest.previous_repair_input.commit,verdict:String(latest.recurrence.verdict),
        observations:latest.recurrence.observations,evidence_digest:latest.recurrence.evidence_digest}}:{})}:undefined;
    const dispatch=await store.beginDispatch(request,providerIdentity);
    if(!dispatch.dispatch_authorized)return {state:"POSSIBLY_IN_FLIGHT",attempt_id:request.attempt_id,dispatch_id:dispatch.dispatch_id} as const;
    if(!dispatch.dispatch_id||!dispatch.max_run_until)throw new Error("REPAIR_DISPATCH_RECEIPT_INVALID");
    let result:RepairAttemptResult,usage:RepairDispatchReceipt["usage"]={input_tokens:null,output_tokens:null};
    try {
      const expires=Date.parse(dispatch.max_run_until);
      if(!Number.isFinite(expires))throw new Error("REPAIR_DISPATCH_DEADLINE_INVALID");
      const brief=reviewed.brief;
      const replied=await requestProposal(provider,{task:{requirement_ref:brief.finding.requirement_ref,obligation_ref:brief.finding.obligation_ref,
        observation_field:brief.recheck.observation_field,expected_value:brief.recheck.expected_value,observed:brief.finding.observed},
        files:sourceInput(workspace),deadline:dispatch.max_run_until,dispatch_id:dispatch.dispatch_id,...(comparison?{comparison}:{}),
        recordProviderEvidence:async(kind,value)=>{
          // 仅可信适配器读取回调。候选源码和模型无法选择主机路径或覆盖既有原件。
          if(!["launch","model-request","model-response","cleanup"].includes(kind))throw new Error("REPAIR_PROVIDER_EVIDENCE_INVALID");
          const bytes=Buffer.from(JSON.stringify(value)+"\n");
          if(bytes.length>512*1024)throw new Error("REPAIR_PROVIDER_EVIDENCE_LIMIT");
          await publishPrivateOnce(path.join(attemptFolder,`provider-${kind}.private.json`),bytes);
        }},expires);
      usage={input_tokens:knownCount(replied.usage.input_tokens),output_tokens:knownCount(replied.usage.output_tokens)};
      if(Date.now()>expires)throw new Error("REPAIR_DISPATCH_DEADLINE_ELAPSED");
      try {
        // 有界提案即使被拒也留存于私有日志。只有校验过的字段交给 Git 收集器。
        const proposalBytes=Buffer.from(JSON.stringify(replied.proposal)+"\n");
        if(proposalBytes.length>1024*1024)throw new Error("REPAIR_PROPOSAL_TOO_LARGE");
        await publishPrivateOnce(path.join(attemptFolder,"provider-proposal.private.json"),proposalBytes);
        let edits=replied.proposal,scope:RepairScopeRequest|undefined;
        if((checkedScope||compareFollowUp||restoreFollowUp)&&edits&&typeof edits==="object"&&"outcome" in edits&&edits.outcome==="SCOPE_CHANGE") {
          const {scope_request,...remaining}=edits as Record<string,unknown>;
          if(!isRepairScopeRequest(scope_request))throw new Error("REPAIR_SCOPE_REQUEST_UNSUBSTANTIATED");
          scope=scope_request;
          // 缺项只进入审批账本。Git 收集器仍消费原有的精确编辑协议。
          edits=remaining;
        }
        const proposal=validateRepairEdits(edits,workspace);
        const date=new Date(expires-reviewed.budget.max_run_seconds*1000).toISOString();
        result=await freezeRepairCandidate(workspace,proposal,{attempt_id:request.attempt_id,dispatch_id:dispatch.dispatch_id,
          reviewed_object_digest:request.reviewed_object_digest},attemptFolder,date);
        if(scope&&result.status==="SCOPE_CHANGE_REQUEST")result={status:"SCOPE_CHANGE_REQUEST",scope_request:scope};
      } catch(error) {result={status:"PROPOSAL_REJECTED",code:failure(error,"REPAIR_PROPOSAL_NOT_COLLECTED")};}
    } catch(error) {
      if(error instanceof RepairProviderError)usage={input_tokens:knownCount(error.usage.input_tokens),output_tokens:knownCount(error.usage.output_tokens)};
      result={status:error instanceof RepairProviderError?error.outcome:"UNKNOWN",code:failure(error,"REPAIR_PROVIDER_RESULT_UNKNOWN")};
    }
    const receipt:RepairDispatchReceipt={result,provider:providerIdentity,usage,business_verified:false,release_authorized:false};
    await publishPrivateOnce(path.join(attemptFolder,"outcome.private.json"),Buffer.from(JSON.stringify({
      schema_version:1,input_digest:request.payload_digest,dispatch_id:dispatch.dispatch_id,receipt_digest:digest(receipt),receipt,
    },null,2)+"\n"));
    await store.settleDispatch(request,dispatch.dispatch_id,receipt);
    return {state:"SETTLED",receipt} as const;
  } finally {
    // 只清本次临时对象库；已封存 C1 和动作回执位于独立的 Attempt 目录。
    await rm(scratch,{force:true,recursive:true});
  }
}

function knownCount(value:unknown):number|null {
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0?value:null;
}
