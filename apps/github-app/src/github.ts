import { createPrivateKey, sign, timingSafeEqual, type KeyObject } from "node:crypto";
import { isFinalMergeQueueRef,isFinalTargetBranch } from "@egap/verify-runtime/protected-final";
import type {ProtectedFinalReleaseApprovals} from "@egap/verify-runtime/protected-final-release";
import { GitHubAppError } from "./errors.js";
import { fetchGitHubObjects, type ProductGitSource } from "./git-source.js";
import { canonicalDeliveryId,deliverySignatureDigest,githubNumericId,signedPingReceipt,webhookPingReceiptMac,type PullRequestDelivery } from "./webhook.js";

const api = "https://api.github.com";
const apiVersion = "2026-03-10";
const maxResponse = 2 * 1024 * 1024;
const maxCheckPages = 4, checksPerPage = 100;
const sha = /^[0-9a-f]{40}$/;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function uniqueHeader(headers:Record<string,unknown>,name:string) {
  const values=Object.entries(headers).filter(([key])=>key.toLowerCase()===name);
  return values.length===1?values[0]![1]:undefined;
}

export interface GitHubRepositoryRegistration {
  readonly installation_id: string;
  readonly repository_id: string;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubPullRequestSnapshot {
  readonly installation_id: string;
  readonly repository_id: string;
  readonly pull_request: number;
  readonly state: "open" | "closed";
  readonly draft: boolean;
  readonly candidate_sha: string;
  readonly target_sha: string;
  readonly target_ref: string;
  readonly source_repository_id: string | null;
}

function checkedCommit(value: unknown): string {
  if (typeof value !== "string" || !sha.test(value)) throw new GitHubAppError("GITHUB_COMMIT_IDENTITY_INVALID", 502);
  return value;
}

/** 从带安装权限的 GET 响应取版本。Webhook 内的字段只用于寻找原 PR。 */
export function parsePullRequestSnapshot(
  value: unknown, registration: GitHubRepositoryRegistration, number: number,
): GitHubPullRequestSnapshot {
  if (!object(value) || value.number !== number || (value.state !== "open" && value.state !== "closed") ||
      typeof value.draft !== "boolean" || !object(value.base) || !object(value.head) ||
      !object(value.base.repo) || githubNumericId(value.base.repo.id) !== registration.repository_id ||
      typeof value.base.ref !== "string" || !/^[^\s\x00-\x1f]{1,244}$/.test(value.base.ref))
    throw new GitHubAppError("GITHUB_PULL_REQUEST_IDENTITY_MISMATCH", 502);
  const headRepository = object(value.head.repo) ? githubNumericId(value.head.repo.id) : null;
  return {
    installation_id: registration.installation_id, repository_id: registration.repository_id,
    pull_request: number, state: value.state, draft: value.draft,
    candidate_sha: checkedCommit(value.head.sha), target_sha: checkedCommit(value.base.sha),
    target_ref: "refs/heads/" + value.base.ref, source_repository_id: headRepository,
  };
}

export interface AdvisoryCheck {
  readonly kind?: "R6_EVIDENCE";
  readonly external_id: string;
  readonly candidate_sha: string;
  readonly title: string;
  readonly summary: string;
  readonly details_url?: string;
}
export type GitHubDeliveryProof=Omit<PullRequestDelivery,"body_sha256"|"signature_sha256"> & {
  readonly remote_id:string;readonly signature_sha256:string;
};
export interface GitHubMergeGroupProof {
  readonly remote_id:string;readonly delivery_id:string;readonly signature_sha256:string;
  readonly app_id:string;readonly installation_id:string;readonly repository_id:string;
  readonly target_ref:string;readonly base_sha:string;readonly head_ref:string;readonly head_sha:string;
}
export type GitHubPullRequestMergeProof=GitHubDeliveryProof & {
  readonly app_id:string;readonly snapshot:GitHubPullRequestSnapshot;
};

export const advisoryCheckName = "EvidCodingAgent / Review advisory";
export const r6EvidenceCheckName = "EvidCodingAgent / R6 evidence advisory";
export const protectedFinalCheckName = "EvidCodingAgent / Final";
export const isAdvisoryCheckName = (name: unknown) => name === advisoryCheckName || name === r6EvidenceCheckName;

/** 原生证据等待人员审阅。GitHub 会将 neutral 计入可合并结果，范围内观测使用 action_required。 */
function advisoryCheckIdentity(check: AdvisoryCheck) {
  const native = check.kind === "R6_EVIDENCE";
  const prefix = native ? "egap-r6-evidence:" : "egap-advisory:";
  if ((check.kind !== undefined && !native) || (check.details_url !== undefined && !native) || !check.external_id.startsWith(prefix) ||
      !/^[a-f0-9]{64}$/.test(check.external_id.slice(prefix.length)))
    throw new GitHubAppError("ADVISORY_CHECK_INVALID");
  return native ? { name: r6EvidenceCheckName, conclusion: "action_required" } :
    { name: advisoryCheckName, conclusion: "neutral" };
}

/** 创建和补写使用同一固定检查名称、结论及长度边界。补写只更新证据正文和工作台链接。 */
function advisoryCheckBody(check: AdvisoryCheck) {
  if (!sha.test(check.candidate_sha) || check.title.length < 1 || check.title.length > 180 ||
      Buffer.byteLength(check.summary) > 8192) throw new GitHubAppError("ADVISORY_CHECK_INVALID");
  return { ...advisoryCheckIdentity(check), status: "completed", output: { title: check.title, summary: check.summary },
    ...(check.details_url ? { details_url: check.details_url } : {}) };
}
const protectedFinalSummary="Protected Final verification recorded for the exact tested commit.";
type FinalDispatchStart=Extract<Awaited<ReturnType<ProtectedFinalReleaseApprovals["beginPreparedCheck"]>>,{status:"FINAL_CHECK_DISPATCH_STARTED"}>;
type InstallationToken = { token: string; expiry: number };
const permissions = {
  source: { contents: "read", pull_requests: "read" },
  policy: { metadata: "read" },
  classic_protection_read: { administration: "read" },
  checks: { checks: "write" },
  check_read: { checks: "read" },
  merge_group: { contents: "read", merge_queues: "read" },
} as const;
type TokenPurpose=keyof typeof permissions;
/** 安装清单和真实性预检共用权限需求，短期令牌仍按每种用途缩小。 */
export const advisoryAppPermissions=Object.freeze({...permissions.source,...permissions.checks});
export const advisoryAppEvents=Object.freeze(["pull_request"] as const);

/** API 未返回权限时保留未知。向操作者只输出这一安装需要补齐的登记项。 */
function advisoryGrantGaps(installation:Record<string,unknown>) {
  const grants=object(installation.permissions)?installation.permissions:undefined;
  const events=Array.isArray(installation.events)&&installation.events.every(event=>typeof event==="string")?
    installation.events:undefined;
  return {missing_events:events?advisoryAppEvents.filter(event=>!events.includes(event)):null,
    missing_permissions:grants?Object.entries(advisoryAppPermissions).flatMap(([name,required])=>{
      const observed=grants[name];
      if(observed===required||required==="read"&&observed==="write")return [];
      return [{name,required,observed:observed==="read"||observed==="write"?observed:"ABSENT"}];
    }):null};
}

function repositoryPath(owner:string,name:string):string {
  if(!/^[A-Za-z0-9-]{1,39}$/.test(owner)||!/^[A-Za-z0-9_.-]{1,100}$/.test(name)||[".",".."].includes(name))
    throw new GitHubAppError("GITHUB_REPOSITORY_REGISTRATION_INVALID",400);
  return "/repos/"+owner+"/"+name;
}

function finalRulesetPath(repository:string,id:number) {
  if(!Number.isSafeInteger(id)||id<1)throw new GitHubAppError("GITHUB_FINAL_RULESET_ID_INVALID",400);
  return `${repository}/rulesets/${id}?includes_parents=true`;
}
function classicProtectionPath(repository:string,targetRef:string) {
  if(!isFinalTargetBranch(targetRef))throw new GitHubAppError("GITHUB_FINAL_TARGET_REF_INVALID",400);
  return `${repository}/branches/${encodeURIComponent(targetRef.slice("refs/heads/".length))}/protection`;
}

/**
 * 运维可提供单独的规则观察凭据。GitHub 可能只对具有规则访问权限的人员显示绕过名单。
 * 此客户端只允许登记仓库的三种 GET。咨询 App、发布器、Graph 与模型都不会收到该凭据。
 */
export class GitHubProtectionObserver {
  readonly #repo:string;
  readonly #token:string;
  readonly #request:typeof fetch;
  private constructor(repo:string,token:string,request:typeof fetch) {
    this.#repo=repo;this.#token=token;this.#request=request;
  }

  static async forRepository(registration:GitHubRepositoryRegistration,token:string,request:typeof fetch=fetch) {
    if(!/^[A-Za-z0-9_.-]{20,1024}$/.test(token))throw new GitHubAppError("GITHUB_PROTECTION_OBSERVER_TOKEN_INVALID",400);
    const repo=repositoryPath(registration.owner,registration.name);
    const value=await githubRequestJson(request,repo,token,"GET");
    if(!object(value)||githubNumericId(value.id)!==registration.repository_id)
      throw new GitHubAppError("GITHUB_PROTECTION_OBSERVER_REPOSITORY_MISMATCH",403);
    return new GitHubProtectionObserver(repo,token,request);
  }
  readFinalRuleset(rulesetId:number):Promise<unknown> {
    return githubRequestJson(this.#request,finalRulesetPath(this.#repo,rulesetId),this.#token,"GET");
  }
  readClassicBranchProtection(targetRef:string):Promise<unknown> {
    return githubRequestJson(this.#request,classicProtectionPath(this.#repo,targetRef),this.#token,"GET");
  }
}

function appSigner(pem:string):KeyObject {
  let key:KeyObject;
  try {key=createPrivateKey(pem);}
  catch {throw new GitHubAppError("GITHUB_APP_PRIVATE_KEY_INVALID");}
  if(key.asymmetricKeyType!=="rsa"||(key.asymmetricKeyDetails?.modulusLength??0)<2048)
    throw new GitHubAppError("GITHUB_APP_PRIVATE_KEY_INVALID");
  return key;
}

function signAppJwt(appId:string,signer:KeyObject):string {
  const now=Math.floor(Date.now()/1000);
  const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString("base64url");
  const content=encode({alg:"RS256",typ:"JWT"})+"."+encode({iat:now-30,exp:now+300,iss:appId});
  return content+"."+sign("RSA-SHA256",Buffer.from(content),signer).toString("base64url");
}

/** 固定 API，禁止隐式重试/重定向；返回结果受字节上限约束。 */
async function githubRequestJson(request:typeof fetch,path:string,token:string,method:"GET"|"POST"|"PATCH",body?:object):Promise<unknown> {
  let response:Response;
  try {
    response=await request(api+path,{
      method,redirect:"error",signal:AbortSignal.timeout(12_000),
      headers:{authorization:"Bearer "+token,accept:"application/vnd.github+json",
        "x-github-api-version":apiVersion,"content-type":"application/json"},
      ...(body?{body:JSON.stringify(body)}:{}),
    });
  } catch {throw new GitHubAppError("GITHUB_REQUEST_UNCONFIRMED",502);}
  if(!response.ok) {
    await response.body?.cancel().catch(()=>{});
    throw new GitHubAppError([401,403,404].includes(response.status)?"GITHUB_SOURCE_UNAVAILABLE":"GITHUB_API_REJECTED",502);
  }
  const reader=response.body?.getReader();
  if(!reader)throw new GitHubAppError("GITHUB_RESPONSE_MISSING",502);
  const slices:Buffer[]=[];
  let size=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>maxResponse)throw new GitHubAppError("GITHUB_RESPONSE_TOO_LARGE",502);
      slices.push(Buffer.from(value));
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(slices,size)));
  } catch(error) {
    if(error instanceof GitHubAppError)throw error;
    throw new GitHubAppError("GITHUB_RESPONSE_UNCONFIRMED",502);
  } finally {await reader.cancel().catch(()=>{});}
}

export function publicWebhookUrl(value:string):URL {
  let url:URL;
  try {url=new URL(value);}
  catch {throw new GitHubAppError("GITHUB_WEBHOOK_URL_INVALID",400);}
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||!url.hostname||
    ["localhost","127.0.0.1","[::1]"].includes(url.hostname))
    throw new GitHubAppError("GITHUB_WEBHOOK_URL_INVALID",400);
  return url;
}

/**
 * 受信 GitHub 适配器。按项目缩小安装令牌及读/写用途，App 私钥从不离开这一层。
 * readPullRequest 与咨询 Check 的创建及补写均走登记仓库的固定 GitHub API。
 */
export class GitHubClient implements ProductGitSource {
  readonly #appId: string;
  readonly #signer: KeyObject;
  readonly #repositoryPath: string;
  readonly repositoryUrl: string;
  readonly #tokens = new Map<TokenPurpose, InstallationToken>();
  readonly #registration: GitHubRepositoryRegistration;

  constructor(appId: string, pem: string, registration: GitHubRepositoryRegistration,
    private readonly request: typeof fetch = fetch) {
    this.#appId = githubNumericId(appId);
    const ids = [registration.installation_id, registration.repository_id];
    if (ids.some(value => githubNumericId(value) !== value || !Number.isSafeInteger(Number(value))))
      throw new GitHubAppError("GITHUB_REPOSITORY_REGISTRATION_INVALID");
    this.#repositoryPath = repositoryPath(registration.owner,registration.name);
    this.#signer = appSigner(pem);
    this.#registration = Object.freeze({ ...registration });
    this.repositoryUrl = `https://github.com/${registration.owner}/${registration.name}.git`;
  }

  /**
   * 运维首次接入时用 App 身份查指定仓库的安装 ID，随后走现有权限预检。
   * 仓库数字 ID 来自操作员，必须与 GitHub 响应相同。过程中只有短期令牌签发，
   * 返回用于本地配置的仓库身份与权限摘要，无令牌、事件正文或 GitHub 写入。
   */
  static async discoverInstallation(appId:string,pem:string,repository:Omit<GitHubRepositoryRegistration,"installation_id">,
    request:typeof fetch=fetch) {
    const id=githubNumericId(appId),path=repositoryPath(repository.owner,repository.name);
    if(githubNumericId(repository.repository_id)!==repository.repository_id||!Number.isSafeInteger(Number(repository.repository_id)))
      throw new GitHubAppError("GITHUB_REPOSITORY_REGISTRATION_INVALID",400);
    const value=await githubRequestJson(request,path+"/installation",signAppJwt(id,appSigner(pem)),"GET");
    if(!object(value)||githubNumericId(value.app_id)!==id||value.suspended_at!==null)
      throw new GitHubAppError("GITHUB_PREFLIGHT_INSTALLATION_MISMATCH",502);
    const registration:GitHubRepositoryRegistration={...repository,installation_id:githubNumericId(value.id)};
    const proof=await new GitHubClient(id,pem,registration,request).verifyInstallation();
    return {status:"GITHUB_INSTALLATION_DISCOVERED",app_id:id,repository:registration,
      repository_selection:proof.repository_selection,permissions:proof.permissions,
      additional_app_permissions:proof.additional_app_permissions,webhook_delivery_verified:false} as const;
  }

  private jwt():string {return signAppJwt(this.#appId,this.#signer);}

  private requestJson(path:string,token:string,method:"GET"|"POST"|"PATCH",body?:object):Promise<unknown> {
    return githubRequestJson(this.request,path,token,method,body);
  }

  private async token(purpose: TokenPurpose): Promise<string> {
    const cached = this.#tokens.get(purpose);
    if (cached && cached.expiry > Date.now() + 60_000) return cached.token;
    const wanted = permissions[purpose];
    const value = await this.requestJson(`/app/installations/${this.#registration.installation_id}/access_tokens`, this.jwt(), "POST",
      { repository_ids: [Number(this.#registration.repository_id)], permissions: wanted });
    if (!object(value) || typeof value.token !== "string" || !/^[A-Za-z0-9_.-]{20,1024}$/.test(value.token) ||
        typeof value.expires_at !== "string" || !object(value.permissions))
      throw new GitHubAppError("GITHUB_INSTALLATION_TOKEN_INVALID", 502);
    const effective = Object.entries(value.permissions);
    if (Object.entries(wanted).some(([key, grant]) => !effective.some(([name, level]) => name === key && level === grant)) ||
        effective.some(([name, level]) => name === "metadata" ? level !== "read" : !Object.hasOwn(wanted, name)))
      throw new GitHubAppError("GITHUB_INSTALLATION_PERMISSION_MISMATCH", 502);
    if (value.repositories !== undefined && (!Array.isArray(value.repositories) || value.repositories.length !== 1 ||
        !object(value.repositories[0]) || githubNumericId(value.repositories[0].id) !== this.#registration.repository_id))
      throw new GitHubAppError("GITHUB_INSTALLATION_REPOSITORY_MISMATCH", 502);
    const expiry = Date.parse(value.expires_at);
    if (!Number.isFinite(expiry) || expiry <= Date.now() + 60_000) throw new GitHubAppError("GITHUB_INSTALLATION_TOKEN_EXPIRED", 502);
    this.#tokens.set(purpose, { token: value.token, expiry });
    return value.token;
  }

  async readPullRequest(number: number): Promise<GitHubPullRequestSnapshot> {
    if (!Number.isSafeInteger(number) || number < 1) throw new GitHubAppError("INVALID_PULL_REQUEST_NUMBER", 400);
    const value = await this.requestJson(`${this.#repositoryPath}/pulls/${number}`, await this.token("source"), "GET");
    return parsePullRequestSnapshot(value, this.#registration, number);
  }

  /**
   * 策略预检 → 核对仓库数字 ID → 只读当前目标分支的 Active Rules。这里不发 Check，
   * 不查询绕过名单或旧版保护配置。分页不完整时抛出，不能把不完整策略当成没有限制。
   */
  async readActiveBranchRules(targetRef:string):Promise<unknown[]> {
    if(!isFinalTargetBranch(targetRef))throw new GitHubAppError("GITHUB_FINAL_TARGET_REF_INVALID",400);
    const token=await this.token("policy"),repository=await this.requestJson(this.#repositoryPath,token,"GET");
    if(!object(repository)||githubNumericId(repository.id)!==this.#registration.repository_id)
      throw new GitHubAppError("GITHUB_BRANCH_POLICY_REPOSITORY_MISMATCH",502);
    const branchName=encodeURIComponent(targetRef.slice("refs/heads/".length));
    const result:unknown[]=[],seen=new Set<string>();
    for(let page=1;page<=4;page++) {
      const value=await this.requestJson(`${this.#repositoryPath}/rules/branches/${branchName}?per_page=100&page=${page}`,token,"GET");
      if(!Array.isArray(value)||value.length>100||value.some(rule=>!object(rule)||typeof rule.type!=="string"))
        throw new GitHubAppError("GITHUB_BRANCH_RULES_INVALID",502);
      const identity=JSON.stringify(value);
      if(seen.has(identity))throw new GitHubAppError("GITHUB_BRANCH_RULES_PAGINATION_INCOMPLETE",502);
      result.push(...value);
      if(value.length<100)return result;
      seen.add(identity);
    }
    throw new GitHubAppError("GITHUB_BRANCH_RULES_PAGINATION_INCOMPLETE",502);
  }

  /** 只读原 ruleset。未获得绕过名单时，保留 GitHub 返回的字段缺失。 */
  async readFinalRuleset(rulesetId:number):Promise<unknown> {
    return this.requestJson(finalRulesetPath(this.#repositoryPath,rulesetId),await this.token("policy"),"GET");
  }

  /** 只有显式审计会申请 Administration: read 令牌，日常咨询权限保持独立。 */
  async readClassicBranchProtection(targetRef:string):Promise<unknown> {
    return this.requestJson(classicProtectionPath(this.#repositoryPath,targetRef),await this.token("classic_protection_read"),"GET");
  }

  /** 咨询与独立 Final 各用当前 App JWT，按登记仓库检查未暂停的安装。 */
  private async currentRepositoryInstallation() {
    const value=await this.requestJson(this.#repositoryPath+"/installation",this.jwt(),"GET");
    if(!object(value)||githubNumericId(value.id)!==this.#registration.installation_id||
      githubNumericId(value.app_id)!==this.#appId||value.suspended_at!==null||
      !["all","selected"].includes(String(value.repository_selection)))
      throw new GitHubAppError("GITHUB_PREFLIGHT_INSTALLATION_MISMATCH",502);
    return value;
  }

  /**
   * CLI 预检失败后的只读诊断。账户存在有效安装时，指定仓库仍可能没有授权。
   * 两份回执各自保留结果。这里只用 App JWT 查询，不能替代 verifyInstallation 的窄令牌核验。
   */
  async inspectInstallationScope() {
    const [registered,repository]=await Promise.allSettled([
      this.requestJson("/app/installations/"+this.#registration.installation_id,this.jwt(),"GET").then(value=>{
        if(!object(value)||githubNumericId(value.id)!==this.#registration.installation_id||
          githubNumericId(value.app_id)!==this.#appId||(value.suspended_at!==null&&typeof value.suspended_at!=="string"))
          throw new GitHubAppError("GITHUB_PREFLIGHT_INSTALLATION_MISMATCH",502);
        return {status:value.suspended_at===null?"ACTIVE":"SUSPENDED",grants:advisoryGrantGaps(value)};
      }),
      this.currentRepositoryInstallation(),
    ]);
    const errorCode=(cause:unknown)=>cause instanceof GitHubAppError?cause.code:"GITHUB_PREFLIGHT_UNAVAILABLE";
    const grants=repository.status==="fulfilled"?{source:"REPOSITORY_INSTALLATION",...advisoryGrantGaps(repository.value)}:
      registered.status==="fulfilled"?{source:"ACCOUNT_INSTALLATION",...registered.value.grants}:undefined;
    return {registered_installation:registered.status==="fulfilled"?registered.value.status:errorCode(registered.reason),
      repository_installation:repository.status==="fulfilled"?"ACTIVE":errorCode(repository.reason),
      ...(grants?{advisory_grants:grants}:{})};
  }

  /** 咨询 App 核对真实安装和事件，再用窄令牌验证当前仓库的来源读取与检查权限。 */
  async verifyInstallation() {
    const value=await this.currentRepositoryInstallation();
    const gaps=advisoryGrantGaps(value),effective=value.permissions;
    if(gaps.missing_events?.length!==0||gaps.missing_permissions?.length!==0||!object(effective))
      throw new GitHubAppError("GITHUB_PREFLIGHT_APP_CAPABILITY_MISSING",502);
    const repo=await this.requestJson(this.#repositoryPath,await this.token("source"),"GET");
    const fullName=`${this.#registration.owner}/${this.#registration.name}`;
    if(!object(repo)||githubNumericId(repo.id)!==this.#registration.repository_id||typeof repo.full_name!=="string"||
      repo.full_name.toLowerCase()!==fullName.toLowerCase())
      throw new GitHubAppError("GITHUB_PREFLIGHT_REPOSITORY_MISMATCH",502);
    await this.token("checks");
    const excess=Object.keys(effective).filter(name=>name==="metadata"?effective[name]!=="read":
      !Object.hasOwn(advisoryAppPermissions,name)||effective[name]!==advisoryAppPermissions[name as keyof typeof advisoryAppPermissions]).sort();
    return {installation_id:this.#registration.installation_id,repository_id:this.#registration.repository_id,
      repository_selection:value.repository_selection,permissions:"SCOPED_SOURCE_AND_CHECKS_ISSUED",additional_app_permissions:excess} as const;
  }

  /** 独立发布者只需对登记库读取元数据和写 Checks。预检核验实际授权，短期令牌留在适配器。 */
  async verifyFinalPublisherInstallation(advisoryAppId:string) {
    if(githubNumericId(advisoryAppId)===this.#appId)throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_NOT_INDEPENDENT",400);
    const installation=await this.currentRepositoryInstallation();
    if(!object(installation.permissions)||installation.permissions.checks!=="write")
      throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_CHECKS_WRITE_REQUIRED",403);
    // 应限制 App 本身。私钥若配置过宽，缩小单个 token 仍无法证明这个发布身份的最小权限。
    if(Object.entries(installation.permissions).some(([name,grant])=>
      name!=="checks"&&(name!=="metadata"||grant!=="read")))
      throw new GitHubAppError("GITHUB_FINAL_PUBLISHER_PERMISSION_TOO_BROAD",403);
    const repository=await this.requestJson(this.#repositoryPath,await this.token("policy"),"GET");
    if(!object(repository)||githubNumericId(repository.id)!==this.#registration.repository_id||
      typeof repository.full_name!=="string"||repository.full_name.toLowerCase()!==
        `${this.#registration.owner}/${this.#registration.name}`.toLowerCase())
      throw new GitHubAppError("GITHUB_PREFLIGHT_REPOSITORY_MISMATCH",502);
    await this.token("checks");
    return {status:"GITHUB_FINAL_PUBLISHER_INSTALLATION_VERIFIED",app_id:this.#appId,
      installation_id:this.#registration.installation_id,repository_id:this.#registration.repository_id,
      repository_selection:installation.repository_selection,check_published:false,release_authorized:false} as const;
  }

  /** 一次只读请求报告全部配置缺项。URL 和密钥掩码留在适配器，配置结果不代表实际投递。 */
  async inspectWebhookConfiguration(expectedUrl:string) {
    const expected=publicWebhookUrl(expectedUrl).href;
    const current=await this.requestJson("/app/hook/config",this.jwt(),"GET");
    if(!object(current))throw new GitHubAppError("GITHUB_PREFLIGHT_WEBHOOK_RESPONSE_INVALID",502);
    const issues:string[]=[];
    if(current.url!==expected)issues.push("WEBHOOK_URL_MISMATCH");
    if(current.content_type!=="json")issues.push("WEBHOOK_CONTENT_TYPE_MISMATCH");
    if(current.insecure_ssl!=="0"&&current.insecure_ssl!==0)issues.push("WEBHOOK_SSL_VERIFICATION_UNCONFIRMED");
    if(typeof current.secret!=="string"||!current.secret.trim())issues.push("WEBHOOK_SECRET_NOT_CONFIGURED");
    return {configuration:issues.length?"CONFIGURATION_GAPS":"EXPECTED_HTTPS_JSON",issues,delivery_verified:false} as const;
  }

  /** 已要求验收实际投递时沿用严格门禁，只有配置全匹配才继续回查原收件。 */
  async verifyWebhookConfiguration(expectedUrl:string) {
    const inspected=await this.inspectWebhookConfiguration(expectedUrl);
    if(inspected.issues.some(issue=>issue!=="WEBHOOK_SECRET_NOT_CONFIGURED"))
      throw new GitHubAppError("GITHUB_PREFLIGHT_WEBHOOK_CONFIG_MISMATCH",502);
    if(inspected.issues.length)
      throw new GitHubAppError("GITHUB_PREFLIGHT_WEBHOOK_SECRET_REQUIRED",502);
    return {configuration:"EXPECTED_HTTPS_JSON",delivery_verified:false} as const;
  }

  /**
   * App JWT 回读 GitHub 自己的投递历史。只输出路由身份和签名指纹；原头、事件正文和
   * 响应正文都留在适配器。历史 JSON 不是原字节，不能用重序列化来冒充本地验签。
   */
  async readDeliveryProof(deliveryNumber:string,webhookUrl:string):Promise<GitHubDeliveryProof> {
    const {proof,action,body}=await this.readOriginalDelivery(deliveryNumber,webhookUrl,"pull_request");
    if(!Number.isSafeInteger(body.number)||Number(body.number)<1||
      !object(body.pull_request)||body.pull_request.number!==body.number)
      throw new GitHubAppError("GITHUB_DELIVERY_PROOF_MISMATCH",502);
    return {...proof,pull_request:Number(body.number),action};
  }

  /** 用 App JWT 回读 GitHub 保留的原 ping 和验签响应，独立核对 HTTPS 到本机接收器的传输。 */
  async readWebhookPing(deliveryNumber:string,webhookUrl:string,receiverSecret:string) {
    if(Buffer.byteLength(receiverSecret)<32||Buffer.byteLength(receiverSecret)>1024)throw new GitHubAppError("INVALID_WEBHOOK_SECRET",400);
    const id=githubNumericId(deliveryNumber),expected=publicWebhookUrl(webhookUrl).href;
    const value=await this.requestJson("/app/hook/deliveries/"+id,this.jwt(),"GET");
    if(!object(value)||githubNumericId(value.id)!==id||value.event!=="ping"||value.url!==expected||value.status_code!==202||
      typeof value.delivered_at!=="string"||!Number.isFinite(Date.parse(value.delivered_at))||
      !object(value.request)||!object(value.request.headers)||!object(value.request.payload)||
      !object(value.response)||typeof value.response.payload!=="string"||Buffer.byteLength(value.response.payload)>1024)
      throw new GitHubAppError("GITHUB_PING_DELIVERY_MISMATCH",409);
    const headers=value.request.headers,delivery=canonicalDeliveryId(value.guid);
    const hook=githubNumericId(uniqueHeader(headers,"x-github-hook-id"));
    const signature=deliverySignatureDigest(uniqueHeader(headers,"x-hub-signature-256"));
    let receipt:unknown;
    try{receipt=JSON.parse(value.response.payload);}catch{throw new GitHubAppError("GITHUB_PING_RECEIPT_MISSING",409);}
    const mac=webhookPingReceiptMac(receiverSecret,delivery,hook,signature);
    if(uniqueHeader(headers,"x-github-event")!=="ping"||canonicalDeliveryId(uniqueHeader(headers,"x-github-delivery"))!==delivery||
      githubNumericId(value.request.payload.hook_id)!==hook||!object(receipt)||Object.keys(receipt).length!==5||
      receipt.receipt!==signedPingReceipt||receipt.delivery_id!==delivery||receipt.hook_id!==hook||receipt.signature_sha256!==signature||
      typeof receipt.receipt_mac!=="string"||!/^[a-f0-9]{64}$/.test(receipt.receipt_mac)||
      !timingSafeEqual(Buffer.from(receipt.receipt_mac,"hex"),Buffer.from(mac,"hex")))
      throw new GitHubAppError("GITHUB_PING_RECEIPT_MISMATCH",409);
    return {status:"GITHUB_SIGNED_WEBHOOK_PING_VERIFIED",app_id:this.#appId,remote_delivery_id:id,delivery_id:delivery,
      hook_id:hook,delivered_at:value.delivered_at,http_status:202,repository_installation_verified:false,
      business_executed:false,check_published:false,release_authorized:false} as const;
  }

  /** GitHub 原生投递回读绑定临时队列 head，独立于常规 PR 规划。 */
  async readMergeGroupDeliveryProof(deliveryNumber:string,webhookUrl:string):Promise<GitHubMergeGroupProof> {
    const {proof,action,body}=await this.readOriginalDelivery(deliveryNumber,webhookUrl,"merge_group");
    const group=body.merge_group;
    if(action!=="checks_requested"||!object(group)||typeof group.base_ref!=="string"||typeof group.head_ref!=="string"||
      !isFinalMergeQueueRef(group.base_ref,group.head_ref))throw new GitHubAppError("GITHUB_MERGE_GROUP_PROOF_INVALID",502);
    return {...proof,app_id:this.#appId,target_ref:group.base_ref,base_sha:checkedCommit(group.base_sha),
      head_ref:group.head_ref,head_sha:checkedCommit(group.head_sha)};
  }

  /** 普通受保护 PR 的原投递也绑定 head 与 base；正式候选树来自随后回读的测试合并提交。 */
  async readPullRequestMergeDeliveryProof(deliveryNumber:string,webhookUrl:string):Promise<GitHubPullRequestMergeProof> {
    const {proof,action,body}=await this.readOriginalDelivery(deliveryNumber,webhookUrl,"pull_request");
    if(!Number.isSafeInteger(body.number)||Number(body.number)<1)throw new GitHubAppError("GITHUB_DELIVERY_PROOF_MISMATCH",502);
    const number=Number(body.number),snapshot=parsePullRequestSnapshot(body.pull_request,this.#registration,number);
    if(snapshot.state!=="open"||snapshot.draft||snapshot.source_repository_id!==snapshot.repository_id)
      throw new GitHubAppError("GITHUB_PR_TEST_MERGE_SCOPE_DENIED",403);
    return {...proof,app_id:this.#appId,pull_request:number,action,snapshot};
  }

  private async readOriginalDelivery(deliveryNumber:string,webhookUrl:string,event:"pull_request"|"merge_group") {
    const id=githubNumericId(deliveryNumber),expected=publicWebhookUrl(webhookUrl).href;
    const value=await this.requestJson("/app/hook/deliveries/"+id,this.jwt(),"GET");
    if(!object(value)||githubNumericId(value.id)!==id||value.event!==event||value.url!==expected||
      typeof value.status_code!=="number"||value.status_code<200||value.status_code>=300||typeof value.action!=="string"||
      githubNumericId(value.installation_id)!==this.#registration.installation_id||
      githubNumericId(value.repository_id)!==this.#registration.repository_id||!object(value.request)||
      !object(value.request.payload)||!object(value.request.headers))
      throw new GitHubAppError("GITHUB_DELIVERY_PROOF_MISMATCH",502);
    const raw=value.request.payload,headers=value.request.headers,deliveryId=canonicalDeliveryId(value.guid);
    const header=(name:string)=>uniqueHeader(headers,name);
    if(raw.action!==value.action||!object(raw.repository)||githubNumericId(raw.repository.id)!==this.#registration.repository_id||
      !object(raw.installation)||githubNumericId(raw.installation.id)!==this.#registration.installation_id||
      canonicalDeliveryId(header("x-github-delivery"))!==deliveryId||header("x-github-event")!==event)
      throw new GitHubAppError("GITHUB_DELIVERY_PROOF_MISMATCH",502);
    return {proof:{remote_id:id,delivery_id:deliveryId,signature_sha256:deliverySignatureDigest(header("x-hub-signature-256")),
      installation_id:this.#registration.installation_id,repository_id:this.#registration.repository_id},action:value.action,body:raw};
  }

  /** 通过只读队列令牌回读同一临时 ref 与提交树。队列重新构建时旧投递立即失配。 */
  async readMergeGroupTree(group:GitHubMergeGroupProof):Promise<string> {
    if(group.app_id!==this.#appId||group.installation_id!==this.#registration.installation_id||
      group.repository_id!==this.#registration.repository_id||!isFinalMergeQueueRef(group.target_ref,group.head_ref))
      throw new GitHubAppError("GITHUB_MERGE_GROUP_SCOPE_DENIED",403);
    const head=checkedCommit(group.head_sha),token=await this.token("merge_group");
    const ref=group.head_ref.slice("refs/".length).split("/").map(segment=>encodeURIComponent(segment)).join("/");
    const value=await this.requestJson(`${this.#repositoryPath}/git/ref/${ref}`,token,"GET");
    if(!object(value)||value.ref!==group.head_ref||!object(value.object)||value.object.type!=="commit")
      throw new GitHubAppError("GITHUB_MERGE_GROUP_REF_INVALID",502);
    if(checkedCommit(value.object.sha)!==head)throw new GitHubAppError("GITHUB_MERGE_GROUP_HEAD_MOVED",409);
    return (await this.protectedCommit(head,token)).tree;
  }

  /**
   * GET 当前 PR → mergeable/test merge SHA → Git 对象的两个父提交和树。
   * GitHub 仍在计算 mergeability 或已经改变任意父提交时，本次证据不能用于原候选。
   */
  async readPullRequestTestMergeTree(proof:GitHubPullRequestMergeProof,candidate:string):Promise<string> {
    if(proof.app_id!==this.#appId||proof.installation_id!==this.#registration.installation_id||
      proof.repository_id!==this.#registration.repository_id||!Number.isSafeInteger(proof.pull_request)||proof.pull_request<1)
      throw new GitHubAppError("GITHUB_PR_TEST_MERGE_SCOPE_DENIED",403);
    const token=await this.token("source"),expected=checkedCommit(candidate);
    const value=await this.requestJson(`${this.#repositoryPath}/pulls/${proof.pull_request}`,token,"GET");
    const live=parsePullRequestSnapshot(value,this.#registration,proof.pull_request),old=proof.snapshot;
    if(live.state!=="open"||live.draft||live.source_repository_id!==old.repository_id||
      live.candidate_sha!==old.candidate_sha||live.target_sha!==old.target_sha||live.target_ref!==old.target_ref)
      throw new GitHubAppError("GITHUB_PR_TEST_MERGE_INPUT_MOVED",409);
    if(!object(value)||value.mergeable!==true)throw new GitHubAppError("GITHUB_PR_TEST_MERGE_NOT_AVAILABLE",409);
    if(checkedCommit(value.merge_commit_sha)!==expected)throw new GitHubAppError("GITHUB_PR_TEST_MERGE_SHA_MOVED",409);
    const commit=await this.protectedCommit(expected,token);
    if(!Array.isArray(commit.parents)||commit.parents.length!==2||
      !commit.parents.every((parent,index)=>object(parent)&&parent.sha===[old.target_sha,old.candidate_sha][index]))
      throw new GitHubAppError("GITHUB_PR_TEST_MERGE_PARENT_MISMATCH",409);
    return commit.tree;
  }

  /** 受信来源端固定回读一个 Git 提交。只返回树和供测试合并核对的父提交字段。 */
  private async protectedCommit(head:string,token:string) {
    const commit=await this.requestJson(`${this.#repositoryPath}/git/commits/${head}`,token,"GET");
    if(!object(commit)||commit.sha!==head||!object(commit.tree))throw new GitHubAppError("GITHUB_PROTECTED_COMMIT_INVALID",502);
    return {tree:checkedCommit(commit.tree.sha),parents:commit.parents};
  }

  /** 只读取本项目的精确提交对象；装配器、模型和实验均拿不到安装令牌。 */
  async fetchCommits(directory: string, commits: readonly string[]): Promise<void> {
    await fetchGitHubObjects(directory, this.repositoryUrl, commits, await this.token("source"));
  }

  /** 仅发布咨询检查。固定名称与资格检查分开；尚未验证的项目永不会写 success。 */
  async createAdvisoryCheck(check: AdvisoryCheck): Promise<string> {
    const body = advisoryCheckBody(check);
    const value = await this.requestJson(`${this.#repositoryPath}/check-runs`, await this.token("checks"), "POST", {
      ...body, head_sha: check.candidate_sha, external_id: check.external_id,
    });
    return this.checkReceipt(value, check);
  }

  /**
   * GitHubNativeR6Checks 先复核原 Check 并登记补写账本，再调用此端口。
   * 已有 Check 的数字 ID 来自原回执。响应须保持原 Check、App、提交和外部 ID。
   */
  async updateR6EvidenceCheck(checkId: string, check: AdvisoryCheck): Promise<string> {
    if (check.kind !== "R6_EVIDENCE" || githubNumericId(checkId) !== checkId)
      throw new GitHubAppError("GITHUB_R6_CHECK_UPDATE_TARGET_INVALID", 400);
    const body = advisoryCheckBody(check);
    const value = await this.requestJson(`${this.#repositoryPath}/check-runs/${checkId}`,
      await this.token("checks"), "PATCH", body);
    if (this.checkReceipt(value, check) !== checkId)
      throw new GitHubAppError("GITHUB_R6_CHECK_UPDATE_RECEIPT_MISMATCH", 502);
    return checkId;
  }

  /** UNKNOWN 按原 App、提交、检查名与外部操作身份对账，使用独立的 Checks read 令牌。 */
  async findAdvisoryCheck(check: AdvisoryCheck): Promise<string | null> {
    const rows=await this.commitCheckRows(check.candidate_sha,advisoryCheckIdentity(check).name);
    const matches=rows.filter(row=>row.external_id===check.external_id);
    if(matches.length>1)throw new GitHubAppError("GITHUB_CHECK_LOOKUP_AMBIGUOUS",502);
    return matches.length?this.checkReceipt(matches[0],check):null;
  }

  /** 只用原安装的 Checks read 核对指定发布者在准确合并提交上的 Final 状态。 */
  async readProtectedFinalChecks(candidateSha:string,publisherAppId=this.#appId) {
    if(!/^[1-9][0-9]{0,19}$/.test(publisherAppId))throw new GitHubAppError("GITHUB_FINAL_CHECK_APP_ID_INVALID",400);
    const rows=await this.commitCheckRows(candidateSha,protectedFinalCheckName,publisherAppId);
    const allowed=new Set(["queued","in_progress","requested","waiting","pending","completed"]);
    const passes=new Set(["success","neutral","skipped"]);
    return rows.map(row=>{
      if(!object(row.app)||githubNumericId(row.app.id)!==publisherAppId||row.name!==protectedFinalCheckName||
        row.head_sha!==candidateSha||typeof row.status!=="string"||!allowed.has(row.status)||
        (row.status==="completed"?typeof row.conclusion!=="string":row.conclusion!==null))
        throw new GitHubAppError("GITHUB_FINAL_CHECK_INVENTORY_MISMATCH",502);
      // GitHub 允许这三种 conclusion 满足 required check。此事实独立于本系统的发布批准。
      return {id:githubNumericId(row.id),could_satisfy_required_check:row.status==="completed"&&passes.has(String(row.conclusion))};
    });
  }

  /** 对账按原提交、独立 App、Final 名称和稳定外部 ID 查找，只核验符合发布协议的回执。 */
  async findProtectedFinalCheck(candidateSha:string,publisherAppId:string,operationRef:string):Promise<string|null> {
    if(!/^[1-9][0-9]{0,19}$/.test(publisherAppId)||publisherAppId===this.#appId||!/^final-check:[0-9a-f]{64}$/.test(operationRef))
      throw new GitHubAppError("GITHUB_FINAL_CHECK_LOOKUP_SCOPE_INVALID",400);
    const rows=await this.commitCheckRows(candidateSha,protectedFinalCheckName,publisherAppId);
    const matches=rows.filter(row=>row.external_id===operationRef);
    if(matches.length>1)throw new GitHubAppError("GITHUB_FINAL_CHECK_LOOKUP_AMBIGUOUS",502);
    const row=matches[0];
    return row?this.protectedFinalReceipt(row,candidateSha,publisherAppId,operationRef):null;
  }

  /** 独立发布器只接受首次派发身份，使用固定载荷；候选、说明和结论不会由模型注入。 */
  async createProtectedFinalCheck(dispatch:FinalDispatchStart):Promise<string> {
    if(dispatch.status!=="FINAL_CHECK_DISPATCH_STARTED"||dispatch.source_app_id===this.#appId||
      dispatch.publisher.app_id!==this.#appId||dispatch.publisher.installation_id!==this.#registration.installation_id||
      dispatch.publisher.repository_id!==this.#registration.repository_id||!/^final-check:[0-9a-f]{64}$/.test(dispatch.operation_ref))
      throw new GitHubAppError("GITHUB_FINAL_DISPATCH_SCOPE_INVALID",400);
    const candidate=checkedCommit(dispatch.candidate_sha);
    const value=await this.requestJson(this.#repositoryPath+"/check-runs",await this.token("checks"),"POST",{
      name:protectedFinalCheckName,head_sha:candidate,external_id:dispatch.operation_ref,status:"completed",conclusion:"success",
      output:{title:protectedFinalCheckName,summary:protectedFinalSummary},
    });
    return this.protectedFinalReceipt(value,candidate,this.#appId,dispatch.operation_ref);
  }

  private protectedFinalReceipt(row:unknown,candidateSha:string,publisherAppId:string,operationRef:string) {
    if(!object(row)||!object(row.app)||githubNumericId(row.app.id)!==publisherAppId||row.name!==protectedFinalCheckName||
      row.head_sha!==candidateSha||row.external_id!==operationRef||
      row.status!=="completed"||row.conclusion!=="success"||!object(row.output)||row.output.title!==protectedFinalCheckName||
      row.output.summary!==protectedFinalSummary)
      throw new GitHubAppError("GITHUB_FINAL_CHECK_RECEIPT_MISMATCH",502);
    return githubNumericId(row.id);
  }

  /**
   * 检查查询共享稳定分页。数量不一致或页面间重复 Check ID 时保留未知。
   * 四页查询和取令牌的超时上界适配咨询 Check 的原发布租约。
   */
  private async commitCheckRows(candidateSha:string,checkName:string,appId=this.#appId) {
    checkedCommit(candidateSha);
    const token=await this.token("check_read");
    const query=new URLSearchParams({app_id:appId,check_name:checkName,filter:"all",per_page:String(checksPerPage)});
    const rows=new Map<string,Record<string,unknown>>();
    let total:number|undefined;
    for(let page=1;page<=maxCheckPages;page++){
      // page 与其他参数都由本地构造，凭据始终用于固定仓库、提交和 API 入口。
      query.set("page",String(page));
      const value=await this.requestJson(`${this.#repositoryPath}/commits/${candidateSha}/check-runs?${query}`,token,"GET");
      if(!object(value)||!Array.isArray(value.check_runs)||typeof value.total_count!=="number"||
        !Number.isSafeInteger(value.total_count)||value.total_count<0||(total!==undefined&&value.total_count!==total))
        throw new GitHubAppError("GITHUB_CHECK_LOOKUP_INCOMPLETE",502);
      total=value.total_count;
      if(total>maxCheckPages*checksPerPage)throw new GitHubAppError("GITHUB_CHECK_LOOKUP_PAGE_LIMIT",502);
      if(value.check_runs.length!==Math.min(checksPerPage,total-rows.size))
        throw new GitHubAppError("GITHUB_CHECK_LOOKUP_INCOMPLETE",502);
      for(const row of value.check_runs){
        if(!object(row))throw new GitHubAppError("GITHUB_CHECK_LOOKUP_INCOMPLETE",502);
        const id=githubNumericId(row.id);
        if(rows.has(id))throw new GitHubAppError("GITHUB_CHECK_LOOKUP_INCOMPLETE",502);
        rows.set(id,row);
      }
      if(rows.size===total)return [...rows.values()];
    }
    throw new GitHubAppError("GITHUB_CHECK_LOOKUP_INCOMPLETE",502);
  }

  private checkReceipt(value: unknown, expected: AdvisoryCheck): string {
    const identity = advisoryCheckIdentity(expected);
    if (!object(value) || !object(value.app) || !object(value.output) ||
        githubNumericId(value.app.id) !== this.#appId || value.name !== identity.name ||
        value.head_sha !== expected.candidate_sha || value.external_id !== expected.external_id ||
        value.conclusion !== identity.conclusion || value.status !== "completed" ||
        (expected.details_url !== undefined && value.details_url !== expected.details_url) ||
        value.output.title !== expected.title || value.output.summary !== expected.summary)
      throw new GitHubAppError("GITHUB_CHECK_RECEIPT_MISMATCH", 502);
    return githubNumericId(value.id);
  }
}
