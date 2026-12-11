import type { ReviewDecisionProposal } from "@egap/contracts";
import type { PlanningConfirmation } from "./planning-confirmation.js";
import type { CheckQualityIssue } from "./check-quality.js";
import type { PlanDraftCompilation } from "./review-planning.js";
import type { ProfileAssertionBinding } from "./profiled-phase-planning.js";
import { digest, requireThat, type Json, type Material, type ReleaseBundle } from "./types.js";

export type DraftProposal = Extract<ReviewDecisionProposal, { action_kind: "PLAN_DRAFT" }>;
export type CapabilitySourceScope = "FROZEN_ENTRYPOINT_MODULE" | "DECLARED_PHASE_RELATION";
export interface InstalledExperimentContrast {
  factor_name:string;main_case:string;control_case:string;policy_ref:string;
}
export interface SourceRuleNavigation {
  readonly scope:string;
  readonly requirement_ref:string;
  readonly relationship:string;
}

/** 由受信部署代码装配。声明、导航和编译共用一份合同，调用方不能按模型参数加载模块。 */
export interface InstalledPlanningCapability {
  readonly contract: Json;
  readonly sourceScope: CapabilitySourceScope;
  readonly legacyDefault?: true;
  /** 新能力只能用于实际装配它的知识版本，旧候选或旧项目不能靠替换合同启用。 */
  readonly catalogRevision?:string;
  /** 各观察最后取值的真实阶段，由安装侧从执行器和结果投影登记。纯函数无需声明。 */
  readonly observationStages?: Readonly<Record<string, string>>;
  verifyInstalledSource(): void;
  describeObservation(): Json;
  /** 登记的业务职责用于定位应查规则。只返回坐标与规则引用，不能把未读材料当成证据。 */
  describeRuleNavigation?(structure:Material):readonly SourceRuleNavigation[];
  /** 业务包可从已读结构和安装侧工况报告可区分的来源条件或输入限制，业务结果仍需独立裁决。 */
  describeSourceImpact?(structure:Material,bundle:ReleaseBundle):Json|undefined;
  planningView(): Json;
  bindAssertion?(bundle: ReleaseBundle, requirement: string | undefined, observation: string | undefined): ProfileAssertionBinding;
  bindExperimentContrast?(bundle:ReleaseBundle,requirement:string,observation:string):InstalledExperimentContrast|undefined;
  compileDraft(bundle: ReleaseBundle, proposal: DraftProposal, confirmation?: PlanningConfirmation): PlanDraftCompilation;
  /** 新草案的取数前提。仅对已编译输入生效，只报告证明不满足的条件。 */
  assessCompiledReachability?(bundle: ReleaseBundle, plan: Json): readonly CheckQualityIssue[];
}

/** 合同是从受信安装读取的 JSON。冻结嵌套值，避免有调用者在构造后修改工具接口。 */
export function freezeInstalledContract<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const member of Object.values(value)) freezeInstalledContract(member);
    Object.freeze(value);
  }
  return value;
}

/**
 * Runtime 准入 → 已安装合同核对 → Agent 导航和计划编译。
 * Bundle 可以引用当前已安装合同。它不能安装能力、选择另一实现或获得执行权限。
 * 旧纯函数任务缺省能力的兼容规则集中在这里，避免新的未知能力悄悄回退。
 */
export class PlanningCapabilityRegistry {
  readonly #entries: readonly InstalledPlanningCapability[];
  readonly identity: string;

  constructor(entries: readonly InstalledPlanningCapability[]) {
    const ids = entries.map(entry => entry.contract.id);
    const refs = entries.map(entry => entry.contract.capability_ref);
    requireThat(entries.length <= 32 && refs.every(ref => typeof ref === "string" && ref.length > 0) &&
      ids.every(id => typeof id === "string" && id.length > 0) &&
      new Set(ids).size === entries.length && new Set(refs).size === entries.length &&
      entries.every(entry => entry.contract.dispatch_enabled === false) &&
      entries.filter(entry => entry.legacyDefault).length <= 1, "PLANNING_CAPABILITY_REGISTRY_INVALID");
    this.#entries = entries.map(entry => Object.freeze({
      ...entry, contract: freezeInstalledContract(structuredClone(entry.contract)),
      ...(entry.observationStages ? { observationStages: Object.freeze({ ...entry.observationStages }) } : {}),
    }));
    for(const entry of this.#entries) {
      if(!entry.observationStages)continue;
      const stages=entry.contract.stages, outputs=entry.contract.outputs;
      requireThat(Array.isArray(stages)&&stages.every(stage=>typeof stage==="string")&&
        new Set(stages).size===stages.length&&Array.isArray(outputs)&&
        Object.keys(entry.observationStages).length>0&&Object.entries(entry.observationStages).every(([field,stage])=>
          stages.includes(stage)&&outputs.some(output=>(output as Json).field===field)),
        "PLANNING_OBSERVATION_STAGE_MAPPING_INVALID");
    }
    // 模块字节由 Runtime 单独固定。这里记录会改变能力选择与旧协议兼容分支的登记项。
    this.identity = digest(this.#entries.map(entry => ({
      contract_digest: digest(entry.contract), source_scope: entry.sourceScope, legacy_default: entry.legacyDefault === true,
      ...(entry.catalogRevision?{catalog_revision:entry.catalogRevision}:{}),
      ...(entry.observationStages?{observation_stages:entry.observationStages}:{}),
    })));
  }

  verifyInstalledSources(): void {
    for (const entry of this.#entries) entry.verifyInstalledSource();
  }

  /** 省略目录版本时仅认已安装合同的字节。任务立即通过 forTask 或带目录版本的准入限制使用范围。 */
  match(contract:Json,catalogRevision?:string):InstalledPlanningCapability|undefined {
    return this.#entries.find(entry => entry.contract.capability_ref === contract?.capability_ref &&
      (catalogRevision===undefined||entry.catalogRevision===undefined||entry.catalogRevision===catalogRevision)&&
      digest(entry.contract) === digest(contract));
  }

  validateTaskContracts(contracts:Json[]|undefined,catalogRevision?:string):void {
    if (contracts === undefined) return;
    requireThat(Array.isArray(contracts) && contracts.length >= 1 && contracts.length <= this.#entries.length &&
      contracts.every(contract => this.match(contract,catalogRevision)) &&
      new Set(contracts.map(contract => contract.id)).size === contracts.length,
    "PLANNING_CONTRACT_AUTHORITY_MISMATCH", 400);
  }

  forTask(bundle: ReleaseBundle): InstalledPlanningCapability[] {
    return this.#entries.filter(entry => {
      const declared = bundle.planning_contracts?.filter(contract => contract.capability_ref === entry.contract.capability_ref);
      return declared?.length === 1 && this.match(declared[0]!,bundle.catalog_commit) === entry;
    });
  }

  /** Runtime 草案准入调用。历史账本重建继续使用 compile 验证当时已绑定的计划。 */
  assessCompiledReachability(bundle: ReleaseBundle, plan: Json | undefined): readonly CheckQualityIssue[] {
    if (!plan) return [];
    const entry = this.forTask(bundle).find(row => row.contract.capability_ref === plan.capability_ref);
    return entry?.assessCompiledReachability?.(bundle, plan) ?? [];
  }

  compile(bundle: ReleaseBundle, proposal: DraftProposal, confirmation?: PlanningConfirmation): PlanDraftCompilation {
    const requested = proposal.payload.draft.capability_ref;
    const entry = this.forTask(bundle).find(value => requested === undefined
      ? value.legacyDefault && !bundle.planning_contracts?.some(contract => contract.capability_ref !== value.contract.capability_ref)
      : value.contract.capability_ref === requested);
    // 既有编译器仍检查规则绑定和阶段条件。已安装且被任务引用只说明可以尝试编译。
    if (entry) return entry.compileDraft(bundle, proposal, confirmation);
    return {
      status: "NEEDS_REVISION", proposal: null, execution_ready: false,
      semantic_correctness: "NOT_ESTABLISHED", dispatch_qualified: false,
      issues: [{
        code: requested ? "CAPABILITY_NOT_REGISTERED" : "CAPABILITY_SELECTION_REQUIRED",
        path: "/payload/draft/capability_ref", message: "选择本任务登记的能力，或说明所需能力尚未接入。",
      }],
    };
  }
}
