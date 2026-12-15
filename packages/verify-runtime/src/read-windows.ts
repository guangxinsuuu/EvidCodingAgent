import {sha,type Json,type Material,type ReleaseBundle,type RunState} from "./types.js";
import {completeStructureRead} from "./source-structure-sides.js";

export interface ReadWindow {
  start_line:number; end_line:number;
  purpose:"CHANGED_FUNCTION"|"RELATED_DEFINITION"|"SOURCE_DEFINITION"|"TYPED_CALLSITE"|"REMAINING_SOURCE"|"RECALL_RECEIPT";
  scope?:string;
}
const maxBytes=12_000;

/** 已读结构的调用点 → 当前同侧原件中的可选窄窗口。版本、原件和片段逐字匹配才展示；
 * 导航本身不会登记对调用者的 READ，也不会改变实验或发布准入。 */
function callerRanges(bundle:Pick<ReleaseBundle,"changes"|"materials">,state:Pick<RunState,"read_receipts">,
  material:Material,lines:string[]):ReadWindow[] {
  const side=material.kind==="BASELINE_SOURCE"?"baseline":material.kind==="CANDIDATE_SOURCE"?"candidate":null;
  if(!side||!state.read_receipts.length)return [];
  const result:ReadWindow[]=[];
  const scopedName=/^[A-Za-z_][A-Za-z0-9_]{0,79}\.[A-Za-z_][A-Za-z0-9_]{0,79}$/;
  for(const change of bundle.changes) {
    const structure=bundle.materials.find(m=>m.material_ref===change.source_structure_material_ref&&m.kind==="STATIC_SOURCE_STRUCTURE");
    if(!structure||!completeStructureRead(structure,state.read_receipts))continue;
    for(const line of structure.content.split("\n")) {
      if(!line.includes("TYPED_CALLSITE_NAVIGATION"))continue;
      let row:Json;
      try { row=JSON.parse(line) as Json; } catch {continue;}
      if(row?.kind!=="TYPED_CALLSITE_NAVIGATION"||row.authority!=="STATIC_SOURCE_WINDOW_ONLY"||row.source_side!==side||
        row.material_ref!==material.material_ref||row.git_commit!==material.git_commit||row.source_sha256!==material.sha256||
        typeof row.caller_scope!=="string"||!scopedName.test(row.caller_scope)||typeof row.target_scope!=="string"||
        !scopedName.test(row.target_scope)||!Number.isSafeInteger(row.start_line)||!Number.isSafeInteger(row.end_line))continue;
      const start=Number(row.start_line),end=Number(row.end_line);
      if(start<1||end<start||end-start>=16||end>lines.length||sha(lines.slice(start-1,end).join("\n"))!==row.fragment_sha256)continue;
      result.push({start_line:start,end_line:end,purpose:"TYPED_CALLSITE",scope:row.caller_scope+" → "+row.target_scope});
    }
  }
  return result;
}

/** 单行不能在现有按行 READ 中再拆分；明确展示缺口，避免“没有窗口”被当成已读。 */
export function readWindowGaps(material:Material):Json[] {
  return material.content.split("\n").flatMap((line,index)=>Buffer.byteLength(line)>maxBytes ? [{
    start_line:index+1,end_line:index+1,code:"LINE_EXCEEDS_PLANNING_WINDOW_BYTES",max_window_bytes:maxBytes,
    status:"UNREAD_SOURCE_REQUIRES_ANOTHER_BOUNDED_REPRESENTATION"}] : []);
}

/**
 * 仅从已绑定的结构材料取源码坐标。B/C 相同结构的引用按原行索引展开；
 * 数字、范围或引用不合法即不采用导航，不能影响文件权限或伪造源码正文。
 * 这不是调用图，也不按业务词猜测应该测试什么。
 */
function focusedRanges(bundle:Pick<ReleaseBundle,"changes"|"materials">, material:Material):ReadWindow[] {
  const change=bundle.changes.find(c=>c.baseline_material_ref===material.material_ref || c.candidate_material_ref===material.material_ref);
  const structure=bundle.materials.find(m=>m.material_ref===change?.source_structure_material_ref);
  if(!structure || !["BASELINE_SOURCE","CANDIDATE_SOURCE"].includes(material.kind)) return [];
  try {
    const records=structure.content.trim().split("\n").map(line=>JSON.parse(line) as Json);
    const sides:{baseline:Json[];candidate:Json[]}={baseline:[],candidate:[]};
    let side:"baseline"|"candidate"|null=null;
    for(const record of records.slice(1)) {
      if(record.side==="baseline" || record.side==="candidate") {side=record.side;continue;}
      if(!side) continue;
      if(record.same_baseline_rows) {
        const range=record.same_baseline_rows;
        if(side!=="candidate" || !Array.isArray(range) || range.length!==2 ||
          !range.every(Number.isSafeInteger) || range[0]<1 || range[1]<range[0] || range[1]>sides.baseline.length) return [];
        sides.candidate.push(...sides.baseline.slice(range[0]-1,range[1]));
      } else sides[side].push(record);
    }
    const total=material.content.split("\n").length;
    const whichSide=material.kind==="BASELINE_SOURCE" ? "baseline" : "candidate";
    const validRange=(row:Json)=>
      typeof row.scope==="string" && row.scope.length<=300 && Number.isSafeInteger(row.start_line) && Number.isSafeInteger(row.end_line) &&
      Number(row.start_line)>=1 && Number(row.end_line)>=Number(row.start_line) && Number(row.end_line)<=total;
    const changed=sides[whichSide].filter(validRange);
    const index=((records[0]?.definition_index as Json|undefined)?.[whichSide] as Json|undefined);
    const definitions=index?.authority==="LEXICAL_NAME_MATCH_NOT_RESOLVED_CALL_GRAPH" && Array.isArray(index.definitions) &&
      index.definitions.length<=64 ? (index.definitions as Json[]).filter(validRange) : [];
    const names=new Set(changed.flatMap(row=>Array.isArray(row.called_definitions) ? row.called_definitions.filter(n=>typeof n==="string") : []));
    // 词法名称只决定阅读顺序，不证明调用可达或参数/返回值。原件剩余行仍完整保留。
    // 给每个定义独立窗口，避免读取一个 25 行辅助函数时连带加载前面的 DDL。
    return [
      ...changed.map(row=>({start_line:Number(row.start_line),end_line:Number(row.end_line),purpose:"CHANGED_FUNCTION" as const,scope:String(row.scope)})),
      ...[true,false].flatMap(related=>definitions.filter(row=>names.has(String(row.scope))===related).map(row=>({
        start_line:Number(row.start_line),end_line:Number(row.end_line),purpose:related ? "RELATED_DEFINITION" as const : "SOURCE_DEFINITION" as const,
        scope:String(row.scope)}))),
    ];
  } catch {return [];}
}

/**
 * context material_index 与模型 READ Schema 共用的窗口生成器。
 * 先给变化函数和准确本地定义，再给剩余正文；每个窗口同时受行数和字节数限制，避免“合法
 * 200 行”实际超出读取上限。已读区间按并集扣除，不删除数据库中的原回执。
 * 超长单行没有可执行窗口，由调用方保留缺项；不截断行后冒称已读完整材料。
 */
export function materialReadWindows(bundle:Pick<ReleaseBundle,"changes"|"materials">,state:Pick<RunState,"read_receipts">,material:Material):ReadWindow[] {
  const lines=material.content.split("\n"), covered=new Set<number>();
  for(const receipt of state.read_receipts.filter(r=>r.material_ref===material.material_ref &&
      (r.status===undefined || r.status==="COMPLETED") &&
      // 结构视图是选择的明确前提，扣除窗口必须与 sourceInvestigation 的身份检查一致。
      // 错版本/失败回执不能既无法满足前提、又把仍需读取的行从目录移除。
      (material.kind!=="STATIC_SOURCE_STRUCTURE" || r.status==="COMPLETED" &&
        r.source_sha256===material.sha256 && r.git_commit===material.git_commit))) {
    const start=Number(receipt.start_line),end=Number(receipt.end_line);
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<1||end<start||end>lines.length)continue;
    for(let n=start;n<=end;n++)covered.add(n);
  }
  const windows:ReadWindow[]=[],emitted=new Set<number>();
  const ranges=[...callerRanges(bundle,state,material,lines),...focusedRanges(bundle,material),
    {start_line:1,end_line:lines.length,purpose:"REMAINING_SOURCE" as const}];
  for(const range of ranges) {
    let start:number|null=null,end=0,bytes=0;
    const flush=()=>{if(start!==null)windows.push({...range,start_line:start,end_line:end});start=null;bytes=0;};
    for(let line=range.start_line;line<=range.end_line;line++) {
      if(covered.has(line)||emitted.has(line)) {flush();continue;}
      const size=Buffer.byteLength(lines[line-1]!);
      if(size>maxBytes) {flush();continue;}
      if(start!==null && (line-start>=200 || bytes+1+size>maxBytes))flush();
      if(start===null)start=line; else bytes+=1;
      bytes+=size;end=line;emitted.add(line);
    }
    flush();
  }
  return windows;
}
