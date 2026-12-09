import assert from "node:assert/strict";
import test from "node:test";
import {advisoryInstallManifest} from "./install-manifest.js";

const valid=["--name","EvidCodingAgent","--app-url","https://verification.example.org/",
  "--webhook-url","https://ingress.example.org/github/webhook","--redirect-url","https://verification.example.org/register/complete"];

test("安装清单只订阅 PR，并使用现有咨询 Check 的最小权限",()=>{
  assert.deepEqual(advisoryInstallManifest(valid),{
    name:"EvidCodingAgent",url:"https://verification.example.org/",public:false,
    redirect_url:"https://verification.example.org/register/complete",
    hook_attributes:{url:"https://ingress.example.org/github/webhook",active:true},
    default_permissions:{contents:"read",pull_requests:"read",checks:"write"},default_events:["pull_request"],
  });
});

test("安装清单拒绝凭据在 URL 中、未配置地址及自报权限",()=>{
  const args=[...valid];args[5]="https://user:credential@ingress.example.org/github/webhook";
  assert.throws(()=>advisoryInstallManifest(args),/GITHUB_WEBHOOK_URL_INVALID/);
  assert.throws(()=>advisoryInstallManifest(valid.slice(0,-2)),/GITHUB_APP_MANIFEST_USAGE/);
  assert.throws(()=>advisoryInstallManifest([...valid,"--permissions","contents:write"]),/GITHUB_APP_MANIFEST_USAGE/);
});
