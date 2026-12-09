import { readFileSync } from "node:fs";
import { readBusinessPackInstallation } from "../business-pack-installation.js";
import { freezeInstalledContract, PlanningCapabilityRegistry, type InstalledPlanningCapability } from "../planning-capability-registry.js";
import { compileProfiledPhasePlan, type ProfileAssertionBinding } from "../profiled-phase-planning.js";
import { comparedSource } from "../source-structure-sides.js";
import { digest, requireThat, sha, type Json, type Material, type ReleaseBundle } from "../types.js";

const root = new URL("../../../../", import.meta.url);
const read = (name:string)=>readFileSync(new URL(name,root),"utf8");
const readSpec = (name:string)=>freezeInstalledContract(JSON.parse(read(name)) as Json);

/** 只定位两侧异常分支的结果写入。原件里的语法坐标只能说明优先看哪一种测试。 */
export function invalidImageSourceImpact(structure:Material):Json|undefined {
  if(structure.path!=="sut/ml-inference/src/inference_service/worker/main.py")return;
  const source=comparedSource(structure);
  if(!source)return;
  const locate=(side:Json[])=>{
    const run=side.find(row=>row.scope==="run_once"&&Number.isSafeInteger(row.start_line)&&Number.isSafeInteger(row.end_line));
    if(!run)return;
    const matches=side.filter(row=>row.kind==="CHANGED_CALL"&&Number.isSafeInteger(row.line)&&Number(row.line)>=Number(run.start_line)&&
      Number(row.line)<=Number(run.end_line)&&typeof row.expression==="string"&&row.expression.startsWith("owner.update(")&&
      row.expression_truncated===false&&Array.isArray(row.enclosing)&&row.enclosing.some(branch=>branch?.branch==="EXCEPT_BODY"));
    return matches.length===1?matches[0]:undefined;
  };
  const prior=locate(source.base),updated=locate(source.head);
  if(!prior||!updated||prior.expression===updated.expression)return;
  const onlyChangedCall=(marker:Json,call:Json)=>marker.changes_truncated===false&&
    Array.isArray(marker.changed_source_lines)&&marker.changed_source_lines.length===1&&marker.changed_source_lines[0]===call.line;
  return {requirement_ref:"ML.INVALID_IMAGE",observation_field:"input_handled_and_entry_settled",
    baseline_line:prior.line,candidate_line:updated.line,
    sole_changed_operation:onlyChangedCall(source.baseMarker,prior)&&onlyChangedCall(source.headMarker,updated),
    observed_change:"run_once changes a job result update inside an exception handler. The malformed input and healthy control directly exercise that result boundary.",
    reachability:"STATIC_SOURCE_SCOPE_ONLY"};
}

const reclaimAssignment=/^claimed = r\.xautoclaim\(QUEUE_KEY, CONSUMER_GROUP, self\.name, (settings\.worker_lease_ms(?: [*+-] [0-9]+)?|[0-9]+), start_id=self\.cursor, count=1\)$/;

/**
 * 已读源码结构 → Consumer.claim 的 Redis idle 门槛 → 与本地 Runner 观察窗并列。
 * 只计算白名单整数字面式，复杂表达式、间接调用或多条匹配交给 Agent 调查。
 * Redis 的 idle 时钟起点与 Runner 见证原任务的时钟起点可能不同，数值比较只指导实验。
 */
function leaseReclaimTimingImpact(structure:Material,fixture:Json):Json|undefined {
  if(structure.path!=="sut/ml-inference/src/inference_service/worker/queue.py")return;
  const source=comparedSource(structure),lease=fixture.worker_lease_ms,seconds=fixture.observation_seconds;
  if(!source||typeof lease!=="number"||!Number.isSafeInteger(lease)||lease<=0||
    typeof seconds!=="number"||!Number.isSafeInteger(seconds*1000)||seconds<=0)return;
  const deadline=seconds*1000;
  const threshold=(side:Json[])=>{
    const scopes=side.filter(row=>row.scope==="Consumer.claim"&&Number.isSafeInteger(row.start_line)&&Number.isSafeInteger(row.end_line));
    if(scopes.length!==1)return;
    const claim=scopes[0]!;
    const assignments=side.filter(row=>row.kind==="ASSIGN"&&row.expression_truncated===false&&
      Array.isArray(row.enclosing)&&row.enclosing.length===0&&Number.isSafeInteger(row.line)&&
      Number(row.line)>=Number(claim.start_line)&&Number(row.line)<=Number(claim.end_line)&&
      typeof row.expression==="string"&&row.expression.startsWith("claimed = r.xautoclaim("));
    if(assignments.length!==1)return;
    const row=assignments[0]!,expression=reclaimAssignment.exec(String(row.expression))?.[1];
    if(!expression)return;
    const [operand,operator,value]=expression.split(" ");
    let idleMs=operand==="settings.worker_lease_ms"?lease:Number(operand);
    if(operator==="*")idleMs*=Number(value);
    if(operator==="+")idleMs+=Number(value);
    if(operator==="-")idleMs-=Number(value);
    if(!Number.isSafeInteger(idleMs)||idleMs<0)return;
    return {line:row.line,expression,min_idle_ms:idleMs};
  };
  const baseline=threshold(source.base),candidate=threshold(source.head);
  if(!baseline||!candidate||baseline.expression===candidate.expression)return;
  return {kind:"LEASE_RECLAIM_TIMING",requirement_ref:"ML.JOB_RECOVERY",observation_field:"accepted_job_completed_by_deadline",
    baseline,candidate,fixture_lease_ms:lease,fixture_observation_window_ms:deadline,
    candidate_threshold_exceeds_window:candidate.min_idle_ms>deadline,
    reachability:"STATIC_SOURCE_SCOPE_ONLY",sets_candidate_forecast:false,
    observed_change:"XAUTOCLAIM uses the minimum Redis entry idle time. Compare both thresholds to the observation window before forecasting. The Redis idle clock can start before the Runner's window. Observe the original Job and entry at the deadline and use the fresh Job to check the healthy path."};
}

/** 同一阶段编译器接收已安装的 ML 合同与独立断言；原生派发仍由另一入口准入。 */
function mlPhase(options:{
  installation:string; rule:string; contract:string; assertion:string; catalogRevision?:string;
  scope:string; invalidCaseCode:string; invalidCaseMessage:string;
  describeSourceImpact?:(structure:Material,fixture:Json)=>Json|undefined;
}):InstalledPlanningCapability {
  const contract=readSpec(options.contract),policy=readSpec(options.assertion),ruleDigest=sha(read(options.rule));
  const installation=new URL(options.installation,root);

  function bindAssertion(bundle:ReleaseBundle,requirement:string|undefined,observation:string|undefined):ProfileAssertionBinding {
    if(requirement!==policy.requirement_ref||observation!==policy.observation_field)
      return {status:"NOT_APPLICABLE"};
    const rule=bundle.materials.find(row=>row.material_ref===policy.material_ref);
    if(rule?.kind!=="REGISTERED_RULE_EXCERPT"||rule.path!==options.rule||rule.git_commit!==bundle.catalog_commit||
      options.catalogRevision!==undefined&&bundle.catalog_commit!==options.catalogRevision||
      rule.sha256!==ruleDigest||sha(rule.content)!==ruleDigest)return {status:"SOURCE_MISMATCH"};
    return {status:"BOUND",assertion:{
      policy_ref:policy.id,policy_digest:digest(policy),authority_scope:policy.authority_scope,
      obligation_ref:policy.obligation_ref,observation_field:policy.observation_field,
      operator:policy.operator,expected_value:policy.expected_value,source_material_ref:rule.material_ref,
      source_fragment_sha256:ruleDigest,coverage_claim:"SCOPED_OBSERVATION_ONLY",
    }};
  }

  return {
    contract,sourceScope:"DECLARED_PHASE_RELATION",
    ...(options.catalogRevision?{catalogRevision:options.catalogRevision}:{}),
    ...(options.describeSourceImpact?{describeSourceImpact:(structure:Material)=>options.describeSourceImpact!(structure,contract.fixture as Json)}:{}),
    verifyInstalledSource() {
      const binding=readBusinessPackInstallation(installation,root,{
        knowledge:[options.rule],execution:[options.contract],acceptance:[options.assertion]});
      const cases=(contract.inputs as Json[])[0]?.enum as string[];
      const output=(contract.outputs as Json[]).find(item=>item.field===policy.observation_field);
      requireThat(binding.pack_id==="ml-inference"&&policy.authority_scope==="LOCAL_CALIBRATION"&&
        (options.catalogRevision===undefined||binding.knowledge.revision===options.catalogRevision)&&
        policy.contract_ref===contract.id&&policy.operator==="EQUALS"&&policy.expected_value==="true"&&
        output?.obligation_ref===policy.obligation_ref&&(output?.requirement_refs as string[])?.includes(String(policy.requirement_ref))&&
        cases?.length===2&&cases[0]===policy.main_case&&cases[1]===policy.control_case,
      "ML_ACCEPTANCE_INSTALLATION_INVALID");
    },
    bindAssertion,
    bindExperimentContrast(bundle,requirement,observation) {
      if(bindAssertion(bundle,requirement,observation).status!=="BOUND")return;
      return {factor_name:"case",main_case:String(policy.main_case),control_case:String(policy.control_case),policy_ref:String(policy.id)};
    },
    describeObservation() {
      return {observation_scope:options.scope,fixture_inputs:contract.fixture};
    },
    planningView() {
      return {...structuredClone(contract),fixture_inputs:structuredClone(contract.fixture)};
    },
    compileDraft(bundle,proposal,confirmation) {
      const result=compileProfiledPhasePlan(bundle,proposal,contract,bindAssertion,confirmation);
      const plan=result.phase_plan;
      if(plan&&(plan.main_case!==policy.main_case||plan.control_case!==policy.control_case)) {
        const {phase_plan:_unbound,...rest}=result;
        return {...rest,status:"NEEDS_REVISION",issues:[{
          code:options.invalidCaseCode,path:"/payload/draft/inputs",message:options.invalidCaseMessage,
        }]};
      }
      if(plan)plan.fixture_digest=digest(contract.fixture);
      return result;
    },
  };
}

const revisedInstallation="config/ml-inference-business-pack.v2.json";
const revisedCatalog=readBusinessPackInstallation(new URL(revisedInstallation,root),root).knowledge.revision;
const capacityInstallation="config/ml-inference-capacity-business-pack.v1.json";
const capacityCatalog=readBusinessPackInstallation(new URL(capacityInstallation,root),root).knowledge.revision;
export const mlInferencePlanning=new PlanningCapabilityRegistry([
  mlPhase({
    installation:"config/ml-inference-business-pack.v1.json",rule:"registry/packs/ml-inference/lease-recovery.txt",
    contract:"protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json",
    assertion:"protocols/verify-agent/assertions/ml-lease-recovery.v1.json",
    describeSourceImpact:leaseReclaimTimingImpact,
    scope:"A fixed image is accepted by the Gateway. With an abandoned lease, a replacement worker must complete the original Job and settle that stream entry. The healthy profile checks a new request through the same service.",
    invalidCaseCode:"ML_RECOVERY_REQUIRES_ABANDONED_LEASE",
    invalidCaseMessage:"将原租约被遗弃的 Job 作为主实验，保留新请求在健康 Worker 的运行作为对照。",
  }),
  mlPhase({
    installation:revisedInstallation,catalogRevision:revisedCatalog,rule:"registry/packs/ml-inference/invalid-image-settlement.txt",
    contract:"protocols/verify-agent/capabilities/ml-invalid-image-plan.v1.json",
    assertion:"protocols/verify-agent/assertions/ml-invalid-image.v1.json",
    describeSourceImpact:invalidImageSourceImpact,
    scope:"The accepted malformed image must fail on its own Job and settle its original stream entry. A subsequent valid image on that same worker tests continued processing and result isolation.",
    invalidCaseCode:"ML_INVALID_IMAGE_REQUIRES_HEALTHY_CONTROL",
    invalidCaseMessage:"将已受理的坏图片作为主实验，以相同 Worker 随后的正常图片作为对照。",
  }),
  mlPhase({
    installation:capacityInstallation,catalogRevision:capacityCatalog,rule:"registry/packs/ml-inference/queue-capacity.txt",
    contract:"protocols/verify-agent/capabilities/ml-queue-capacity-plan.v1.json",
    assertion:"protocols/verify-agent/assertions/ml-queue-capacity.v1.json",
    scope:"Two requests to the same Gateway with no Worker. Observe one accepted request below capacity, then both the HTTP response and Redis Job and stream entries at capacity.",
    invalidCaseCode:"ML_CAPACITY_REQUIRES_FULL_QUEUE_AND_BELOW_LIMIT_CONTROL",
    invalidCaseMessage:"以已被独立观察到满队列的请求为主实验，以空队列时受理第一条请求作为对照。",
  }),
]);
