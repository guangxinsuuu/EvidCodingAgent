import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {phaseContract} from "./business-packs/saas-support-contracts.js";
import {admissionEffectView,validateAdmissionEffect} from "./business-packs/saas-support-admission-effect.js";
import {digest,requireThat,sha,type Json,type Material,type ReleaseBundle} from "./types.js";

const raw=readFileSync(new URL("../../../protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json",import.meta.url),"utf8");
export const invocationPolicy=JSON.parse(raw) as {id:string;capability_ref:string;target:{path:string;symbol:string};
  caller_source_sha256:Record<string,string>;profiles:Record<string,Json>;observation_profiles:Record<string,string[]>};
const policySha=createHash("sha256").update(raw).digest("hex");
const object=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const freshSubmitPolicy = JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/capabilities/phase-fresh-submit.v1.json", import.meta.url), "utf8")) as {
  schema_version: number; id: string; phase_contract_ref: string; invocation_policy_ref: string;
  profile: string; precondition: string; lookup_prefix_sha256: string;
};
export const freshSubmitPolicyDigest = digest(freshSubmitPolicy);

/** 结果由受信装配器计算；候选文字与模型不能登记新调用前提或替换来源。 */
function analyses(material:Material):{ invocation?: Json; freshSubmit?: Json; admissionEffect?: Json } {
  let rows:unknown[];
  try{rows=material.content.trimEnd().split("\n").map(line=>JSON.parse(line));}
  catch{throw new Error("INVOCATION_ANALYSIS_ENCODING_INVALID");}
  const matches=rows.filter(row=>object(row)&&row.kind==="INVOCATION_RELEVANCE") as Json[];
  const fresh=rows.filter(row=>object(row)&&row.kind==="FRESH_SUBMIT_RELEVANCE") as Json[];
  const effects=rows.filter(row=>object(row)&&row.kind==="ADMISSION_EFFECT") as Json[];
  requireThat(matches.length<=1&&fresh.length<=1&&effects.length<=1,"INVOCATION_ANALYSIS_DUPLICATE",400);
  return { ...(matches[0] ? { invocation: matches[0] } : {}),
    ...(fresh[0] ? { freshSubmit: fresh[0] } : {}),
    ...(effects[0] ? { admissionEffect: effects[0] } : {}) };
}

/** 原件中的前提证明只允许绑定 submit。证明覆盖 v1 分析里的每一处实际变化。 */
function validateFreshSubmit(bundle: ReleaseBundle, change: Json, row: Json, profiles: Json[]): void {
  const submit = profiles.find(p => p.profile === "submit");
  const edits = submit?.edits as Json[] | undefined;
  const sides = ["baseline", "candidate"] as const;
  const sources = sides.map(side => bundle.materials.find(m => m.material_ref === change[side + "_material_ref"]));
  requireThat(row.schema_version === freshSubmitPolicy.schema_version && row.policy_ref === freshSubmitPolicy.id &&
    freshSubmitPolicy.phase_contract_ref === phaseContract.id && freshSubmitPolicy.invocation_policy_ref === invocationPolicy.id &&
    freshSubmitPolicy.profile === "submit" && row.precondition === freshSubmitPolicy.precondition &&
    row.lookup_prefix_sha256 === freshSubmitPolicy.lookup_prefix_sha256 &&
    sources.every((source, index) => source && source.sha256 === sha(source.content) &&
      source.git_commit === (index === 0 ? bundle.baseline_sha : bundle.candidate_sha)) &&
    digest(row.sources) === digest(sources.map(source => ({
      material_ref: source!.material_ref, sha256: source!.sha256, git_commit: source!.git_commit,
    }))) && edits && Array.isArray(row.masked_spans) && row.masked_spans.length === edits.length,
    "FRESH_SUBMIT_ANALYSIS_BINDING_MISMATCH", 400);
  for (const [i, proof] of row.masked_spans.entries()) {
    requireThat(object(proof), "FRESH_SUBMIT_ANALYSIS_SPAN_INVALID", 400);
    for (const [j, side] of sides.entries()) {
      const span = proof[side + "_span"];
      const edit = Number(edits[i]![side + "_line"]);
      requireThat(object(span) && Number.isSafeInteger(span.start_line) && Number.isSafeInteger(span.end_line) &&
        Number(span.start_line) >= 1 && Number(span.start_line) <= edit && Number(span.end_line) >= edit &&
        Number(span.end_line) <= sources[j]!.content.split("\n").length, "FRESH_SUBMIT_ANALYSIS_SPAN_INVALID", 400);
    }
  }
}

/**
 * validateBundle → 结构导航 → 本绑定检查。此处检查计算产物的来源和条件范围，
 * 不把静态结论升级成真实执行证据；业务适用性仍需独立实验与原始回执。
 */
export function validateInvocationAnalysis(bundle:ReleaseBundle,change:Json,material:Material):void {
  const { invocation: row, freshSubmit, admissionEffect } = analyses(material);
  requireThat(!freshSubmit || row?.status === "ANALYZED", "FRESH_SUBMIT_ANALYSIS_CALLER_REQUIRED", 400);
  requireThat(!admissionEffect || freshSubmit, "ADMISSION_EFFECT_FRESH_SUBMIT_REQUIRED", 400);
  if(!row)return;
  requireThat(bundle.changes.length===1&&change.path===invocationPolicy.target.path&&row.schema_version===1&&row.policy_id===invocationPolicy.id&&row.policy_sha256===policySha&&
    row.authority==="CONDITIONAL_EXPRESSION_ANALYSIS_NOT_BUSINESS_VERDICT"&&
    bundle.planning_contracts?.some(c=>digest(c)===digest(phaseContract))&&
    (phaseContract.source_files as Json)["protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json"]===policySha,
    "INVOCATION_ANALYSIS_POLICY_MISMATCH",400);
  const expected=["baseline","candidate"].flatMap(side=>Object.entries(invocationPolicy.caller_source_sha256).map(([path,sha256])=>({
    material_ref:`${side}:${path}`,sha256,git_commit:side==="baseline"?bundle.baseline_sha:bundle.candidate_sha})));
  requireThat(digest(row.caller_sources)===digest(expected)&&expected.every(e=>bundle.materials.some(m=>m.material_ref===e.material_ref&&
    m.sha256===e.sha256&&m.git_commit===e.git_commit&&m.kind===(e.material_ref.startsWith("baseline:")?"BASELINE_SOURCE":"CANDIDATE_SOURCE"))),
    "INVOCATION_ANALYSIS_CALLER_CHANGED",400);
  requireThat(["ANALYZED","NOT_ESTABLISHED"].includes(String(row.status))&&Array.isArray(row.profiles),"INVOCATION_ANALYSIS_INVALID",400);
  if(row.status==="NOT_ESTABLISHED") {
    requireThat(row.profiles.length===0,"INVOCATION_ANALYSIS_INVALID",400);return;
  }
  requireThat(row.profiles.length===Object.keys(invocationPolicy.profiles).length,"INVOCATION_ANALYSIS_INVALID",400);
  const names=new Set<string>();
  for(const profile of row.profiles) {
    requireThat(object(profile)&&typeof profile.profile==="string"&&!names.has(profile.profile)&&
      Object.hasOwn(invocationPolicy.profiles,profile.profile)&&digest(profile.argument_bindings)===digest(invocationPolicy.profiles[profile.profile])&&
      Array.isArray(profile.edits)&&profile.edits.length>=1&&profile.edits.length<=16,"INVOCATION_ANALYSIS_INVALID",400);
    names.add(profile.profile);
    for(const edit of profile.edits){
      requireThat(object(edit)&&["MASKED","NOT_ESTABLISHED"].includes(String(edit.status))&&
        [edit.baseline_line,edit.candidate_line].every(n=>Number.isSafeInteger(n)&&Number(n)>=1)&&
        typeof edit.baseline_expression==="string"&&typeof edit.candidate_expression==="string"&&
        (edit.status!=="MASKED"||Object.hasOwn(edit,"equal_expression_value")&&
          (edit.equal_expression_value===null||["boolean","string"].includes(typeof edit.equal_expression_value)||Number.isSafeInteger(edit.equal_expression_value))),
        "INVOCATION_ANALYSIS_INVALID",400);
      if(edit.context_proof!==undefined){
        // 原最小 diff 与证明所在的父表达式分别保留，不能把“此实参下外层短路”
        // 误读成内部表达式本身永远相等。这里只核对装配器证明的来源/形状。
        const proof=edit.context_proof;
        requireThat(edit.status==="MASKED"&&object(proof)&&proof.kind==="ENCLOSING_EXPRESSION"&&
          Number.isSafeInteger(proof.ancestor_depth)&&Number(proof.ancestor_depth)>=1&&Number(proof.ancestor_depth)<=32,
          "INVOCATION_CONTEXT_PROOF_INVALID",400);
        for(const side of ["baseline","candidate"]){
          const span=proof[side+"_span"],source=bundle.materials.find(m=>m.material_ref===change[side+"_material_ref"]);
          requireThat(object(span)&&source&&[span.start_line,span.end_line].every(n=>Number.isSafeInteger(n)&&Number(n)>=1)&&
            Number(span.start_line)<=Number(edit[side+"_line"])&&Number(span.end_line)>=Number(edit[side+"_line"])&&
            Number(span.end_line)<=source.content.split("\n").length&&
            typeof proof[side+"_expression"]==="string"&&String(proof[side+"_expression"]).length>0&&[...String(proof[side+"_expression"])].length<=700,
            "INVOCATION_CONTEXT_PROOF_INVALID",400);
        }
      }
    }
    requireThat(profile.status===(profile.edits.every((e:Json)=>e.status==="MASKED")?"MASKED":"NOT_ESTABLISHED"),"INVOCATION_ANALYSIS_INVALID",400);
  }
  if (freshSubmit) validateFreshSubmit(bundle, change, freshSubmit, row.profiles as Json[]);
  if (admissionEffect && freshSubmit) validateAdmissionEffect(admissionEffect, freshSubmit, row);
}

/**
 * 只排除每个因果相关阶段都被相同表达式值屏蔽的观察。其余返回 NOT_ESTABLISHED，
 * 不替 Agent 选择“正确字段”，也不声称未被排除就具有区分力。先前版本无分析则保持原行为。
 */
export function invocationRelevance(bundle:ReleaseBundle,diffRef:string):Json {
  const change=bundle.changes.find(c=>c.diff_material_ref===diffRef);
  const material=bundle.materials.find(m=>m.material_ref===change?.source_structure_material_ref);
  const { invocation: row, freshSubmit, admissionEffect } = material ? analyses(material) : {};
  if(!row||row.status!=="ANALYZED")return {status:"NOT_ESTABLISHED",excluded_observations:[]};
  const profiles=row.profiles as Json[];
  const masked = (name: string) => (name === "submit" && freshSubmit !== undefined) ||
    profiles.some(p => p.profile === name && p.status === "MASKED");
  const excluded=Object.entries(invocationPolicy.observation_profiles).filter(([,dependencies])=>
    dependencies.length > 0 && dependencies.every(masked));
  return {status:"CONDITIONAL_ANALYSIS",material_ref:material!.material_ref,policy_id:invocationPolicy.id,
    capability_ref:invocationPolicy.capability_ref,excluded_observations:excluded.map(([field])=>field),
    ...(admissionEffect ? {admission_effect:admissionEffectView(admissionEffect)} : {}),
    excluded_because:excluded.map(([field,names])=>({observation_field:field,profiles:names,
      reason: freshSubmit && names.includes("submit")
        ? "For first submit, the registered runner requires an empty ticket snapshot immediately before dispatch. The source proof shows every change short-circuits in this state. Other relevant profiles must also mask every change."
        : "Every edit has the same known scalar contribution under all registered invocation profiles feeding this observation."})),
    profiles:profiles.map(p=>({profile:p.profile,status:masked(String(p.profile)) ? "MASKED" : p.status,argument_bindings:p.argument_bindings,
      ...(p.profile === "submit" && freshSubmit ? { precondition: freshSubmit.precondition,
        basis: "SOURCE_SHORT_CIRCUIT_WITH_RUNTIME_FRESHNESS_CHECK" } : {})})),
    semantic_correctness:"NOT_ESTABLISHED",business_executed:false,
    limitation:"A conditional exclusion is not an execution trace or business verdict. Remaining observations still require a discriminating plan."};
}
