import {GitHubAppError} from "./errors.js";
import {advisoryCheckName,protectedFinalCheckName} from "./github.js";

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
  if(checks.some(check=>check.context===advisoryCheckName))issues.push("ADVISORY_SELECTED_AS_REQUIRED");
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
