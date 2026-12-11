import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {importScopedRepairBundle,reuseFrozenRepairRepository,type RepairGitIdentity} from "./repair-candidate.js";
import {saasFollowUpTicket,verifyFollowUpCustody} from "./repair-follow-up-custody.js";
import {verifySaasRepairCustody} from "./repair-saas-custody.js";
import {verifyGitHubRepairCustody} from "./github-repair-custody.js";

const registration=new URL("../../../config/external-products.v1.json",import.meta.url);
const fileInScope="src/genai_support/integrations/persistence.py";
const maxTicket=65536;
interface RecheckTicket {
  classification:string;
  subject_digest:string;
  subject:{
    attempt_id:string;dispatch_id:string;reviewed_object_digest:string;
    github_origin?:unknown;
    source:{comparison_baseline:RepairGitIdentity;repair_input:RepairGitIdentity;candidate:RepairGitIdentity;candidate_digest:string};
  };
}

/**
 * 复验票 → 原 PG 批准与派发 → 原封存 Bundle → 产品构建输入。早期票据引用裸仓库，
 * 也从相同封存包生成新的空工作树。重复调用复用稳定路径，原票不需要迁移。
 * 结果供 product.py build / prepare-native 使用，业务执行和发布仍要求各自的授权。
 */
export async function prepareSaasRepairProductSource(ticketPath:string) {
  const filename=path.resolve(ticketPath),folder=path.dirname(filename);
  const bytes=await readPhasePrivateFile(filename,maxTicket);
  const {classification,subject,subject_digest}:RecheckTicket=JSON.parse(bytes.toString("utf8"));
  const verify=subject.github_origin!==undefined?verifyGitHubRepairCustody:
    classification===saasFollowUpTicket?verifyFollowUpCustody:verifySaasRepairCustody;
  const custody=await verify(filename);
  if(custody.subject_digest!==subject_digest||path.basename(folder)!==subject.attempt_id||
    !(await readPhasePrivateFile(filename,maxTicket)).equals(bytes))
    throw new Error("REPAIR_SAAS_PRODUCT_TICKET_CHANGED");

  // 这里填本地产品装配所需的 origin。C1 字节仍完全来自通过原派发核验的 Bundle。
  const profiles=JSON.parse(await readFile(registration,"utf8")).products as {id:string;repository_url:string}[];
  const matches=profiles.filter(profile=>profile.id==="evid-support");
  if(matches.length!==1||typeof matches[0]!.repository_url!=="string")
    throw new Error("REPAIR_SAAS_PRODUCT_REGISTRATION_REQUIRED");
  const productOrigin=matches[0]!.repository_url;
  const {source,attempt_id,dispatch_id,reviewed_object_digest}=subject;
  const root=path.join(folder,"independent-build-source");
  const saved=path.join(root,".recheck-candidate-"+subject_digest,"objects");
  const fresh=await importScopedRepairBundle(root,folder,{status:"CANDIDATE_PROPOSED",candidate_commit:source.candidate.commit,
    candidate_tree:source.candidate.tree,candidate_digest:source.candidate_digest},{attempt_id,dispatch_id,reviewed_object_digest},
    {baseline:source.comparison_baseline,parent:source.repair_input,allowedPaths:[fileInScope],productOrigin});
  await reuseFrozenRepairRepository(saved,fresh,productOrigin);
  if(!(await readPhasePrivateFile(filename,maxTicket)).equals(bytes))throw new Error("REPAIR_SAAS_PRODUCT_TICKET_CHANGED");
  return {status:"REPAIR_SAAS_PRODUCT_SOURCE_READY",subject_digest,source_ticket_sha256:createHash("sha256").update(bytes).digest("hex"),
    repository:saved,baseline:source.comparison_baseline,repair_input:source.repair_input,candidate:source.candidate,
    execution_authorized:false,release_authorized:false};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const run=async()=>{
    if(process.argv.length!==4||process.argv[2]!=="--ticket")throw new Error("REPAIR_SAAS_PRODUCT_SOURCE_USAGE");
    const result=await prepareSaasRepairProductSource(process.argv[3]!);
    process.stdout.write(JSON.stringify(result)+"\n");
  };
  void run().catch(error=>{
    const code=error instanceof Error&&/^REPAIR_[A-Z0-9_]+$/.test(error.message)?error.message:"REPAIR_SAAS_PRODUCT_SOURCE_UNAVAILABLE";
    process.stderr.write(JSON.stringify({status:"REPAIR_SAAS_PRODUCT_SOURCE_NOT_READY",code})+"\n");process.exitCode=1;
  });
}
