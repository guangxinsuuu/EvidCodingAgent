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

const claimUsageExpression=/^selected = sum\(\(number\(row\['units'\]\) for row in expected if start (<=|<) instant\(row\['occurred_at'\]\) (<=|<) end\), Decimal\(0\)\)$/;

function changedCoverageStatement(rows:Json[],marker:Json,kind:string) {
  const changed=marker.changed_source_lines;
  if(marker.changes_truncated!==false||!Array.isArray(changed)||changed.length!==1||!Number.isSafeInteger(changed[0]))return;
  const line=Number(changed[0]);
  const scopes=rows.filter(row=>row.scope===usageFunction&&Number.isSafeInteger(row.start_line)&&Number.isSafeInteger(row.end_line)&&
    Number(row.start_line)<line&&line<=Number(row.end_line));
  if(scopes.length!==1)return;
  const edits=rows.filter(row=>row.kind===kind&&row.line===line&&row.expression_truncated===false&&
    Array.isArray(row.enclosing)&&!row.enclosing.length&&typeof row.expression==="string");
  if(edits.length!==1)return;
  return {line,expression:String(edits[0]!.expression)};
}

function changedClaimComparator(rows:Json[],marker:Json) {
  const statement=changedCoverageStatement(rows,marker,"ASSIGN");
  if(!statement)return;
  const {line,expression}=statement,match=claimUsageExpression.exec(expression);
  if(match)return {line,expression,start_operator:match[1],end_operator:match[2]};
}

/** 只识别同一用量表达式的闭区间/半开区间变化，定位唯一能区分这两个比较的事件时点。 */
export function usageClaimEndpointImpact(structure:Material):Json|undefined {
  if(structure.path!==usageModule)return;
  const source=comparedSource(structure);
  if(!source)return;
  const baseline=changedClaimComparator(source.base,source.baseMarker),candidate=changedClaimComparator(source.head,source.headMarker);
  if(!baseline||!candidate)return;
  const lower=baseline.start_operator!==candidate.start_operator,upper=baseline.end_operator!==candidate.end_operator;
  if(lower===upper)return;
  return {kind:"USAGE_CLAIM_ENDPOINT_COMPARISON",scope:usageFunction,baseline,candidate,requirement_ref:"R3",
    required_contrast:lower?"EVENT_OCCURRED_AT_RENEWAL":"EVENT_OCCURRED_AT_ORIGINAL_CLAIM",
    authority:"READ_SOURCE_SYNTAX_ONLY",source_body_recallable:true,
    unresolved:"The edited comparators differ only when the event time equals the changed endpoint. Verify source completeness and the business outcome independently."};
}

const periodMatch="any((not _same_time(reconciliation.get('native_period_' + label), period.get(field)) or not _same_time(link.get('native_period_' + label), period.get(field)) for label, field in (('start', 'from_datetime'), ('end', 'to_datetime'))))";
const nonzeroPeriodMatch="native != 0 and "+periodMatch;

function hasNativeAggregateBefore(rows:Json[],line:number):boolean {
  const scope=rows.find(row=>row.scope===usageFunction&&typeof row.start_line==="number"&&
    typeof row.end_line==="number"&&row.start_line<line&&line<=row.end_line);
  if(!scope)return false;
  const start=Number(scope.start_line);
  const statements=rows.filter(row=>typeof row.line==="number"&&row.line>start&&row.line<line);
  const assignments=statements.filter(row=>row.kind==="ASSIGN"&&typeof row.expression==="string"&&/^native\s*=/.test(row.expression));
  return assignments.length===1&&assignments[0]!.expression==="native = normalized_lago_usage(context, terms['metric_code'], terms['unit'])"&&
    assignments[0]!.expression_truncated===false&&Array.isArray(assignments[0]!.enclosing)&&!assignments[0]!.enclosing.length&&
    statements.some(row=>row.kind==="IF"&&typeof row.expression==="string"&&row.expression.includes("(native != total)")&&
      row.expression_truncated===false&&Array.isArray(row.enclosing)&&!row.enclosing.length)&&
    !statements.some(row=>row.kind==="COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED");
}

/**
 * 只识别原样账期比较加上或移除的非零门槛。检测到此变化时，正用量上的两段表达式
 * 相同。实验仍需构造零用量与账期不一致的事实，不能由静态对照得出合格或故障。
 */
export function usageZeroPeriodGuardImpact(structure:Material):Json|undefined {
  if(structure.path!==usageModule)return;
  const source=comparedSource(structure);
  if(!source)return;
  const baseline=changedCoverageStatement(source.base,source.baseMarker,"IF");
  const candidate=changedCoverageStatement(source.head,source.headMarker,"IF");
  if(!baseline||!candidate||!hasNativeAggregateBefore(source.base,baseline.line)||
    !hasNativeAggregateBefore(source.head,candidate.line))return;
  if(![baseline.expression,candidate.expression].includes(periodMatch)||
    ![baseline.expression,candidate.expression].includes(nonzeroPeriodMatch))return;
  return {kind:"USAGE_ZERO_PERIOD_GUARD",scope:usageFunction,baseline,candidate,requirement_ref:"R3",
    required_contrast:"ZERO_NATIVE_USAGE_PERIOD_MISMATCH",authority:"READ_SOURCE_SYNTAX_ONLY",
    unresolved:"Can an installed experiment hold the native aggregate at zero and vary the reconciled period independently of the invoice period?"};
}
