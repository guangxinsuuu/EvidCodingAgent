import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {phaseContract} from "./business-packs/saas-support-contracts.js";
import {digest,requireThat,type Json,type Material,type ReleaseBundle} from "./types.js";

const raw=readFileSync(new URL("../../../protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json",import.meta.url),"utf8");
export const invocationPolicy=JSON.parse(raw) as {id:string;capability_ref:string;target:{path:string;symbol:string};
  caller_source_sha256:Record<string,string>;profiles:Record<string,Json>;observation_profiles:Record<string,string[]>};
const policySha=createHash("sha256").update(raw).digest("hex");
const object=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);

/** 结果由受信装配器计算；候选文字与模型不能登记新调用前提或替换来源。 */
function analysis(material:Material):Json|undefined {
  let rows:unknown[];
  try{rows=material.content.trimEnd().split("\n").map(line=>JSON.parse(line));}
  catch{throw new Error("INVOCATION_ANALYSIS_ENCODING_INVALID");}
  const matches=rows.filter(row=>object(row)&&row.kind==="INVOCATION_RELEVANCE") as Json[];
  requireThat(matches.length<=1,"INVOCATION_ANALYSIS_DUPLICATE",400);return matches[0];
}

/**
 * validateBundle → 结构导航 → 本绑定检查。此处检查计算产物的来源和条件范围，
 * 不把静态结论升级成真实执行证据；业务适用性仍需独立实验与原始回执。
 */
export function validateInvocationAnalysis(bundle:ReleaseBundle,change:Json,material:Material):void {
  const row=analysis(material);if(!row)return;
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
}

/**
 * 只排除每个因果相关阶段都被相同表达式值屏蔽的观察。其余返回 NOT_ESTABLISHED，
 * 不替 Agent 选择“正确字段”，也不声称未被排除就具有区分力。先前版本无分析则保持原行为。
 */
export function invocationRelevance(bundle:ReleaseBundle,diffRef:string):Json {
  const change=bundle.changes.find(c=>c.diff_material_ref===diffRef);
  const material=bundle.materials.find(m=>m.material_ref===change?.source_structure_material_ref);
  const row=material&&analysis(material);
  if(!row||row.status!=="ANALYZED")return {status:"NOT_ESTABLISHED",excluded_observations:[]};
  const profiles=row.profiles as Json[];
  const excluded=Object.entries(invocationPolicy.observation_profiles).filter(([,dependencies])=>dependencies.length>0&&
    dependencies.every(name=>profiles.some(p=>p.profile===name&&p.status==="MASKED")));
  return {status:"CONDITIONAL_ANALYSIS",material_ref:material!.material_ref,policy_id:invocationPolicy.id,
    capability_ref:invocationPolicy.capability_ref,excluded_observations:excluded.map(([field])=>field),
    excluded_because:excluded.map(([field,names])=>({observation_field:field,profiles:names,
      reason:"Every edit has the same known scalar contribution, directly or through a proved enclosing expression, under all registered invocation profiles feeding this observation. See original context_proof where present."})),
    profiles:profiles.map(p=>({profile:p.profile,status:p.status,argument_bindings:p.argument_bindings})),
    semantic_correctness:"NOT_ESTABLISHED",business_executed:false,
    limitation:"A conditional exclusion is not an execution trace or business verdict. Remaining observations still require a discriminating plan."};
}
