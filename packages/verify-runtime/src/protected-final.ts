import {createHash,verify,type KeyObject} from "node:crypto";
import {canonical,digest,requireThat} from "./types.js";

export interface FinalCandidateScope {
  tenant_id:string;project_id:string;run_id:string;candidate_epoch:number;
  baseline_commit:string;candidate_commit:string;candidate_tree:string;
  release_manifest_sha256:string;contract_bundle_sha256:string;acceptance_profile_sha256:string;
  /** GitHub 检查签名还覆盖实际投递和 App/仓库。本地裁决没有外部目标。 */
  github_target?:FinalGitHubTarget;
}
interface FinalGitHubIdentity {
  app_id:string;installation_id:string;repository_id:string;delivery_id:string;target_ref:string;
  /** 独立 Final 发布者。缺省的历史范围仍可阅读，不能作为受保护发布资格。 */
  final_check_app_id?:string;
}
export type FinalGitHubTarget=FinalGitHubIdentity & (
  {kind:"GITHUB_MERGE_GROUP";head_ref:string} |
  {kind:"GITHUB_PULL_REQUEST_TEST_MERGE";pull_request:number;pull_request_head_sha:string}
);
export interface FinalAssertionRequirement {
  obligation_ref:string;assertion_ref:string;oracle_sha256:string;runner_sha256:string;
  slots:readonly {slot_ref:string;seed_ref:string}[];
}
export interface ProtectedAcceptanceProfile {
  schema_version:1;profile_ref:string;publisher_ref:string;valid_from:string;expires_at:string;
  authority:"INDEPENDENT_PROTECTED_RELEASE"|"LOCAL_CALIBRATION";
  required:readonly FinalAssertionRequirement[];
}
export interface FinalAssertionReceipt {
  schema_version:1;kind:"SIGNED_FINAL_ASSERTION";scope_sha256:string;issuer_ref:string;
  obligation_ref:string;assertion_ref:string;oracle_sha256:string;runner_sha256:string;
  slot_ref:string;seed_ref:string;observation_at:string;
  operation_ref:string;attempt_ref:string;environment_generation_ref:string;
  evidence_ref:string;evidence_sha256:string;purpose:"FINAL_MANDATORY";
  execution_status:"COMPLETED"|"ERROR"|"CANCELLED"|"UNKNOWN";
  assertion_status:"PASS"|"FAIL"|"INCONCLUSIVE"|"NOT_EVALUATED";
  attribution:"NONE"|"CANDIDATE_DEFECT"|"ENVIRONMENT"|"ACCESS"|"CONTRACT_AMBIGUITY"|"UNKNOWN"|null;
}
export interface SignedFinalReceipt {receipt:FinalAssertionReceipt;key_id:string;signature:string}
/** 独立 QA 签发器与 Final 复核使用相同规范字节，签名覆盖完整候选范围摘要。 */
export function finalAssertionSigningBytes(receipt:FinalAssertionReceipt):Buffer {
  return Buffer.from(canonical(receipt),"utf8");
}
export interface FinalEvidenceKey {
  key_id:string;issuer_ref:string;tenant_id:string;project_id:string;profile_sha256:string;
  public_key:KeyObject;active:boolean;
}
export interface FinalReadSnapshot {
  subject:FinalCandidateScope; profile:ProtectedAcceptanceProfile; profile_status:"CURRENT_APPROVED"|"REVOKED"|"PENDING";
  receipts:readonly SignedFinalReceipt[];
  interruptions:readonly {subject_ref:string;kind:"BLOCKING_FINDING"|"UNKNOWN_EFFECT"|"CLEANUP_PENDING"}[];
}
export interface FinalEvidenceReader {
  /** 受信原件存储。必须重新验证读取范围及对象版本；网络未知直接抛出。 */
  read(scope:Readonly<FinalCandidateScope>,ref:string,sha256:string):Promise<Uint8Array>;
}
export interface FinalIssue {severity:"BLOCKED"|"INCOMPLETE";code:string;subject_ref:string}
const hash=/^[a-f0-9]{64}$/;
const git=/^[a-f0-9]{40}$/;
const ref=/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/;
const validRef=(value:unknown)=>typeof value==="string"&&ref.test(value);
const githubId=/^[1-9][0-9]{0,19}$/;
const deliveryId=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const finalOriginalByteLimit=32*1024*1024;

function branch(value:unknown):value is string {
  return typeof value==="string"&&value.startsWith("refs/heads/")&&value.length<=512&&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)&&!value.includes("..")&&!value.includes("@{")&&
    !value.endsWith(".")&&value.split("/").every(part=>part&&!part.startsWith(".")&&!part.endsWith(".lock"));
}

/** Final 的目标必须是常规分支。队列临时分支只可作为候选 head。 */
export function isFinalTargetBranch(target:unknown):target is string {
  return branch(target)&&!target.startsWith("refs/heads/gh-readonly-queue/");
}

/** 合并队列使用目标分支下的临时 head；tag、普通 PR head 和别的目标分支不能充数。 */
export function isFinalMergeQueueRef(target:unknown,head:unknown):boolean {
  if(!isFinalTargetBranch(target)||!branch(head))return false;
  const prefix="refs/heads/gh-readonly-queue/"+target.slice("refs/heads/".length)+"/";
  return head.startsWith(prefix)&&head.length>prefix.length;
}

/** 裁决、签名和发布预检共享完整范围字段。旧本地范围继续使用原摘要。 */
export function validateFinalCandidateScope(value:unknown):asserts value is FinalCandidateScope {
  const scope=value as FinalCandidateScope|undefined;
  const fields=["tenant_id","project_id","run_id","candidate_epoch","baseline_commit","candidate_commit","candidate_tree",
    "release_manifest_sha256","contract_bundle_sha256","acceptance_profile_sha256"];
  const exact=(v:unknown,keys:string[])=>!!v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&
    keys.every(key=>Object.hasOwn(v,key));
  requireThat(scope&&exact(scope,[...fields,...(Object.hasOwn(scope,"github_target")?["github_target"]:[])])&&
    [scope.tenant_id,scope.project_id,scope.run_id].every(validRef)&&
    [scope.baseline_commit,scope.candidate_commit,scope.candidate_tree].every(value=>typeof value==="string"&&git.test(value))&&
    [scope.release_manifest_sha256,scope.contract_bundle_sha256,scope.acceptance_profile_sha256]
      .every(value=>typeof value==="string"&&hash.test(value))&&
    Number.isSafeInteger(scope.candidate_epoch)&&scope.candidate_epoch>0,"FINAL_SCOPE_INVALID",400);
  if(!Object.hasOwn(scope,"github_target"))return;
  const target=scope.github_target;
  requireThat(target&&[target.app_id,target.installation_id,target.repository_id].every(id=>typeof id==="string"&&githubId.test(id))&&
    typeof target.delivery_id==="string"&&deliveryId.test(target.delivery_id)&&isFinalTargetBranch(target.target_ref),"FINAL_GITHUB_TARGET_INVALID",400);
  const hasPublisher=Object.hasOwn(target,"final_check_app_id");
  requireThat(!hasPublisher||typeof target.final_check_app_id==="string"&&githubId.test(target.final_check_app_id)&&
    target.final_check_app_id!==target.app_id,"FINAL_GITHUB_PUBLISHER_NOT_INDEPENDENT",400);
  const identity=["kind","app_id","installation_id","repository_id","delivery_id","target_ref",...(hasPublisher?["final_check_app_id"]:[])];
  const scoped=target.kind==="GITHUB_MERGE_GROUP" ? exact(target,[...identity,"head_ref"])&&isFinalMergeQueueRef(target.target_ref,target.head_ref) :
    target.kind==="GITHUB_PULL_REQUEST_TEST_MERGE"&&exact(target,[...identity,"pull_request","pull_request_head_sha"])&&
    Number.isSafeInteger(target.pull_request)&&target.pull_request>0&&typeof target.pull_request_head_sha==="string"&&
    git.test(target.pull_request_head_sha)&&scope.candidate_commit!==target.pull_request_head_sha&&
    scope.candidate_commit!==scope.baseline_commit;
  requireThat(scoped,"FINAL_GITHUB_TARGET_INVALID",400);
}
function instant(value:unknown):number {
  if(typeof value!=="string")return NaN;
  const time=Date.parse(value);
  return Number.isFinite(time)&&new Date(time).toISOString()===value ? time : NaN;
}

/** 冻结的 QA 策略定义必需的证明槽。候选和模型不能从评价输入添加或删除这些槽。 */
function requiredSlots(profile:ProtectedAcceptanceProfile) {
  requireThat(profile.schema_version===1&&validRef(profile.profile_ref)&&validRef(profile.publisher_ref)&&
    Array.isArray(profile.required)&&profile.required.length>0&&profile.required.length<=128,"FINAL_PROFILE_INVALID");
  const slots=new Map<string,{check:FinalAssertionRequirement;seed_ref:string}>();
  for(const check of profile.required) {
    requireThat(validRef(check.obligation_ref)&&validRef(check.assertion_ref)&&hash.test(check.oracle_sha256)&&
      hash.test(check.runner_sha256)&&Array.isArray(check.slots)&&check.slots.length>0&&check.slots.length<=16,"FINAL_REQUIREMENT_INVALID");
    for(const slot of check.slots) {
      requireThat(validRef(slot.slot_ref)&&validRef(slot.seed_ref)&&!slots.has(slot.slot_ref),"FINAL_SLOT_INVALID_OR_DUPLICATE");
      slots.set(slot.slot_ref,{check,seed_ref:slot.seed_ref});
    }
  }
  return slots;
}

/** Registry 写入入口验证规则版本可以装载。待批、撤销和本地规则都保留原状态，由 Final 决定资格。 */
export function validateFinalRegistryReview(review:FinalReadSnapshot):void {
  requireThat(review&&typeof review==="object","FINAL_REGISTRY_REVIEW_INVALID");
  validateFinalCandidateScope(review.subject);
  const {subject,profile,profile_status:profileStatus,receipts,interruptions}=review;
  requireThat(profile&&digest(profile)===subject.acceptance_profile_sha256&&
    ["INDEPENDENT_PROTECTED_RELEASE","LOCAL_CALIBRATION"].includes(profile.authority)&&
    instant(profile.valid_from)<instant(profile.expires_at)&&["CURRENT_APPROVED","REVOKED","PENDING"].includes(profileStatus),
    "FINAL_REGISTRY_PROFILE_INVALID");
  const slots=requiredSlots(profile);
  requireThat(Array.isArray(receipts)&&receipts.length<=slots.size*2&&
    receipts.every(item=>item?.receipt&&validRef(item.receipt.slot_ref)&&validRef(item.key_id)&&typeof item.signature==="string"),
    "FINAL_REGISTRY_RECEIPTS_INVALID");
  requireThat(Array.isArray(interruptions)&&interruptions.length<=256&&interruptions.every(gap=>gap&&validRef(gap.subject_ref)&&
    ["BLOCKING_FINDING","UNKNOWN_EFFECT","CLEANUP_PENDING"].includes(gap.kind)),"FINAL_INTERRUPTION_SET_INVALID");
}

/**
 * 可信 Registry 快照、独立 QA 签名和原件读取 → 当前候选 Final 判断。
 * 调用者负责在登记/使用决定前重新核对项目、候选与规则撤销指针。本函数不创建发布权限。
 */
export async function evaluateProtectedFinal(input:FinalReadSnapshot,keys:readonly FinalEvidenceKey[],source:FinalEvidenceReader,now:Date) {
  // 原件检查可能较慢，后续 await 不允许调用者换掉本轮候选或适用合同。
  const {subject,profile,profile_status,receipts,interruptions}=structuredClone(input);
  validateFinalCandidateScope(subject);
  if(subject.github_target)Object.freeze(subject.github_target);
  const scope=Object.freeze(subject),scopeSha=digest(scope),profileSha=digest(profile);
  const slots=requiredSlots(profile),issues:FinalIssue[]=[];
  const verified:{slot_ref:string;obligation_ref:string;receipt_sha256:string;evidence_ref:string}[]=[];
  const time=now.getTime(),validFrom=instant(profile.valid_from),expires=instant(profile.expires_at);
  function issue(severity:FinalIssue["severity"],code:string,subject_ref:string) {issues.push({severity,code,subject_ref});}
  function decision() {
    const status=issues.some(gap=>gap.severity==="BLOCKED")?"BLOCKED":issues.length?"INCOMPLETE":"ELIGIBLE";
    return {schema_version:1,status,final_eligible:status==="ELIGIBLE",release_authorized:false,
      scope_sha256:scopeSha,profile_sha256:profileSha,issues,verified};
  }
  requireThat(Array.isArray(interruptions)&&interruptions.length<=256,"FINAL_INTERRUPTION_SET_INVALID");
  for(const gap of interruptions) {
    requireThat(validRef(gap.subject_ref)&&["BLOCKING_FINDING","UNKNOWN_EFFECT","CLEANUP_PENDING"].includes(gap.kind),
      "FINAL_INTERRUPTION_SET_INVALID");
    issue(gap.kind==="BLOCKING_FINDING"?"BLOCKED":"INCOMPLETE",gap.kind,gap.subject_ref);
  }
  if(scope.acceptance_profile_sha256!==profileSha||profile_status!=="CURRENT_APPROVED"||profile.authority!=="INDEPENDENT_PROTECTED_RELEASE"||
    !(validFrom<=time&&time<expires)) {
    issue("BLOCKED","FINAL_PROTECTED_PROFILE_UNAVAILABLE",profile.profile_ref);
    return decision();
  }
  requireThat(Array.isArray(receipts)&&receipts.length<=slots.size*2,"FINAL_RECEIPTS_LIMIT");
  const groups=new Map<string,SignedFinalReceipt[]>();
  for(const row of receipts) {
    requireThat(row&&row.receipt&&validRef(row.receipt.slot_ref),"FINAL_RECEIPT_INVALID");
    const slot=row.receipt.slot_ref;
    groups.set(slot,[...(groups.get(slot)??[]),row]);
  }
  const signers=keys.filter(key=>key.active===true&&key.issuer_ref===profile.publisher_ref&&key.tenant_id===scope.tenant_id&&
    key.project_id===scope.project_id&&key.profile_sha256===profileSha).map(key=>({...key}));
  const operations=new Set<string>(),attempts=new Set<string>(),generations=new Set<string>(),originals=new Set<string>();
  for(const [slot,{check,seed_ref}] of slots) {
    const matches=groups.get(slot)??[];
    if(!matches.length){issue("INCOMPLETE","FINAL_ASSERTION_MISSING",slot);continue;}
    if(matches.length!==1){issue("BLOCKED","FINAL_ASSERTION_AMBIGUOUS",slot);continue;}
    const envelope=matches[0]!,r=envelope.receipt,observedAt=instant(r.observation_at);
    const signer=signers.filter(key=>key.key_id===envelope.key_id);
    const signed=signer.length===1&&signer[0]!.public_key.type==="public"&&signer[0]!.public_key.asymmetricKeyType==="ed25519"&&
      /^[A-Za-z0-9_-]{86}$/.test(envelope.signature)&&verify(null,finalAssertionSigningBytes(r),
        signer[0]!.public_key,Buffer.from(envelope.signature,"base64url"));
    if(!signed){issue("BLOCKED","FINAL_ASSERTION_SIGNATURE_INVALID",slot);continue;}
    if(r.schema_version!==1||r.kind!=="SIGNED_FINAL_ASSERTION"||r.scope_sha256!==scopeSha||r.purpose!=="FINAL_MANDATORY"||
      r.issuer_ref!==profile.publisher_ref||r.assertion_ref!==check.assertion_ref||r.obligation_ref!==check.obligation_ref||
      r.oracle_sha256!==check.oracle_sha256||r.runner_sha256!==check.runner_sha256||r.seed_ref!==seed_ref||
      ![r.operation_ref,r.attempt_ref,r.environment_generation_ref,r.evidence_ref].every(validRef)||
      !hash.test(r.evidence_sha256)||!(validFrom<=observedAt&&observedAt<=time)) {
      issue("BLOCKED","FINAL_ASSERTION_SCOPE_MISMATCH",slot);continue;
    }
    // 重复运行可以支持不同断言；同一义务的两个重复要求独立尝试与环境代次。
    const repetition=check.obligation_ref+"\0"+check.assertion_ref+"\0";
    const operation=repetition+r.operation_ref,attempt=repetition+r.attempt_ref,generation=repetition+r.environment_generation_ref;
    const originalIdentity=repetition+r.evidence_sha256;
    // 两份不同名称或签名包不能靠复用同一原生观察来充当两次独立执行。
    if(operations.has(operation)||attempts.has(attempt)||generations.has(generation)||originals.has(originalIdentity)){
      issue("BLOCKED","FINAL_REPETITION_REUSED",slot);continue;
    }
    operations.add(operation);attempts.add(attempt);generations.add(generation);originals.add(originalIdentity);
    requireThat(["COMPLETED","ERROR","CANCELLED","UNKNOWN"].includes(r.execution_status)&&
      ["PASS","FAIL","INCONCLUSIVE","NOT_EVALUATED"].includes(r.assertion_status)&&
      [null,"NONE","CANDIDATE_DEFECT","ENVIRONMENT","ACCESS","CONTRACT_AMBIGUITY","UNKNOWN"].includes(r.attribution),
      "FINAL_SIGNED_RESULT_INVALID");
    if(r.execution_status!=="COMPLETED"){issue("INCOMPLETE","FINAL_EXECUTION_UNSETTLED",slot);continue;}
    // 先确认原件再采信失败或通过。历史摘要或签名本身不能替代原件存在性与完整性。
    let original:Uint8Array;
    try {original=await source.read(scope,r.evidence_ref,r.evidence_sha256);}
    catch {issue("INCOMPLETE","FINAL_ORIGINAL_UNAVAILABLE",slot);continue;}
    if(!(original instanceof Uint8Array)||original.byteLength<1||original.byteLength>finalOriginalByteLimit||
      createHash("sha256").update(original).digest("hex")!==r.evidence_sha256) {
      issue("BLOCKED","FINAL_ORIGINAL_DIGEST_MISMATCH",slot);continue;
    }
    if(r.assertion_status==="FAIL"&&r.attribution==="CANDIDATE_DEFECT"){
      issue("BLOCKED","FINAL_CANDIDATE_ASSERTION_FAILED",slot);continue;
    }
    if(r.assertion_status!=="PASS"||r.attribution!=="NONE"){
      issue("INCOMPLETE","FINAL_ASSERTION_UNRESOLVED",slot);continue;
    }
    verified.push({slot_ref:slot,obligation_ref:r.obligation_ref,receipt_sha256:digest(envelope),evidence_ref:r.evidence_ref});
  }
  if([...groups.keys()].some(slot=>!slots.has(slot)))issue("BLOCKED","FINAL_UNREGISTERED_ASSERTION_SLOT",profile.profile_ref);
  return decision();
}
