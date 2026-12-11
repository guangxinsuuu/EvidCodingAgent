import {parseArgs} from "node:util";
import {GitHubAppError} from "./errors.js";
import {advisoryAppEvents,advisoryAppPermissions,publicWebhookUrl} from "./github.js";

/**
 * CLI 参数 → GitHub App 注册清单。先输出可复核的权限、事件和地址，由管理员
 * 在其选定的账户中注册。生成过程不读取密钥、不联网，也不获得安装身份。
 */
export function advisoryInstallManifest(args:string[]) {
  let options;
  try {
    options=parseArgs({args,strict:true,allowPositionals:false,options:{
      "app-url":{type:"string"},"webhook-url":{type:"string"},"redirect-url":{type:"string"},name:{type:"string"},
    }}).values;
  } catch {
    throw new GitHubAppError("GITHUB_APP_MANIFEST_USAGE",400);
  }
  const {name,"app-url":appUrl,"webhook-url":webhookUrl,"redirect-url":redirectUrl}=options;
  if(!appUrl||!webhookUrl||!redirectUrl||name!==undefined&&(!name.trim()||name.length>100||/[\x00-\x1f\x7f]/.test(name)))
    throw new GitHubAppError("GITHUB_APP_MANIFEST_USAGE",400);
  return {
    ...(name?{name}:{}),url:publicWebhookUrl(appUrl).href,redirect_url:publicWebhookUrl(redirectUrl).href,
    hook_attributes:{url:publicWebhookUrl(webhookUrl).href,active:true},public:false,
    default_permissions:{...advisoryAppPermissions},default_events:[...advisoryAppEvents],
  };
}
