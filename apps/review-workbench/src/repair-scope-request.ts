export const checkedScopeRepairAdapter="codex-local-stdio.v6";
export const checkedScopeRepairContext="VERSIONED_OBSERVED_CONTRACT_V2";
export const anchoredScopeRepairAdapter="codex-local-stdio.v7";
export const anchoredScopeRepairContext="VERSIONED_OBSERVED_CONTRACT_V3";
export const referenceScopeRepairAdapter="codex-local-stdio.v8";
export const referenceScopeRepairContext="VERSIONED_OBSERVED_CONTRACT_V4";
export const coordinateScopeRepairAdapter="codex-local-stdio.v9";
export const coordinateScopeRepairContext="VERSIONED_OBSERVED_CONTRACT_V5";
export const comparisonScopeRepairAdapter="codex-local-stdio.v10";
export const comparisonScopeRepairContext="VERSIONED_OBSERVED_CONTRACT_V6";
export const followUpComparisonRepairAdapter="codex-local-stdio.v11";
export const followUpComparisonRepairContext="VERSIONED_FOLLOWUP_COMPARISON_V1";
export const followUpRestoreRepairAdapter="codex-local-stdio.v12";
export const followUpRestoreRepairContext="VERSIONED_FOLLOWUP_BASELINE_RESTORE_V1";
export const usesCheckedScopeAdapter=(adapter?:string)=>adapter===checkedScopeRepairAdapter||adapter===anchoredScopeRepairAdapter||
  adapter===referenceScopeRepairAdapter||adapter===coordinateScopeRepairAdapter||adapter===comparisonScopeRepairAdapter;
export const usesCheckedScopeContext=(context?:string)=>context===checkedScopeRepairContext||context===anchoredScopeRepairContext||
  context===referenceScopeRepairContext||context===coordinateScopeRepairContext||context===comparisonScopeRepairContext;
export const repairScopeKinds=["READ_SOURCE","WRITE_SOURCE","BUSINESS_EVIDENCE"] as const;
export const repairEvidenceRefPattern="^(rule|observation|contract):[A-Za-z0-9_.:-]{1,160}$";
export const repairSourceRefPattern="^[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$";
const evidenceRef=new RegExp(repairEvidenceRefPattern),sourceRef=new RegExp(repairSourceRefPattern);

export interface RepairScopeRequest {kind:typeof repairScopeKinds[number];ref:string}

/** 模型只提出缺项标识。该标识用于人员审查，不作为系统文件路径或 tool 参数。 */
export function isRepairScopeRequest(value:unknown):value is RepairScopeRequest {
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==2||
    !Object.hasOwn(value,"kind")||!Object.hasOwn(value,"ref"))return false;
  const {kind,ref}=value as Record<string,unknown>;
  if(typeof ref!=="string"||ref.length>240)return false;
  if(kind==="BUSINESS_EVIDENCE")return evidenceRef.test(ref);
  return (kind==="READ_SOURCE"||kind==="WRITE_SOURCE")&&sourceRef.test(ref);
}
