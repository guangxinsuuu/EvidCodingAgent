import { readFileSync } from "node:fs";
import { freezeInstalledContract, type InstalledPlanningCapability } from "../planning-capability-registry.js";
import { compileProfiledPhasePlan, type ProfileAssertionBinding } from "../profiled-phase-planning.js";
import { comparedSource } from "../source-structure-sides.js";
import { digest, requireThat, sha, type Json, type ReleaseBundle } from "../types.js";

const root = new URL("../../../../", import.meta.url);
const load = (name:string) => freezeInstalledContract(JSON.parse(readFileSync(new URL(name,root),"utf8")) as Json);
const contract = load("protocols/verify-agent/capabilities/phase-post-reevaluation-replay.v1.json");
const policy = load("protocols/verify-agent/assertions/saas-post-reevaluation-replay.v1.json");
const assertion = policy.assertion as Json;
const captureStage = "observe.original.after_replay";
const operationScope = "IntegrationStore.operation";

/** 只有整份已知变更都在原键查找函数内，才将该观察作为本轮优先项。 */
function allEditsWithinOperation(marker:Json, operation:Json|undefined):boolean {
  return Boolean(operation && marker.changes_truncated === false && Number.isSafeInteger(operation.start_line) &&
    Number.isSafeInteger(operation.end_line) && Array.isArray(marker.changed_source_lines) && marker.changed_source_lines.length &&
    marker.changed_source_lines.every(line => Number.isSafeInteger(line) && line >= Number(operation.start_line) &&
      line <= Number(operation.end_line)));
}

type LookupDelta = { change: string; queryLine: number; assignmentLine: number; sourceSide: "baseline" | "candidate" };

/** 安装侧把通用 SQL/返回值来源映射到 R6。未知查询与“仅返回原映射”有不同的含义。 */
function originalKeyProjection(scope:Json|undefined) {
  const projection=scope?.returned_query_projection as Json|undefined;
  const seed=projection?.lookup as Json|undefined;
  if(!scope||!seed||![scope.start_line,seed.line,projection?.return_line,scope.end_line].every(Number.isSafeInteger)||
    !(Number(scope.start_line)<Number(seed.line)&&Number(seed.line)<Number(projection?.return_line)&&
      Number(projection?.return_line)<=Number(scope.end_line))||!Array.isArray(seed.sql_tokens)||seed.sql_tokens.join(" ")!==
    "select * from external_request_keys where tenant_id = %s and operation_key = %s"||
    !Array.isArray(seed.arguments)||digest(seed.arguments)!==digest(["param:1","param:2"])||!Array.isArray(projection?.exit_guards))return;
  const override=projection.override as Json|undefined;
  if(!override)return {kind:"STORED" as const};
  const source=override.lookup as Json|undefined;
  if(!source||!Array.isArray(override.guard)||!Array.isArray(source.sql_tokens)||!source.sql_tokens.every(t=>typeof t==="string")||
     !Number.isSafeInteger(source.line)||!Number.isSafeInteger(override.assignment_line)||
     !(Number(seed.line)<Number(source.line)&&Number(source.line)<Number(override.assignment_line)&&Number(override.assignment_line)<Number(projection.return_line))||
     override.stored_field!=="job_id"||override.source_field!=="job_id")return;
  const sql=source.sql_tokens.join(" ");
  // 仅识别取一条按 revision 倒序的 Job 查询。WHERE 的可达性、同工单性和真实
  // 映射需独立实验；不把字段名出现在字符串或内层 SELECT 误认为外层返回语义。
  const match=/^select (?:(\w+) \. )?job_id from support_jobs (.+) order by (?:(\w+) \. )?ticket_revision desc limit 1$/.exec(sql);
  if(!match||match[1]!==match[3]||!Array.isArray(source.arguments)||
    /\b(union|except|intersect|offset|having|group|limit|order|or|not|case|into|with|over)\b/.test(match[2]!))return;
  const clause=match[2]!;
  if(!match[1]&&!clause.startsWith("where "))return;
  if(match[1]) {
    const aliases=[...("from support_jobs "+clause).matchAll(/\b(?:from|join) support_jobs (?:as )?(\w+)/g)]
      .map(row=>row[1]).filter(name=>name!=="where"&&name!=="on");
    if(!aliases.includes(match[1])||!clause.includes("where "))return;
  }
  return {kind:"RANKED" as const,queryLine:Number(source.line),assignmentLine:Number(override.assignment_line),
    signature:digest({sql:source.sql_tokens,args:source.arguments,guard:override.guard,exits:projection.exit_guards})};
}

/** 两边都需可解释。修复改变了查询却保留写回时，同一实验仍能检验反例是否消失。 */
function projectionChange(before:Json|undefined,after:Json|undefined):LookupDelta|undefined {
  const prior=originalKeyProjection(before),next=originalKeyProjection(after);
  if(!prior||!next)return;
  if(next.kind==="RANKED"&&(prior.kind==="STORED"||prior.signature!==next.signature))
    return {change:prior.kind==="STORED"?"RANKED_OVERRIDE_ADDED":"RANKED_OVERRIDE_CHANGED",
      queryLine:next.queryLine,assignmentLine:next.assignmentLine,sourceSide:"candidate"};
  if(prior.kind==="RANKED"&&next.kind==="STORED")return {change:"RANKED_OVERRIDE_REMOVED",queryLine:prior.queryLine,
    assignmentLine:prior.assignmentLine,sourceSide:"baseline"};
}

/** 取用相同的定版 R6 原文。规则规定原键应保留 J1，代码变化只可影响模型的实际预测。 */
function bindAssertion(bundle:ReleaseBundle, requirement:string|undefined, field:string|undefined):ProfileAssertionBinding {
  if (requirement !== policy.requirement_ref || field !== assertion.observation_field) return {status:"NOT_APPLICABLE"};
  const materials = bundle.materials.filter(row => row.material_ref === policy.material_ref);
  const original = materials[0];
  if (materials.length !== 1 || original?.kind !== "REGISTERED_RULE_EXCERPT" || original.sha256 !== policy.source_fragment_sha256 ||
      sha(original.content) !== original.sha256 || !bundle.planning_contracts?.some(row => digest(row) === policy.capability_contract_digest))
    return {status:"SOURCE_MISMATCH"};
  return {status:"BOUND",assertion:{...assertion,policy_ref:policy.id,policy_digest:digest(policy),authority_scope:policy.authority_scope,
    obligation_ref:assertion.id,source_material_ref:original.material_ref,source_fragment_sha256:original.sha256,
    coverage_claim:"SCOPED_OBSERVATION_ONLY"}};
}

/**
 * Runtime 能力登记 → 已读源码影响 → 通用阶段计划编译。两组改变重放时点，
 * 保持同一个请求键、原 Job 和用量案例角色。实际执行沿用原生重放 Runner，计划无权派发。
 */
export const saasPostReevaluationPlanning:InstalledPlanningCapability = {
  contract, sourceScope:"DECLARED_PHASE_RELATION", observationStages:{original_job_reused:captureStage},
  verifyInstalledSource() {
    const outputs = contract.outputs as Json[], factor = (contract.inputs as Json[])[0];
    requireThat(policy.capability_contract_digest === digest(contract) && policy.authority_scope === "LOCAL_CALIBRATION" &&
      factor && factor.name === policy.factor_name && digest(factor.enum) === digest([policy.main_case,policy.control_case]) &&
      outputs.length === 1 && outputs[0]?.field === assertion.observation_field && outputs[0]?.obligation_ref === assertion.id &&
      assertion.operator === "EQUALS" && assertion.expected_value === "true", "POST_REEVALUATION_POLICY_DRIFT");
    for (const [path, expected] of Object.entries(contract.source_files as Json))
      requireThat(sha(readFileSync(new URL(path,root),"utf8")) === expected,"POST_REEVALUATION_EXECUTOR_DRIFT");
  },
  describeObservation() {
    return {observation_scope:"Check the original operation key after a distinct Job has completed. The early replay is the timing control.",
      fixture_inputs:structuredClone(contract.fixture)};
  },
  describeSourceImpact(structure) {
    if (!(contract.change_paths as string[]).includes(structure.path)) return;
    const sides = comparedSource(structure);
    if (!sides) return;
    const relevant = new Set(["IntegrationStore.admit",operationScope,"DisputeService.reevaluate"]);
    const changed = [...new Set([...sides.base,...sides.head].flatMap(row =>
      typeof row.scope === "string" && relevant.has(row.scope) && Array.isArray(row.changed_lines) && row.changed_lines.length ? [row.scope] : []))];
    if (!changed.length) return;
    const operation = sides.head.find(row => row.scope === operationScope), priorOperation=sides.base.find(row=>row.scope===operationScope);
    const inOperation = (row:Json) => operation && Number.isSafeInteger(row.line) && Number(row.line) > Number(operation.start_line) &&
      Number(row.line) <= Number(operation.end_line) && row.kind === "ASSIGN" && row.expression_truncated === false;
    const latest = sides.head.find(row => inOperation(row) && typeof row.expression === "string" &&
      row.expression.startsWith("current = conn.execute('SELECT latest.job_id FROM support_jobs original JOIN support_jobs latest ") &&
      row.expression.includes("ORDER BY latest.ticket_revision DESC LIMIT 1"));
    const override = sides.head.find(row => inOperation(row) && row.expression === "row['job_id'] = current['job_id']");
    // 只有改动后的方法直接读最新 revision 并覆盖已存 Job 时，才固定该差异的可区分工况。
    // 其它重试改动仍可读取/澄清，不把相邻调用或源码注释当成数据流证明。
    // 历史材料保存的是 v1 语法行。新版包含结构化来源时，匹配失败必须回到调查，
    // 不能再借旧的字符串匹配越过对作用域、返回点和两侧数据来源的检查。
    let delta:LookupDelta|undefined;
    if(sides.header.query_projection_version===1)delta=projectionChange(priorOperation,operation);
    else if(sides.header.query_projection_version===undefined&&latest&&override&&Array.isArray(operation?.changed_lines)&&
      operation.changed_lines.includes(override.line)&&Number(latest.line)<Number(override.line))
      delta={change:"HISTORICAL_CANDIDATE_SYNTAX",queryLine:Number(latest.line),assignmentLine:Number(override.line),sourceSide:"candidate"};
    const direct=changed.includes(operationScope)&&delta;
    const onlyOperation = direct && allEditsWithinOperation(sides.headMarker, operation) && allEditsWithinOperation(sides.baseMarker,priorOperation);
    return {kind:"ORIGINAL_OPERATION_REPLAY_TIMING",requirement_ref:"R6",scopes:changed,authority:"READ_SOURCE_SYNTAX_ONLY",
      observation_field:"original_job_reused",required_stage:"observe.j2",business_outcome_observed:false,
      question:"Does the original key still resolve to J1 once J2 is distinct? A replay before J2 can return J1 even when later resolution prefers the latest assessment.",
      ...(direct ? { source_body_recallable:true, ...(onlyOperation ? {sole_changed_operation:true} : {}), plan_input_contrast:{
        input_name:policy.factor_name,distinguishing_values:[policy.main_case],stable_control_values:[policy.control_case],
        observation_fields:[assertion.observation_field],preserve_fixture_defaults:true,
        prerequisite:"Observe a separate J2 on the same ticket before the primary replay; use the original request unchanged in both stages.",
        source_branch:{change:direct.change,source_side:direct.sourceSide,latest_revision_query_line:direct.queryLine,
          original_job_override_line:direct.assignmentLine,
          conditional_effect:direct.sourceSide==="baseline"?"The earlier version could replace the returned Job ID. Replay after a distinct J2 to check whether the candidate now retains the original mapping.":
          "The candidate can replace the saved Job ID with a ranked lookup result. A before/after replay on the same ticket can distinguish the original Job from a later assessment."},
      }} : {})};
  },
  bindAssertion,
  bindExperimentContrast(bundle,requirement,field) {
    if (bindAssertion(bundle,requirement,field).status !== "BOUND") return;
    return {factor_name:String(policy.factor_name),main_case:String(policy.main_case),control_case:String(policy.control_case),policy_ref:String(policy.id)};
  },
  planningView() { return {...structuredClone(contract),fixture_inputs:structuredClone(contract.fixture)}; },
  compileDraft(bundle,proposal,confirmation) {
    const compiled = compileProfiledPhasePlan(bundle,proposal,contract,bindAssertion,confirmation);
    const plan = compiled.phase_plan;
    if (!plan) return compiled;
    if (plan.main_case !== policy.main_case || plan.control_case !== policy.control_case) {
      const {phase_plan:_unbound,...rest} = compiled;
      return {...rest,status:"NEEDS_REVISION",issues:[{code:"POST_REEVALUATION_REPLAY_ROLES_INVALID",path:"/payload/draft/inputs",
        message:"主组要在 J2 已确认后重放原键。对照使用同一请求在 J2 之前的回执。"}]};
    }
    return {...compiled,phase_plan:{...plan,fixture_digest:digest(contract.fixture),
      observation_stage:captureStage,required_predecessor_stage:"observe.j2"}};
  },
};
