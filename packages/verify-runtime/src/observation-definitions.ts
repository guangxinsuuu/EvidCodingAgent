import {readFileSync} from "node:fs";
import {digest,sha,requireThat,type Json} from "./types.js";

/** 只从已安装登记件取路径；候选包、模型提案和 HTTP 参数都不能指定本机读取路径。 */
const definition=JSON.parse(readFileSync(new URL(
  "../../../protocols/verify-agent/capabilities/phase-observation-definitions.v1.json",import.meta.url),"utf8")) as Json;
export const observationDefinitionDigest=digest(definition);
const object=(value:unknown):value is Json=>value!==null&&typeof value==="object"&&!Array.isArray(value);

/**
 * verifyCapabilitySource / 能力导航 → 本校验 → 逐字工具源码片段。
 * 生成器用 AST 固定返回映射和局部依赖；此处重验安装合同、文件哈希及全部片段。
 * 不解析/执行候选，不作“这个观察一定有区分力”的推导，不返回任何实验值。
 * 参数化纯函数供篡改回归使用；正常调用入口只传上方受保护登记件及安装源码。
 */
export function validateObservationDefinition(contract:Json,record:Json,source:string):Json {
  const projection=contract.projection,outputs=contract.outputs,sources=contract.source_files;
  requireThat(object(projection)&&object(sources)&&Array.isArray(outputs)&&
    record.schema_version===1&&record.id==="phase-observation-definitions.v1"&&
    record.contract_ref===contract.id&&record.contract_digest===digest(contract)&&record.capability_ref===contract.capability_ref&&
    record.source_path===projection.path&&record.symbol===projection.symbol&&
    typeof record.symbol==="string"&&/^[A-Za-z_][A-Za-z_0-9]*$/.test(record.symbol)&&
    typeof record.source_path==="string"&&record.source_sha256===sources[record.source_path]&&record.source_sha256===sha(source),
    "OBSERVATION_DEFINITION_SOURCE_MISMATCH");
  requireThat(Array.isArray(record.output_fields)&&record.output_fields.length<=32&&
    new Set(record.output_fields).size===record.output_fields.length&&
    digest([...record.output_fields].sort())===digest(outputs.map(o=>(o as Json).field).sort()),
    "OBSERVATION_DEFINITION_OUTPUT_MISMATCH");
  const lines=source.split("\n"),start=Number(record.function_start_line),end=Number(record.function_end_line);
  requireThat(Number.isSafeInteger(record.function_start_line)&&Number.isSafeInteger(record.function_end_line)&&
    start>=1&&end>=start&&end<=lines.length&&lines[start-1]!.startsWith(`def ${record.symbol}(`)&&
    Array.isArray(record.excerpts)&&record.excerpts.length>=1&&record.excerpts.length<=17,
    "OBSERVATION_DEFINITION_SPAN_INVALID");
  let through=start,totalLines=0,totalBytes=0;
  const names=new Set<string>();
  const excerpts=record.excerpts.map((value,index)=>{
    requireThat(object(value),"OBSERVATION_DEFINITION_SPAN_INVALID");
    const row=value as Json,a=Number(row.start_line),b=Number(row.end_line);
    requireThat(Number.isSafeInteger(row.start_line)&&Number.isSafeInteger(row.end_line)&&a>through&&b>=a&&b<=end,
      "OBSERVATION_DEFINITION_SPAN_INVALID");
    const content=lines.slice(a-1,b).join("\n");
    const last=index===(record.excerpts as unknown[]).length-1;
    requireThat(row.kind===(last?"RETURN_MAPPING":"LOCAL_BINDING")&&sha(content)===row.content_sha256&&
      (last?/^\s*return\s*\{/.test(content)&&b===end:typeof row.name==="string"&&/^[A-Za-z_][A-Za-z_0-9]*$/.test(row.name)&&
        !names.has(row.name)&&new RegExp(`^\\s*${row.name}\\s*=`).test(content)),"OBSERVATION_DEFINITION_FRAGMENT_MISMATCH");
    if(typeof row.name==="string")names.add(row.name);
    through=b;totalLines+=b-a+1;totalBytes+=Buffer.byteLength(content);
    return {kind:row.kind,...(row.name?{name:row.name}:{}),start_line:a,end_line:b,content_sha256:row.content_sha256,content};
  });
  requireThat(totalLines<=40&&totalBytes<=4096,"OBSERVATION_DEFINITION_TOO_LARGE");
  return {definition_ref:record.id,definition_digest:digest(record),source_path:record.source_path,
    source_sha256:record.source_sha256,symbol:record.symbol,output_fields:[...record.output_fields],excerpts,
    authority:"INSTALLED_TOOL_SOURCE_EXCERPTS_NOT_EXPERIMENT_RESULTS",
    limitation:"These are measurement definitions, not full validation or a dependency proof. Reaching a code change does not mean every returned measurement distinguishes it. Inspect which values each expression actually compares."};
}

/** 合同外的工具没有此登记件，保留原接口；禁止给未知工具套用阶段业务含义。 */
export function observationDefinitionView(contract:Json):Json|undefined {
  if(contract.id!==definition.contract_ref)return undefined;
  const source=readFileSync(new URL("../../../"+String(definition.source_path),import.meta.url),"utf8");
  return validateObservationDefinition(contract,definition,source);
}
