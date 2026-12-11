import { digest } from "@egap/verify-runtime";
import { GitHubAppError } from "./errors.js";
import type { AdvisoryCheck } from "./github.js";
import type { FrozenReviewInputs } from "./review-assembly.js";
import type { RegisteredPullRequestReview } from "./review-store.js";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const publicId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

/** 只取已结算的结构化阶段缺口，并与本次 B/C 和冻结合同重验。模型解释保留在私有 Run。 */
function stageGapLine(inputs:FrozenReviewInputs,projection:Record<string,unknown>):string|undefined {
  if(projection.stop_reason!=="CAPABILITY_GAP"||!Array.isArray(projection.operations))return;
  const completed=projection.operations.map(object).filter(op=>op.status==="COMPLETED"&&op.action_kind==="NOVEL_CHECK");
  if(completed.length!==1)return;
  const result=object(completed[0]!.result),assessment=object(result.capability_gap_assessment);
  const binding=object(assessment.binding),scope=object(binding.stage_scope);
  const requirement=binding.requirement_ref,stage=scope.stage_ref,after=scope.after_stage_ref;
  if(result.status!=="PROPOSED_ONLY"||result.trusted_capability_gap!==false||
    assessment.status!=="INTERFACE_LIMIT_IDENTIFIED"||assessment.execution_authorized!==false||
    binding.kind!=="STAGE_MISSING"||binding.baseline_sha!==inputs.bundle.baseline_sha||
    binding.candidate_sha!==inputs.bundle.candidate_sha||
    !inputs.bundle.changes.some(change=>change.diff_material_ref===binding.diff_ref)||
    typeof requirement!=="string"||!publicId.test(requirement)||!inputs.bundle.requirement_refs.includes(requirement)||
    typeof stage!=="string"||!publicId.test(stage)||typeof after!=="string"||!publicId.test(after))return;
  const contract=inputs.bundle.planning_contracts?.find(row=>row.id===binding.contract_ref&&
    row.capability_ref===binding.capability_ref&&digest(row)===binding.contract_digest);
  if(!contract||!Array.isArray(contract.supported_requirements)||!contract.supported_requirements.includes(requirement)||
    !Array.isArray(contract.stages)||!Array.isArray(scope.registered_stage_order)||
    digest(contract.stages)!==digest(scope.registered_stage_order))return;
  const stageIndex=contract.stages.indexOf(stage),afterIndex=contract.stages.indexOf(after);
  // 仅公开安装合同里已经登记的阶段名。模型新造的名字和未知字段不进入 PR。
  if(stageIndex<0||afterIndex<0||stageIndex>afterIndex)return;
  return `Proposed check for \`${requirement}\` requires \`${stage}\` after \`${after}\`. The registered phase order lacks that occurrence.`;
}

/** 模型超时后可公开已有的接口限制。保留业务规则和能力 ID，原源码与缺少的输入值留在私有 Run。 */
function registeredContrastLines(inputs:FrozenReviewInputs,projection:Record<string,unknown>):string[] {
  if(!Array.isArray(projection.registered_contrast_limitations))return [];
  const {bundle}=inputs;
  const lines=new Set<string>();
  for(const raw of projection.registered_contrast_limitations) {
    const gap=object(raw),requirement=gap.requirement_ref;
    if(gap.baseline_sha!==bundle.baseline_sha||gap.candidate_sha!==bundle.candidate_sha||
      gap.business_outcome_observed!==false||typeof requirement!=="string"||
      !publicId.test(requirement)||!bundle.requirement_refs.includes(requirement)||
      !Array.isArray(gap.registered_interface_limits)||!gap.registered_interface_limits.length)continue;
    const change=bundle.changes.find(row=>row.diff_material_ref===gap.diff_ref);
    const source=bundle.materials.find(m=>m.kind==="STATIC_SOURCE_STRUCTURE"&&m.material_ref===change?.source_structure_material_ref);
    if(!source)continue;
    const ids=gap.registered_interface_limits.map(raw=>{
      const limit=object(raw),id=limit.capability_ref;
      if(typeof id!=="string"||!publicId.test(id)||limit.requirement_ref!==requirement||
        limit.required_contrast!==gap.required_contrast||limit.material_ref!==source.material_ref||
        limit.source_sha256!==source.sha256||!["INPUT_FIELD_MISSING","INPUT_VALUE_UNSUPPORTED"].includes(String(limit.kind)))return null;
      const contract=bundle.planning_contracts?.find(c=>c.capability_ref===id&&digest(c)===limit.contract_digest);
      return Array.isArray(contract?.supported_requirements)&&contract.supported_requirements.includes(requirement)?id:null;
    });
    if(ids.some(id=>id===null)||new Set(ids).size!==ids.length)continue;
    lines.add(`Registered capabilities ${ids.map(id=>`\`${id}\``).join(", ")} cannot express the required comparison for \`${requirement}\` in this review.`);
  }
  return [...lines];
}

/** 已接受的纯函数计划 → PR 咨询摘要。用原接受操作核对草案身份，只发布冻结合同中的观察。 */
function componentPlanLine(inputs:FrozenReviewInputs,draft:Record<string,unknown>,projection:Record<string,unknown>):string|undefined {
  if(projection.stop_reason!=="SCOPED_PLAN_ACCEPTED"||typeof draft.digest!=="string"||
    !/^[a-f0-9]{64}$/.test(draft.digest)||!Array.isArray(projection.operations))return;
  const compiled=object(draft.compiled),payload=object(compiled.payload),spec=object(payload.check_spec);
  const bind=object(spec.binding),relation=object(spec.change_relation);
  const requirement=relation.requirement_ref,capability=payload.capability_ref;
  const observation=Array.isArray(spec.observations)&&spec.observations.length===1?object(spec.observations[0]).field:null;
  if(compiled.action_kind!=="CHECK_INTENT"||
    typeof requirement!=="string"||typeof capability!=="string"||typeof observation!=="string"||
    ![requirement,capability,observation].every(ref=>publicId.test(ref))||
    !inputs.bundle.requirement_refs.includes(requirement)||
    !Array.isArray(compiled.requirement_refs)||compiled.requirement_refs.length!==1||compiled.requirement_refs[0]!==requirement)return;
  const contract=inputs.bundle.planning_contracts?.find(row=>row.execution_mode==="PURE_FIXTURE"&&
    row.id===bind.contract_ref&&row.capability_ref===capability&&object(row.fixture).id===bind.fixture_ref&&
    row.stage_ref===spec.stage_ref&&row.scenario_ref===payload.scenario_ref);
  if(!contract||!Array.isArray(contract.supported_requirements)||!contract.supported_requirements.includes(requirement)||
    !Array.isArray(contract.outputs)||!contract.outputs.some(row=>object(row).field===observation)||
    !inputs.bundle.changes.some(change=>change.diff_material_ref===relation.diff_ref&&change.path===object(contract.entrypoint).path))return;
  const accepted=projection.operations.map(object).filter(op=>op.status==="COMPLETED"&&op.action_kind==="ACCEPT_PLAN");
  const receipt=accepted.length===1?object(accepted[0]!.result):{};
  if(receipt.status!=="PLAN_ACCEPTED_FOR_REVIEW"||receipt.draft_ref!==draft.ref||receipt.draft_digest!==draft.digest||
    receipt.experiment_executed!==false||digest(object(receipt.compiled_check))!==digest(payload))return;
  return `The proposed component check for \`${requirement}\` observes \`${observation}\` with \`${capability}\`.`;
}

/**
 * Runtime 投影 → GitHub 咨询摘要。只公开绑定身份、状态与低敏业务标识符，
 * 严禁把模型原文、源文件、凭据、工具载荷或上游证据直接写到 PR。
 */
export function advisoryReport(review: RegisteredPullRequestReview, inputs: FrozenReviewInputs,
  projection: Record<string, unknown>): AdvisoryCheck {
  const identity = object(projection["task_identity"]);
  const eligibility = object(projection["final_eligibility"]);
  if (projection["run_id"] !== review.run_id || identity["candidate_sha"] !== review.snapshot.candidate_sha ||
      identity["registered_review_task_sha256"] !== digest(inputs.task) || eligibility["eligible"] !== false ||
      !Array.isArray(projection["current_candidate_coverage"]) || projection["current_candidate_coverage"].length !== 0) {
    throw new GitHubAppError("GITHUB_ADVISORY_PROJECTION_MISMATCH", 409);
  }
  const status = projection["status"];
  if (status !== "PLANNED" && status !== "STOPPED" && status !== "BLOCKED")
    throw new GitHubAppError("GITHUB_ADVISORY_STATE_NOT_REPORTABLE", 409);

  const cycle = object(projection["review_cycle"]);
  const draft = object(cycle["draft"]);
  const phasePlan = object(draft["phase_plan"]);
  const lines = [
    `Review ${review.revision} for PR #${review.snapshot.pull_request}`,
    `Candidate \`${review.snapshot.candidate_sha}\``,
    `Comparison baseline \`${inputs.task.comparison.baseline.commit}\``,
    `Review state \`${status}\``,
    "Business verification `NOT_RUN`",
    `Review run \`${review.run_id}\``,
  ];
  if(review.snapshot.draft)lines.push("Draft pull request advisory.");
  if (inputs.change_intent === "REGISTERED") lines.push("Change-specific review intent registered for this comparison.");
  if (inputs.change_intent === "MISSING_FOR_SNAPSHOT") lines.push("Change-specific review intent is missing for this comparison.");
  const accepted = status === "PLANNED" && typeof cycle["accepted_plan_ref"] === "string" &&
    cycle["accepted_plan_ref"] === draft["ref"] && draft["status"] === "BOUND_PLAN";
  if (accepted) {
    const requirement = phasePlan["requirement_ref"];
    if (typeof requirement === "string" && publicId.test(requirement) && inputs.bundle.requirement_refs.includes(requirement))
      lines.push(`Proposed requirement \`${requirement}\``);
    const selection = [phasePlan["main_case"], phasePlan["control_case"], phasePlan["observation_field"]];
    if (selection.every(value => typeof value === "string" && publicId.test(value)))
      lines.push(`Planned main \`${selection[0]}\`, control \`${selection[1]}\`, observation \`${selection[2]}\``);
    const component=componentPlanLine(inputs,draft,projection);
    if(component)lines.push(component);
  } else if (status === "BLOCKED") {
    // 缺阶段和输入限制都有可验证的来源。超时仍是未完成状态，Check 只附已有材料支持的范围。
    if(projection.stop_reason==="MODEL_EXECUTION_UNCERTAIN"||projection.stop_reason==="MODEL_RECONCILIATION_UNAVAILABLE")
      lines.push("The model decision could not be confirmed.");
    const stageGap=stageGapLine(inputs,projection),contrast=registeredContrastLines(inputs,projection);
    lines.push(...(stageGap?[stageGap]:contrast.length?contrast:["Review could not complete under the registered scope."]));
  }
  const summary = lines.join("\n\n");
  return { candidate_sha: review.snapshot.candidate_sha, title: accepted ? "Review plan retained" : "Review needs follow-up",
    summary, external_id: "egap-advisory:" + digest({ run_id: review.run_id, task: inputs.task, summary }) };
}
