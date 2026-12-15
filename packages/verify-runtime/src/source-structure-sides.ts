import type {Json,Material,RunState} from "./types.js";

/** 选择实验和导航调用者共用同一读取条件。多页回执可合并，缺页及错版本回执不可补齐来源。 */
export function completeStructureRead(material:Material,receipts:RunState["read_receipts"]):boolean {
  const total=material.content.split("\n").length;
  let through=0;
  const bound=receipts.filter(r=>r.status==="COMPLETED"&&r.material_ref===material.material_ref&&
    r.source_sha256===material.sha256&&r.git_commit===material.git_commit&&Number.isSafeInteger(r.start_line)&&
    Number.isSafeInteger(r.end_line)&&Number(r.start_line)>=1&&Number(r.start_line)<=Number(r.end_line)&&Number(r.end_line)<=total);
  for(const receipt of bound.sort((a,b)=>Number(a.start_line)-Number(b.start_line))) {
    if(Number(receipt.start_line)>through+1)break;
    through=Math.max(through,Number(receipt.end_line));
  }
  return through===total;
}

/** 装配器用 1 基闭区间表示两侧相同的语法行。展开后才能分别追踪 B、C 的源码坐标。 */
export function comparedSource(structure:Material) {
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
    return {header:rows[0]!,base,head,baseMarker:rows[baseline]!,headMarker:rows[candidate]!};
  } catch {return;}
}
