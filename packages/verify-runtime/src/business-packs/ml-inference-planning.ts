import { readFileSync } from "node:fs";
import { readBusinessPackInstallation } from "../business-pack-installation.js";
import { freezeInstalledContract, PlanningCapabilityRegistry, type InstalledPlanningCapability } from "../planning-capability-registry.js";
import { compileProfiledPhasePlan, type ProfileAssertionBinding } from "../profiled-phase-planning.js";
import { digest, requireThat, sha, type Json, type Material, type ReleaseBundle } from "../types.js";

const root = new URL("../../../../", import.meta.url);
const read = (name:string)=>readFileSync(new URL(name,root),"utf8");
const readSpec = (name:string)=>freezeInstalledContract(JSON.parse(read(name)) as Json);

/** 只定位两侧异常分支的结果写入。原件里的语法坐标只能说明优先看哪一种测试。 */
export function invalidImageSourceImpact(structure:Material):Json|undefined {
  if(structure.path!=="sut/ml-inference/src/inference_service/worker/main.py")return;
  try {
    const rows=structure.content.trimEnd().split("\n").map(line=>JSON.parse(line) as Json);
    const baseline=rows.findIndex(row=>row.side==="baseline"),candidate=rows.findIndex(row=>row.side==="candidate");
    if(baseline<1||candidate<=baseline)return;
    const base=rows.slice(baseline+1,candidate),head=rows.slice(candidate+1).flatMap(row=>{
      const bounds=row.same_baseline_rows;
      return Array.isArray(bounds)&&bounds.length===2&&bounds.every(Number.isSafeInteger)&&
        (bounds[0] as number)>=1&&(bounds[1] as number)>=(bounds[0] as number)&&(bounds[1] as number)<=base.length?
        base.slice(Number(bounds[0])-1,Number(bounds[1])):[row];
    });
    const locate=(side:Json[])=>{
      const run=side.find(row=>row.scope==="run_once"&&Number.isSafeInteger(row.start_line)&&Number.isSafeInteger(row.end_line));
      if(!run)return;
      const matches=side.filter(row=>row.kind==="CHANGED_CALL"&&Number.isSafeInteger(row.line)&&Number(row.line)>=Number(run.start_line)&&
        Number(row.line)<=Number(run.end_line)&&typeof row.expression==="string"&&row.expression.startsWith("owner.update(")&&
        row.expression_truncated===false&&Array.isArray(row.enclosing)&&row.enclosing.some(branch=>branch?.branch==="EXCEPT_BODY"));
      return matches.length===1?matches[0]:undefined;
    };
    const prior=locate(base),updated=locate(head);
    if(!prior||!updated||prior.expression===updated.expression)return;
    const onlyChangedCall=(marker:Json,call:Json)=>marker.changes_truncated===false&&
      Array.isArray(marker.changed_source_lines)&&marker.changed_source_lines.length===1&&marker.changed_source_lines[0]===call.line;
    return {requirement_ref:"ML.INVALID_IMAGE",observation_field:"input_handled_and_entry_settled",
      baseline_line:prior.line,candidate_line:updated.line,
      sole_changed_operation:onlyChangedCall(rows[baseline]!,prior)&&onlyChangedCall(rows[candidate]!,updated),
      observed_change:"run_once changes a job result update inside an exception handler. The malformed input and healthy control directly exercise that result boundary.",
      reachability:"STATIC_SOURCE_SCOPE_ONLY"};
  } catch {return;}
}

/** 同一阶段编译器接收已安装的 ML 合同与独立断言；原生派发仍由另一入口准入。 */
function mlPhase(options:{
  installation:string; rule:string; contract:string; assertion:string; catalogRevision?:string;
  scope:string; invalidCaseCode:string; invalidCaseMessage:string;
  describeSourceImpact?:InstalledPlanningCapability["describeSourceImpact"];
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
    ...(options.describeSourceImpact?{describeSourceImpact:options.describeSourceImpact}:{}),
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
export const mlInferencePlanning=new PlanningCapabilityRegistry([
  mlPhase({
    installation:"config/ml-inference-business-pack.v1.json",rule:"registry/packs/ml-inference/lease-recovery.txt",
    contract:"protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json",
    assertion:"protocols/verify-agent/assertions/ml-lease-recovery.v1.json",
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
]);
