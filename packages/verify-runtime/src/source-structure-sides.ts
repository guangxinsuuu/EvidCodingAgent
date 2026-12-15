import type {Json,Material} from "./types.js";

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
