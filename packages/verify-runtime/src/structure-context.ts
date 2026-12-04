import {sha,type Json,type Material} from "./types.js";

type Block={records:Json[]}|{columns:string[];rows:unknown[][]};
interface StructureTable {encoding:"ORDERED_JSONL_TABLES_V1";blocks:Block[];trailing_empty_lines:number}

/**
 * 模型上下文中的源码结构采用列名/值表，消除每行重复键和 JSON 字符串的二次转义。
 * block 顺序、行顺序、字段值和末尾空行都保留；没有摘要、推断或证据删除。
 * 仅用于 contextView；Store / READ / Web 原件仍保存原始 content 字节。
 */
export function decodeStructureTable(table:StructureTable):string {
  const records=table.blocks.flatMap(block=>"records" in block ? block.records : block.rows.map(values=>
    Object.fromEntries(block.columns.map((name,index)=>[name,values[index]]))));
  return [...records.map(row=>JSON.stringify(row)),...Array<string>(table.trailing_empty_lines).fill("")].join("\n");
}

/** 只编码能逐字还原的 canonical JSONL；重复键、空白格式或未知格式直接保留原文。 */
function encode(content:string):StructureTable|undefined {
  const lines=content.split("\n");let trailing=0;
  while(lines.length&&lines.at(-1)==="") {lines.pop();trailing++;}
  if(!lines.length||lines.length>200)return;
  let records:Json[];
  try {
    records=lines.map(line=>{
      const row:unknown=JSON.parse(line);
      if(!row||typeof row!=="object"||Array.isArray(row)||JSON.stringify(row)!==line)throw new Error("NON_CANONICAL_ROW");
      return row as Json;
    });
  } catch {return;}
  const blocks:Block[]=[];
  for(let start=0;start<records.length;) {
    const columns=Object.keys(records[start]!),key=JSON.stringify(columns);let end=start+1;
    while(end<records.length&&JSON.stringify(Object.keys(records[end]!))===key)end++;
    const group=records.slice(start,end);
    const table={columns,rows:group.map(row=>columns.map(name=>row[name]))};
    if(group.length>=3&&JSON.stringify(table).length<JSON.stringify({records:group}).length)blocks.push(table);
    else {
      const last=blocks.at(-1);
      if(last&&"records" in last)last.records.push(...group);else blocks.push({records:group});
    }
    start=end;
  }
  return {encoding:"ORDERED_JSONL_TABLES_V1",blocks,trailing_empty_lines:trailing};
}

/**
 * contextView → readContext → 本函数。先核对完整原件/片段身份，再作无损表达转换。
 * 非结构材料（尤其规则、源码和真实 QA 结果）保持原文；失败或未知 READ 不压缩。
 * 内容摘要永远指向原始字节，不把编码后的表误标成原始回执。
 */
export function compactStructureReceipt(receipt:Json,material:Material|undefined):Json {
  if(material?.kind!=="STATIC_SOURCE_STRUCTURE"||receipt.status!=="COMPLETED"||
    typeof receipt.content!=="string"||receipt.material_ref!==material.material_ref||
    receipt.source_sha256!==material.sha256||receipt.git_commit!==material.git_commit||
    sha(material.content)!==material.sha256||sha(receipt.content)!==receipt.fragment_sha256||
    !Number.isSafeInteger(receipt.start_line)||!Number.isSafeInteger(receipt.end_line))return receipt;
  const start=Number(receipt.start_line),end=Number(receipt.end_line),lines=material.content.split("\n");
  if(start<1||end<start||end>lines.length||lines.slice(start-1,end).join("\n")!==receipt.content)return receipt;
  const table=encode(receipt.content);
  if(!table||decodeStructureTable(table)!==receipt.content)return receipt;
  const {content,...identity}=receipt;
  const compact={...identity,content_view:table,
    original_content_ref:String(receipt.receipt_ref)+".content",
    content_preservation:"EXACT_ROUND_TRIP_VERIFIED_NOT_A_SUMMARY"};
  // 小片段用表反而更长；只在整个回执至少缩减 10% 时选择编码表示。
  return Buffer.byteLength(JSON.stringify(compact))<Buffer.byteLength(JSON.stringify(receipt))*0.9 ? compact : receipt;
}
