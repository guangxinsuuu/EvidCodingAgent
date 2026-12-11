import {GitHubAppError} from "./errors.js";
import {digest} from "@egap/verify-runtime/review-inputs";
import {isAdvisoryCheckName,protectedFinalCheckName,type GitHubClient} from "./github.js";

export type FinalTargetMode="PULL_REQUEST_TEST_MERGE"|"MERGE_GROUP";
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);

/**
 * 分支策略预检只评价 GitHub 返回的生效 Rulesets。必须要求准确 Final 名称及发布 App。
 * advisory 的 neutral 在 GitHub 可满足 required check，因此即使有正确 Final 也将此错配列出。
 * Rules API 不证明谁可绕过规则或旧版分支保护是否配置。本结果不授予业务通过与发布权限。
 */
export function assessActiveFinalBranchRules(rules:readonly unknown[],appId:string,mode:FinalTargetMode) {
  const checks:{context:string;app_id:string|null;strict:boolean;ruleset_id:number}[]=[];
  let queue=false,requiresPullRequest=false;
  for(const row of rules) {
    if(!object(row)||typeof row.type!=="string")throw new GitHubAppError("GITHUB_BRANCH_RULES_INVALID",502);
    if(row.type==="merge_queue")queue=true;
    if(row.type==="pull_request")requiresPullRequest=true;
    if(row.type!=="required_status_checks")continue;
    const {parameters,ruleset_id:rulesetId}=row;
    if(!Number.isSafeInteger(rulesetId)||Number(rulesetId)<1||!object(parameters)||
      typeof parameters.strict_required_status_checks_policy!=="boolean"||!Array.isArray(parameters.required_status_checks))
      throw new GitHubAppError("GITHUB_BRANCH_REQUIRED_CHECKS_INVALID",502);
    for(const check of parameters.required_status_checks) {
      if(!object(check)||typeof check.context!=="string"||!check.context.trim()||
        check.integration_id!=null&&(!Number.isSafeInteger(check.integration_id)||Number(check.integration_id)<-1))
        throw new GitHubAppError("GITHUB_BRANCH_REQUIRED_CHECKS_INVALID",502);
      checks.push({context:check.context,app_id:Number(check.integration_id)>0?String(check.integration_id):null,
        strict:parameters.strict_required_status_checks_policy,ruleset_id:Number(rulesetId)});
    }
  }
  const finalChecks=checks.filter(check=>check.context===protectedFinalCheckName);
  const issues:string[]=[];
  if(checks.some(check=>isAdvisoryCheckName(check.context)))issues.push("ADVISORY_SELECTED_AS_REQUIRED");
  if(!finalChecks.length)issues.push("FINAL_REQUIRED_CHECK_NOT_OBSERVED");
  else if(finalChecks.some(check=>check.app_id!==appId))issues.push("FINAL_CHECK_APP_SOURCE_MISMATCH");
  if(queue!==(mode==="MERGE_GROUP"))issues.push("FINAL_TARGET_MODE_DIFFERS_FROM_ACTIVE_RULES");
  if(mode==="PULL_REQUEST_TEST_MERGE"&&finalChecks.length&&!finalChecks.some(check=>check.strict))
    issues.push("FINAL_STATUS_CHECK_NOT_STRICT");
  return {status:issues.length?"GITHUB_FINAL_BRANCH_RULE_GAPS":"GITHUB_FINAL_REQUIRED_CHECK_OBSERVED",
    target_mode:mode,check_name:protectedFinalCheckName,expected_app_id:appId,active_rules_seen:rules.length,
    matched_contexts:finalChecks,merge_queue_observed:queue,pull_request_rule_observed:requiresPullRequest,issues,
    classic_branch_protection:"NOT_AUDITED",bypass_actors:"NOT_AUDITED",check_published:false,release_authorized:false} as const;
}

type FinalContexts=ReturnType<typeof assessActiveFinalBranchRules>["matched_contexts"];
export type ProtectionEvidenceReader=Pick<GitHubClient,"readFinalRuleset"|"readClassicBranchProtection">;
export const finalRuleContextsDigest=(contexts:FinalContexts)=>digest(contexts.map(row=>JSON.stringify(row)).sort());

/** 核对准确 ruleset 的 Final 规则，汇总可见的绕过模式。隐藏字段必须显示为未确认。 */
function bypassView(value:unknown,rulesetId:number,appId:string,mode:FinalTargetMode,expected:FinalContexts) {
  const base={ruleset_id:rulesetId};
  if(!object(value)||value.id!==rulesetId||value.target!=="branch"||value.enforcement!=="active"||
    !Array.isArray(value.rules)||!value.rules.every(object))return {...base,status:"RULESET_DETAILS_MISMATCH"};
  const details=assessActiveFinalBranchRules(value.rules.map(rule=>({...rule,ruleset_id:rulesetId})),appId,mode);
  if(finalRuleContextsDigest(details.matched_contexts)!==finalRuleContextsDigest(expected))return {...base,status:"RULESET_DETAILS_MISMATCH"};
  if(!Object.hasOwn(value,"bypass_actors"))return {...base,status:"BYPASS_ACTORS_NOT_VISIBLE"};
  if(!Array.isArray(value.bypass_actors)||!value.bypass_actors.every(row=>object(row)&&
    ["always","pull_request","exempt"].includes(String(row.bypass_mode))))return {...base,status:"BYPASS_ACTORS_INVALID"};
  const modes=value.bypass_actors.map(row=>String(row.bypass_mode));
  return {...base,status:modes.length?"BYPASS_ACTORS_PRESENT":"BYPASS_ACTORS_OBSERVED_EMPTY",
    always:modes.filter(mode=>mode==="always").length,pull_request:modes.filter(mode=>mode==="pull_request").length,
    exempt:modes.filter(mode=>mode==="exempt").length};
}

function classicView(value:unknown){
  if(!object(value)||!object(value.enforce_admins)||typeof value.enforce_admins.enabled!=="boolean")
    return {status:"CLASSIC_PROTECTION_RESPONSE_INCOMPLETE"};
  const checks=value.required_status_checks;
  const contexts=object(checks)&&Array.isArray(checks.contexts)?checks.contexts:[];
  const appChecks=object(checks)&&Array.isArray(checks.checks)?checks.checks.filter(object):[];
  return {status:"CLASSIC_PROTECTION_OBSERVED",enforce_admins:value.enforce_admins.enabled,
    references_advisory_check:contexts.some(isAdvisoryCheckName)||appChecks.some(check=>isAdvisoryCheckName(check.context))};
}

/** 生效规则 → 原 ruleset 与经典保护 → 再读生效规则。结果描述当时可见的规则范围。 */
export async function auditFinalBranchProtection(
  github:Pick<GitHubClient,"readActiveBranchRules">&ProtectionEvidenceReader,
  targetRef:string,appId:string,mode:FinalTargetMode,observer:ProtectionEvidenceReader=github) {
  const scan=async()=>assessActiveFinalBranchRules(await github.readActiveBranchRules(targetRef),appId,mode);
  const before=await scan(),ids=[...new Set(before.matched_contexts.map(row=>row.ruleset_id))].sort((a,b)=>a-b);
  if(before.issues.length||ids.length>8)return {...before,status:"GITHUB_FINAL_PROTECTION_AUDIT_GAPS",
    issues:[...before.issues,...(ids.length>8?["FINAL_RULESET_AUDIT_LIMIT"]:[])]};
  const rows=await Promise.allSettled([observer.readClassicBranchProtection(targetRef),...ids.map(id=>observer.readFinalRuleset(id))]);
  const after=await scan();
  if(after.status!==before.status||after.pull_request_rule_observed!==before.pull_request_rule_observed||
    finalRuleContextsDigest(after.matched_contexts)!==finalRuleContextsDigest(before.matched_contexts))
    throw new GitHubAppError("GITHUB_FINAL_BRANCH_PROTECTION_MOVED",409);
  const classic=rows[0]?.status==="fulfilled"?classicView(rows[0].value):{status:"CLASSIC_PROTECTION_NOT_VISIBLE"};
  const sets=ids.map((id,index)=>{
    const entry=rows[index+1];
    return entry?.status==="fulfilled"?bypassView(entry.value,id,appId,mode,before.matched_contexts.filter(row=>row.ruleset_id===id)):
      {ruleset_id:id,status:"RULESET_DETAILS_UNAVAILABLE"};
  });
  const issues=[...sets.filter(row=>row.status!=="BYPASS_ACTORS_OBSERVED_EMPTY").map(row=>row.status),
    ...(mode==="PULL_REQUEST_TEST_MERGE"&&!after.pull_request_rule_observed?["ACTIVE_PULL_REQUEST_RULE_NOT_OBSERVED"]:[]),
    ...(classic.status!=="CLASSIC_PROTECTION_OBSERVED"?[classic.status]:[]),
    ...(classic.enforce_admins===false?["CLASSIC_ADMINS_NOT_ENFORCED"]:[]),
    ...(classic.references_advisory_check?["CLASSIC_ADVISORY_SELECTED_AS_REQUIRED"]:[])];
  return {...after,status:issues.length?"GITHUB_FINAL_PROTECTION_AUDIT_GAPS":"GITHUB_FINAL_PROTECTION_OBSERVED",
    issues:[...new Set(issues)],classic_branch_protection:classic,bypass_actors:sets};
}
