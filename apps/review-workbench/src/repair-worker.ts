import {createHash} from "node:crypto";
import {lstat,mkdtemp,rm} from "node:fs/promises";
import path from "node:path";
import {digest} from "@egap/verify-runtime/review-inputs";
import {phasePrivateDirectory,publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {bindRepairReservation,validateRepairDispatchReceipt,type RepairApprovalStore,type RepairAttemptResult,type RepairDispatchReceipt,type RepairReservation} from "./repair-approvals.js";
import {freezeRepairCandidate,prepareRepairWorkspace,validateRepairEdits,type RepairWorkspace} from "./repair-candidate.js";

export interface CodingInput {
  task:{requirement_ref:string;obligation_ref:string;observation_field:string;expected_value:unknown;observed:unknown};
  files:ReadonlyArray<{path:string;sha256:string;source:string}>;
  deadline:string;
}
export interface CodingProposalPort {
  identity:RepairDispatchReceipt["provider"];
  propose(input:CodingInput,signal:AbortSignal):Promise<{proposal:unknown;usage:RepairDispatchReceipt["usage"]}>;
}
function attemptIdentity(id:string):string {
  const data=createHash("sha256").update("egap-approved-repair-attempt.v1/"+id).digest().subarray(0,16);
  data[6]=(data[6]!&0x0f)|0x50;data[8]=(data[8]!&0x3f)|0x80;
  const value=data.toString("hex");
  return value.slice(0,8)+"-"+value.slice(8,12)+"-"+value.slice(12,16)+"-"+value.slice(16,20)+"-"+value.slice(20);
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
    const fingerprint=receipt.result.candidate_digest;
    if(!/^[a-f0-9]{64}$/.test(fingerprint))throw new Error("REPAIR_RECOVERY_CANDIDATE_CONFLICT");
    const directory=path.join(folder,fingerprint);
    const {candidate_digest,...manifest}=JSON.parse((await readPhasePrivateFile(path.join(directory,"candidate.private.json"),512*1024)).toString("utf8"));
    const bundle=await readPhasePrivateFile(path.join(directory,"candidate.bundle"),64*1024*1024);
    if(candidate_digest!==fingerprint||digest(manifest)!==candidate_digest||manifest.attempt_id!==request.attempt_id||
       manifest.dispatch_id!==dispatchId||manifest.reviewed_object_digest!==request.reviewed_object_digest||
       manifest.candidate_commit!==receipt.result.candidate_commit||manifest.candidate_tree!==receipt.result.candidate_tree||
       manifest.bundle_sha256!==createHash("sha256").update(bundle).digest("hex"))throw new Error("REPAIR_RECOVERY_CANDIDATE_CONFLICT");
  }
  await store.settleDispatch(request,dispatchId,receipt);
  return receipt;
}

/**
 * 授权 → 精确 C0 对象 → 单次派发 → 结构化提案 → 可信 Git 收集器。模型不访问
 * 工作库、最终验收资产或发布接口。进程重启只回读同一尝试，无法自动重发。
 */
export async function runLocalRepair(store:RepairApprovalStore,approvalId:string,sourceCheckout:string,
  artifactRoot:string,provider:CodingProposalPort) {
  const providerIdentity=structuredClone(provider.identity);
  validateRepairDispatchReceipt({provider:providerIdentity,result:{status:"NO_CHANGE_PROPOSED"},
    usage:{input_tokens:null,output_tokens:null},business_verified:false,release_authorized:false});
  const reviewed=store.executionObject(approvalId);
  const request=bindRepairReservation(reviewed,attemptIdentity(approvalId));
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
    const dispatch=await store.beginDispatch(request);
    if(!dispatch.dispatch_authorized)return {state:"POSSIBLY_IN_FLIGHT",attempt_id:request.attempt_id,dispatch_id:dispatch.dispatch_id} as const;
    if(!dispatch.dispatch_id||!dispatch.max_run_until)throw new Error("REPAIR_DISPATCH_RECEIPT_INVALID");
    let result:RepairAttemptResult,usage:RepairDispatchReceipt["usage"]={input_tokens:null,output_tokens:null};
    try {
      const expires=Date.parse(dispatch.max_run_until);
      if(!Number.isFinite(expires))throw new Error("REPAIR_DISPATCH_DEADLINE_INVALID");
      const brief=reviewed.brief;
      const replied=await requestProposal(provider,{task:{requirement_ref:brief.finding.requirement_ref,obligation_ref:brief.finding.obligation_ref,
        observation_field:brief.recheck.observation_field,expected_value:brief.recheck.expected_value,observed:brief.finding.observed},
        files:sourceInput(workspace),deadline:dispatch.max_run_until},expires);
      usage={input_tokens:knownCount(replied.usage.input_tokens),output_tokens:knownCount(replied.usage.output_tokens)};
      if(Date.now()>expires)throw new Error("REPAIR_DISPATCH_DEADLINE_ELAPSED");
      try {
        // 有界提案即使被拒也留存于私有日志。只有校验过的字段交给 Git 收集器。
        const proposalBytes=Buffer.from(JSON.stringify(replied.proposal)+"\n");
        if(proposalBytes.length>1024*1024)throw new Error("REPAIR_PROPOSAL_TOO_LARGE");
        await publishPrivateOnce(path.join(attemptFolder,"provider-proposal.private.json"),proposalBytes);
        const proposal=validateRepairEdits(replied.proposal,workspace);
        const date=new Date(expires-reviewed.budget.max_run_seconds*1000).toISOString();
        result=await freezeRepairCandidate(workspace,proposal,{attempt_id:request.attempt_id,dispatch_id:dispatch.dispatch_id,
          reviewed_object_digest:request.reviewed_object_digest},attemptFolder,date);
      } catch(error) {result={status:"PROPOSAL_REJECTED",code:failure(error,"REPAIR_PROPOSAL_NOT_COLLECTED")};}
    } catch(error) {result={status:"UNKNOWN",code:failure(error,"REPAIR_PROVIDER_RESULT_UNKNOWN")};}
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
