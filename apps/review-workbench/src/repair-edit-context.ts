import {createHash} from "node:crypto";
import type {CodingInput} from "./repair-worker.js";

type Anchor={path:string;line:number;before:string};
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
const hunk=/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const maxAnchors=16;

/**
 * 从获批 B→C0 Git diff 定位候选行，逐字对照同一提交中的原件。
 * 给编码器可直接引用的 before 文本，减少已经取得的行又被当成缺项。输出仍由宿主重新校验。
 * 缺失、仅删除、重复锚点和超限内容由完整获批源码处理。
 */
function locateRepairEditAnchors(input:Pick<CodingInput,"files"|"comparison">,maxAnchorBytes:number,requireUniqueText:boolean):Anchor[]{
  const anchors:Anchor[]=[];
  for(const file of input.files){
    const changes=input.comparison?.files.filter(row=>row.path===file.path);
    if(changes?.length!==1||sha(file.source)!==file.sha256)continue;
    const change=changes[0]!;
    const diff=change.unified_diff;
    if(change.status!=="COMPLETE"||!diff||sha(diff)!==change.diff_sha256)continue;
    const candidate=file.source.split("\n"),matched:Anchor[]=[];
    let line=0,valid=true;
    for(const text of diff.split("\n")){
      const header=hunk.exec(text);
      if(header){line=Number(header[1]);continue;}
      if(!line||![" ","+"].includes(text[0]??""))continue;
      const current=candidate[line-1];
      if(current!==text.slice(1)){valid=false;break;}
      if(text.startsWith("+")&&current.trim().length){
        const before=current+(line<candidate.length?"\n":"");
        const at=file.source.indexOf(before);
        if(Buffer.byteLength(before)<=maxAnchorBytes&&(!requireUniqueText||file.source.indexOf(before,at+1)<0))
          matched.push({path:file.path,line,before});
      }
      line++;
    }
    if(valid)anchors.push(...matched.slice(0,maxAnchors-anchors.length));
    if(anchors.length===maxAnchors)break;
  }
  return anchors;
}

/** 旧的文本替换协议必须在整份文件中找到唯一原文。 */
export function projectRepairEditAnchors(input:Pick<CodingInput,"files"|"comparison">,maxAnchorBytes=512):Anchor[]{
  return locateRepairEditAnchors(input,maxAnchorBytes,true);
}

/** 原文本保留给宿主，只要求模型引用唯一坐标。摘要固定在已批准的文件字节和候选位置上。 */
export function projectRepairEditReferences(input:Pick<CodingInput,"files"|"comparison">) {
  return projectRepairEditAnchors(input,2048).map(anchor=>({...anchor,
    anchor_ref:"edit-anchor:"+sha(JSON.stringify([anchor.path,anchor.line,anchor.before,
      input.files.find(file=>file.path===anchor.path)!.sha256])).slice(0,32)}));
}

export type RepairEditReference=ReturnType<typeof projectRepairEditReferences>[number];

/** v9 绑定 Git 提交、批准原件和候选行。相同原文出现在两个位置时，引用仍唯一。 */
export function projectRepairEditCoordinates(input:Pick<CodingInput,"files"|"comparison">):RepairEditReference[] {
  const comparison=input.comparison;
  if(!comparison)return [];
  const anchors=locateRepairEditAnchors(input,2048,false).map(anchor=>({...anchor,
    anchor_ref:"edit-coordinate:"+sha(JSON.stringify([comparison.baseline_commit,comparison.repair_input_commit,anchor.path,
      anchor.line,anchor.before,input.files.find(file=>file.path===anchor.path)!.sha256,
      comparison.files.find(row=>row.path===anchor.path)!.diff_sha256])).slice(0,32)}));
  return new Set(anchors.map(anchor=>anchor.anchor_ref)).size===anchors.length?anchors:[];
}
