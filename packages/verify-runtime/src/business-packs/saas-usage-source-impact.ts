import {comparedSource} from "../source-structure-sides.js";
import type {Json,Material} from "../types.js";

const usageModule="services/genai-support-sut/src/genai_support/integrations/commercial.py";
const usageFunction="_coverage_units";

function changedReturnedName(rows:Json[],marker:Json) {
  const changed=marker.changed_source_lines;
  if(marker.changes_truncated!==false||!Array.isArray(changed)||changed.length!==1||
    !Number.isSafeInteger(changed[0]))return;
  const scopes=rows.filter(row=>row.scope===usageFunction&&Number.isSafeInteger(row.start_line)&&
    Number.isSafeInteger(row.end_line)&&Number(row.start_line)<=changed[0]&&row.end_line===changed[0]);
  if(scopes.length!==1)return;
  const {start_line:start}=scopes[0]!;
  const bodies=rows.filter(row=>Number.isSafeInteger(row.line)&&Number(row.line)>Number(start)&&Number(row.line)<=changed[0]);
  if(bodies.some(row=>row.kind==="COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED"))return;
  const returns=bodies.filter(row=>row.kind==="RETURN"&&row.line===changed[0]&&row.expression_truncated===false&&
    Array.isArray(row.enclosing)&&row.enclosing.length===0&&typeof row.expression==="string"&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.expression));
  if(returns.length!==1)return;
  const returned=returns[0]!;
  const assignments=bodies.filter(row=>row.kind==="ASSIGN"&&typeof row.expression==="string"&&
    row.expression.startsWith(String(returned.expression)+" = "));
  if(assignments.length!==1)return;
  const assigned=assignments[0]!;
  if(assigned.expression_truncated!==false||!Array.isArray(assigned.enclosing)||assigned.enclosing.length||
    Number(assigned.line)>=Number(returned.line))return;
  return {return_line:returned.line,returned_name:returned.expression,assignment_line:assigned.line,assignment:assigned.expression};
}

/**
 * investigatedCapabilityImpacts 已核对 READ 后才调用。给模型同一函数在 B/C 各自的返回值
 * 和赋值来源。纯语法摘录没有测试预测，不能证明 guard 通过、原生数据齐全或退款结论。
 */
export function usageCoverageReturnImpact(structure:Material):Json|undefined {
  if(structure.path!==usageModule)return;
  const source=comparedSource(structure);
  if(!source)return;
  const baseline=changedReturnedName(source.base,source.baseMarker);
  const candidate=changedReturnedName(source.head,source.headMarker);
  if(!baseline||!candidate||baseline.returned_name===candidate.returned_name)return;
  return {kind:"USAGE_COVERAGE_RETURN_SOURCE",scope:usageFunction,baseline,candidate,
    authority:"READ_SOURCE_SYNTAX_ONLY",reachability:"EXPERIMENT_REQUIRED",source_body_recallable:true,
    unresolved:"Under which registered inputs can execution reach the edited return and distinguish those accumulator expressions?"};
}
