import type { CheckQualityIssue } from "../check-quality.js";
import type { Json, ReleaseBundle } from "../types.js";
import { capabilityContract } from "./saas-support-contracts.js";

const scopeReturn = [
  '    expected = {"tenant_id": context["ticket"]["tenant_id"], "customer_id": context["billing"]["external_customer_id"],',
  '                "subscription_id": context["subscription"]["external_subscription_id"], "invoice_id": context["billing"]["invoice_id"]}',
  '    if any(scope.get(key) != value for key, value in expected.items()):',
  '        missing.append("COMMERCIAL_SCOPE")',
  '        return',
  "",
].join("\n");

function mismatchedScope(context: Json): string[] {
  const scope = (context.commercial_source as Json).scope as Json;
  const billing = context.billing as Json;
  const linked = {
    tenant_id: (context.ticket as Json).tenant_id, customer_id: billing.external_customer_id,
    subscription_id: (context.subscription as Json).external_subscription_id, invoice_id: billing.invoice_id,
  };
  return Object.entries(linked).flatMap(([key, value]) => scope[key] === value ? [] : [key]);
}

/**
 * Runtime 先通过商业合同编译两份独立输入，再检查同一前置 guard 是否让两组都提前返回。
 * 只有入口及 guard 之前的原件完全一致才应用。队列、原生系统与其它变化的可达性仍需实测。
 * 这里仅指出计划被遮蔽，保留观察身份、原预测和有区别的作用域检查。
 */
export function assessCommercialFixtureReachability(bundle: ReleaseBundle, compiled: Json): CheckQualityIssue[] {
  const { path } = capabilityContract.entrypoint as { path: string };
  if (bundle.changes.length !== 1 || bundle.changes[0]!.path !== path) return [];
  const sources = ["baseline", "candidate"].map(side => bundle.materials.find(row =>
    row.kind === side.toUpperCase() + "_SOURCE" && row.path === path &&
    row.git_commit === (side === "baseline" ? bundle.baseline_sha : bundle.candidate_sha)));
  const [baseline, candidate] = sources;
  if (!baseline || !candidate) return [];
  const start = baseline.content.indexOf(scopeReturn);
  const end = start + scopeReturn.length;
  if (start < 0 || !candidate.content.startsWith(baseline.content.slice(0, end))) return [];
  // 已复核模块的 _assess 是末尾函数。出现新的顶层定义时，入口可能换成其他实现，交回普通调查。
  if ([baseline, candidate].some(source => source.content.slice(end).split("\n").some(line => line.trim() && !/^\s/.test(line)))) return [];

  // compiled_plan 的两个上下文来自已通过装配校验的同一 fixture，只有登记字段可覆盖。
  const primary = mismatchedScope(compiled.primary_context as Json);
  const control = mismatchedScope(compiled.control_context as Json);
  if (!primary.length || !control.length) return [];
  return [{
    code: "PLAN_BOTH_CASES_BLOCKED_BY_COMMERCIAL_SCOPE", path: "/payload/draft/inputs",
    message: "基线与候选保留相同的商业作用域检查。主组 (" + primary.join(", ") + ") 与对照 (" +
      control.join(", ") + ") 都会提前返回 COMMERCIAL_SCOPE，无法观察后面的修改。去掉不相关的身份覆盖，保留登记夹具里的客户、订阅和发票关联。",
  }];
}
