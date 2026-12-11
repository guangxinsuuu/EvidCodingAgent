import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {chmod,lstat,mkdir,mkdtemp,realpath,rename,rm} from "node:fs/promises";
import {promisify} from "node:util";
import path from "node:path";
import {digest} from "@egap/verify-runtime/review-inputs";
import {phasePrivateDirectory,publishPrivateOnce} from "./phase-result-launch-store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import type {RepairAttemptResult,RepairReviewObject} from "./repair-approvals.js";

const execute=promisify(execFile);
const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const gitId=/^[a-f0-9]{40}$/;
const maxSource=512*1024,maxBundle=64*1024*1024,maxComparisonFile=16*1024;
const strictText=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const exportBranch="refs/heads/egap-repair-candidate";

function requireThat(ok:unknown,code:string):asserts ok {if(!ok)throw new Error(code);}
function record(value:unknown):value is Record<string,unknown> {
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function exact(value:Record<string,unknown>,keys:string[]):boolean {
  return Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
async function git(directory:string,args:string[],options:{index?:string;input?:Buffer;date?:string}={}):Promise<Buffer> {
  const command=["--no-replace-objects","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
    "-c","core.quotePath=false","-c","protocol.allow=never",...args];
  const env={PATH:"/usr/bin:/bin",LANG:"C.UTF-8",GIT_TERMINAL_PROMPT:"0",GIT_CONFIG_NOSYSTEM:"1",
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_NO_REPLACE_OBJECTS:"1",GIT_NO_LAZY_FETCH:"1",
    GIT_AUTHOR_NAME:"EGAP Repair Collector",GIT_AUTHOR_EMAIL:"collector@egap.local",
    GIT_COMMITTER_NAME:"EGAP Repair Collector",GIT_COMMITTER_EMAIL:"collector@egap.local",
    ...(options.index?{GIT_INDEX_FILE:options.index}:{}),
    ...(options.date?{GIT_AUTHOR_DATE:options.date,GIT_COMMITTER_DATE:options.date}:{})};
  const run=execute("/usr/bin/git",command,{cwd:directory,env,encoding:"buffer",timeout:25_000,maxBuffer:2*1024*1024});
  run.child.stdin?.on("error",()=>{/* Git 退出后由 execFile 保存失败语义。 */});
  run.child.stdin?.end(options.input);
  try {return (await run).stdout;}
  catch {throw new Error("REPAIR_GIT_OPERATION_FAILED");}
}
const gitText=async(directory:string,args:string[],options?:Parameters<typeof git>[2])=>
  strictText.decode(await git(directory,args,options)).trimEnd();

interface ApprovedFile {path:string;sha256:string;source:string;mode:"100644"|"100755"}
export interface RepairWorkspace {
  objects:string;directory:string;baseline:string;parent:string;parent_tree:string;files:ApprovedFile[];
}
export interface ApprovedComparisonDelta {
  path:string;status:"COMPLETE"|"EXCEEDS_CONTEXT"|"UNREADABLE_ENCODING";
  diff_sha256:string;unified_diff:string|null;
}
export interface RepairEdits {
  outcome:"PROPOSE_CHANGES"|"NO_CHANGE"|"SCOPE_CHANGE";
  reason:string;
  edits:{path:string;content:string}[];
}
type CandidateProposal=Extract<RepairAttemptResult,{status:"CANDIDATE_PROPOSED"}>;
interface CandidateBinding {attempt_id:string;dispatch_id:string;reviewed_object_digest:string}
/**
 * 修复从批准的输入候选开始。在受信临时区只导入基线与当前候选的 Git 对象，永不 checkout
 * 候选代码或运行 Git hooks。编码器收的是逐文件已核验的内容，看不到对象区和历史。
 */
export async function prepareRepairWorkspace(directory:string,sourceCheckout:string,review:RepairReviewObject):Promise<RepairWorkspace> {
  const root=await realpath(sourceCheckout);
  requireThat(path.isAbsolute(sourceCheckout)&&root===sourceCheckout,"REPAIR_SOURCE_REPOSITORY_INVALID");
  const {baseline,candidate}=review.brief.source;
  requireThat([baseline.commit,baseline.tree,candidate.commit,candidate.tree].every(item=>gitId.test(item))&&
    baseline.commit!==candidate.commit,"REPAIR_SOURCE_COMMIT_INVALID");
  await phasePrivateDirectory(directory);
  const objects=path.join(directory,"objects");
  await mkdir(objects,{mode:0o700});
  await git(objects,["init","--bare","--quiet","--template=","--object-format=sha1"]);
  await git(objects,["-c","protocol.file.allow=always","fetch","--quiet","--no-tags","--no-auto-maintenance",
    "--no-recurse-submodules","--no-write-fetch-head","--",root,baseline.commit,candidate.commit]);
  for(const side of [baseline,candidate]) {
    requireThat(await gitText(objects,["cat-file","-t",side.commit])==="commit"&&
      await gitText(objects,["rev-parse",side.commit+"^{tree}"])===side.tree,"REPAIR_SOURCE_TREE_CONFLICT");
  }
  await git(objects,["merge-base","--is-ancestor",baseline.commit,candidate.commit]);

  const files:ApprovedFile[]=[];
  const folded=new Set<string>();
  for(const name of review.allowed_paths) {
    requireThat(/^[A-Za-z0-9_./-]{1,512}$/.test(name)&&name.split("/").every(part=>part&&!part.startsWith("."))&&
      !folded.has(name.toLowerCase()),"REPAIR_SOURCE_PATH_INVALID");
    folded.add(name.toLowerCase());
    const result=strictText.decode(await git(objects,["ls-tree","-z",candidate.commit,"--",name]));
    const [entry,separator]=result.split("\0");
    const match=/^(100644|100755) blob ([a-f0-9]{40})\t([^\n\r\t]+)$/.exec(entry??"");
    requireThat(match&&separator===""&&result.split("\0").length===2&&match[3]===name,"REPAIR_SOURCE_REGULAR_FILE_REQUIRED");
    const bytes=await git(objects,["cat-file","blob",match[2]!]);
    const original=review.brief.proposed_source_paths.find(file=>file.path===name);
    requireThat(bytes.length<=maxSource&&original?.candidate_sha256===sha(bytes)&&!bytes.includes(0),"REPAIR_SOURCE_BYTES_CONFLICT");
    files.push({path:name,sha256:original.candidate_sha256,source:strictText.decode(bytes),mode:match[1] as ApprovedFile["mode"]});
  }
  requireThat(files.length>0&&files.reduce((sum,file)=>sum+Buffer.byteLength(file.source),0)<=maxSource,
    "REPAIR_SOURCE_INPUT_LIMIT");
  return {objects,directory,baseline:baseline.commit,parent:candidate.commit,parent_tree:candidate.tree,files};
}

/**
 * 原候选及稳定基线均已导入受信 Git 对象库。只读取与写授权相同的文件路径，
 * 标明比较方向，供编码器理解变更影响。过大或无法按 UTF-8 阅读的差异只传全量摘要和缺项。
 */
export async function readApprovedComparison(workspace:RepairWorkspace):Promise<ApprovedComparisonDelta[]> {
  const deltas:ApprovedComparisonDelta[]=[];
  for(const file of workspace.files) {
    const beforeAfter=await git(workspace.objects,["diff","--no-color","--no-ext-diff","--no-textconv","--no-renames","--unified=3",
      workspace.baseline,workspace.parent,"--",file.path]);
    let unified_diff:string|null=null,status:ApprovedComparisonDelta["status"]="EXCEEDS_CONTEXT";
    if(beforeAfter.length<=maxComparisonFile) {
      try {unified_diff=strictText.decode(beforeAfter);status="COMPLETE";}
      catch {status="UNREADABLE_ENCODING";}
    }
    deltas.push({path:file.path,status,diff_sha256:sha(beforeAfter),unified_diff});
  }
  return deltas;
}

/** 编码器的文本只是提案。路径必须恰好命中获批文件，不允许新文件、删除、重复或任意命令。 */
export function validateRepairEdits(input:unknown,workspace:RepairWorkspace):RepairEdits {
  requireThat(record(input)&&exact(input,["outcome","reason","edits"])&&
    typeof input.outcome==="string"&&["PROPOSE_CHANGES","NO_CHANGE","SCOPE_CHANGE"].includes(input.outcome)&&
    typeof input.reason==="string"&&input.reason.trim().length>0&&input.reason.length<=2500&&
    Array.isArray(input.edits)&&input.edits.length<=workspace.files.length,"REPAIR_PROPOSAL_INVALID");
  const proposed=input.outcome==="PROPOSE_CHANGES";
  requireThat(proposed===(input.edits.length>0),"REPAIR_PROPOSAL_OUTCOME_MISMATCH");
  const seen=new Set<string>();
  let size=0;
  for(const edit of input.edits) {
    requireThat(record(edit)&&exact(edit,["path","content"])&&typeof edit.path==="string"&&typeof edit.content==="string"&&
      Buffer.from(edit.content).toString("utf8")===edit.content&&!edit.content.includes("\0")&&edit.content.trim().length>0,
      "REPAIR_PROPOSAL_FILE_INVALID");
    requireThat(!seen.has(edit.path)&&workspace.files.some(file=>file.path===edit.path),"REPAIR_PROPOSAL_SCOPE_EXCEEDED");
    seen.add(edit.path);
    size+=Buffer.byteLength(edit.content);
  }
  requireThat(size<=maxSource,"REPAIR_PROPOSAL_TOO_LARGE");
  return input as unknown as RepairEdits;
}

/**
 * 可信收集器在新 index 内只替换批准的现有 blob，保留 mode；文件内容从未被执行。
 * 枚举真实 Git delta、复核单一父提交 C0 后才封存对象包。这个身份供独立复验使用。
 */
export async function freezeRepairCandidate(workspace:RepairWorkspace,input:unknown,
  binding:{attempt_id:string;dispatch_id:string;reviewed_object_digest:string},outputRoot:string,date:string) {
  const proposal=validateRepairEdits(input,workspace);
  if(proposal.outcome!=="PROPOSE_CHANGES")return {status:proposal.outcome==="NO_CHANGE"?"NO_CHANGE_PROPOSED":"SCOPE_CHANGE_REQUEST"} as const;
  const edits=proposal.edits.filter(edit=>workspace.files.find(file=>file.path===edit.path)!.sha256!==sha(Buffer.from(edit.content)));
  if(!edits.length)return {status:"NO_CHANGE_PROPOSED"} as const;
  const index=path.join(workspace.directory,"repair.index");
  await git(workspace.objects,["read-tree",workspace.parent],{index});
  const changed=[];
  for(const edit of edits) {
    const approved=workspace.files.find(file=>file.path===edit.path)!;
    const bytes=Buffer.from(edit.content);
    const object=await gitText(workspace.objects,["hash-object","-t","blob","-w","--stdin"],{input:bytes});
    requireThat(gitId.test(object),"REPAIR_BLOB_INVALID");
    await git(workspace.objects,["update-index","--cacheinfo",approved.mode,object,approved.path],{index});
    changed.push({path:approved.path,mode:approved.mode,before_sha256:approved.sha256,after_sha256:sha(bytes),blob:object});
  }
  changed.sort((left,right)=>left.path.localeCompare(right.path));
  const tree=await gitText(workspace.objects,["write-tree"],{index});
  requireThat(gitId.test(tree)&&tree!==workspace.parent_tree,"REPAIR_CANDIDATE_TREE_INVALID");
  const commit=await gitText(workspace.objects,["-c","commit.gpgSign=false","commit-tree",tree,"-p",workspace.parent,
    "-m","EGAP scoped repair candidate"],{date});
  requireThat(gitId.test(commit)&&await gitText(workspace.objects,["rev-list","--parents","-n","1",commit])===commit+" "+workspace.parent,
    "REPAIR_CANDIDATE_PARENT_INVALID");
  const names=await delta(workspace.objects,workspace.parent,commit);
  requireThat(names.length===changed.length*2,"REPAIR_CANDIDATE_DIFF_SIZE_CONFLICT");
  for(let i=0;i<names.length;i+=2) {
    const item=changed.find(file=>file.path===names[i+1]);
    requireThat(names[i]==="M"&&item&&await gitText(workspace.objects,["ls-tree",commit,"--",item.path])===
      `${item.mode} blob ${item.blob}\t${item.path}`,"REPAIR_CANDIDATE_SCOPE_CONFLICT");
  }
  // Bundle 交给另一个进程时可以直接 clone。只导出临时对象库里的专用分支与它的 HEAD。
  await git(workspace.objects,["update-ref",exportBranch,commit]);
  await git(workspace.objects,["symbolic-ref","HEAD",exportBranch]);
  const bundlePath=path.join(workspace.directory,"candidate.bundle");
  await git(workspace.objects,["bundle","create",bundlePath,exportBranch,"HEAD"]);
  await chmod(bundlePath,0o600);
  const bundle=await readPhasePrivateFile(bundlePath,maxBundle);
  const body={schema_version:1,kind:"SEALED_REPAIR_CANDIDATE",...binding,
    comparison_baseline:workspace.baseline,repair_input:workspace.parent,repair_input_tree:workspace.parent_tree,
    candidate_commit:commit,candidate_tree:tree,candidate_ref:exportBranch,changed,bundle_sha256:sha(bundle),
    independent_reverification_required:true,business_verified:false,release_authorized:false};
  const fingerprint=digest(body);
  const directory=path.join(outputRoot,fingerprint);
  const objectFile=path.join(directory,"candidate.bundle"),manifest=path.join(directory,"candidate.private.json");
  const bytes=Buffer.from(JSON.stringify({...body,candidate_digest:fingerprint},null,2)+"\n");
  await publishPrivateOnce(objectFile,bundle);
  await publishPrivateOnce(manifest,bytes);
  requireThat((await readPhasePrivateFile(objectFile,maxBundle)).equals(bundle)&&
    (await readPhasePrivateFile(manifest,512*1024)).equals(bytes),"REPAIR_FROZEN_ARTIFACT_CONFLICT");
  return {status:"CANDIDATE_PROPOSED",candidate_digest:fingerprint,candidate_commit:commit,candidate_tree:tree} as const;
}

/** 原子封存文件用于故障恢复及独立复验。账本身份和实际字节缺一不可。 */
export async function readSealedRepairCandidate(attemptFolder:string,result:CandidateProposal,binding:CandidateBinding) {
  const fingerprint=result.candidate_digest;
  requireThat(/^[a-f0-9]{64}$/.test(fingerprint),"REPAIR_SEALED_CANDIDATE_CONFLICT");
  const directory=path.join(attemptFolder,fingerprint);
  const value:unknown=JSON.parse(strictText.decode(await readPhasePrivateFile(path.join(directory,"candidate.private.json"),maxSource)));
  requireThat(record(value),"REPAIR_SEALED_CANDIDATE_CONFLICT");
  const {candidate_digest,...manifest}=value;
  const bundle=await readPhasePrivateFile(path.join(directory,"candidate.bundle"),maxBundle);
  requireThat(candidate_digest===fingerprint&&digest(manifest)===candidate_digest&&manifest.schema_version===1&&
    manifest.kind==="SEALED_REPAIR_CANDIDATE"&&manifest.attempt_id===binding.attempt_id&&manifest.dispatch_id===binding.dispatch_id&&
    manifest.reviewed_object_digest===binding.reviewed_object_digest&&manifest.candidate_commit===result.candidate_commit&&
    manifest.candidate_tree===result.candidate_tree&&manifest.candidate_ref===exportBranch&&manifest.bundle_sha256===sha(bundle)&&
    manifest.independent_reverification_required===true&&manifest.business_verified===false&&manifest.release_authorized===false,
    "REPAIR_SEALED_CANDIDATE_CONFLICT");
  return {manifest,bundle};
}

async function delta(repository:string,from:string,to:string) {
  return strictText.decode(await git(repository,["diff-tree","-r","--no-commit-id","--no-renames","--name-status","-z",from,to]))
    .split("\0").slice(0,-1);
}

export interface RepairGitIdentity {commit:string;tree:string}
interface SealedImportScope {
  baseline:RepairGitIdentity;parent:RepairGitIdentity;allowedPaths:readonly string[];
  proposedFiles?:RepairReviewObject["brief"]["proposed_source_paths"];
  productOrigin?:string;
}

/**
 * prepareLocalRepairRecheck 从原派发的封存 Bundle 导入 B、C0、C1，重核 Git 树和批准改动。
 * 客服 R6 的 product.py build_context 需要独立仓库根，并从指定 commit 读取 blob。
 * 因此 R6 对象库带空工作树和批准材料中的产品地址，整个导入过程不检出候选文件。
 * 回退到原 Git 树时，B→C1 可以没有源码差异，C0→C1 仍保留本次修复线索。
 * 返回的库供可信复验装配使用，调用方负责临时目录的生命周期。
 */
export async function importRepairCandidate(recheckRoot:string,artifactFolder:string,review:RepairReviewObject,
  result:CandidateProposal,binding:CandidateBinding) {
  const {baseline,candidate:parent,product_id,repository}=review.brief.source;
  const protocol=review.brief.recheck.source_result_protocol;
  const saasR6=protocol==="saas-reevaluation-admission-v1"||protocol==="saas-post-reevaluation-replay-v1";
  if(saasR6)requireThat(product_id==="evid-support"&&review.brief.finding.requirement_ref==="R6","REPAIR_RECHECK_PRODUCT_SOURCE_CONFLICT");
  return importScopedRepairBundle(recheckRoot,artifactFolder,result,binding,{baseline,parent,allowedPaths:review.allowed_paths,
    proposedFiles:review.brief.proposed_source_paths,...(saasR6?{productOrigin:repository}:{})});
}

/**
 * 两个受信调用方先核对各自的批准或原派发，再交出准确 Git 身份和已授权路径。
 * 老票的 C0 按已核对的树读取原 blob。新导入另外比较批准对象中记录的文件摘要。
 */
export async function importScopedRepairBundle(recheckRoot:string,artifactFolder:string,result:CandidateProposal,
  binding:CandidateBinding,{baseline,parent,allowedPaths,proposedFiles,productOrigin}:SealedImportScope) {
  const {manifest,bundle}=await readSealedRepairCandidate(artifactFolder,result,binding);
  if(productOrigin!==undefined)requireThat(/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}\.git$/.test(productOrigin),
    "REPAIR_RECHECK_PRODUCT_SOURCE_CONFLICT");
  const commit=result.candidate_commit;
  requireThat(manifest.comparison_baseline===baseline.commit&&manifest.repair_input===parent.commit&&
    manifest.repair_input_tree===parent.tree&&Array.isArray(manifest.changed)&&manifest.changed.length>=1&&
    manifest.changed.length<=allowedPaths.length,"REPAIR_RECHECK_SOURCE_BINDING_CONFLICT");
  await phasePrivateDirectory(recheckRoot);
  const directory=await mkdtemp(path.join(recheckRoot,".recheck-candidate-"));
  try {
    const objects=path.join(directory,"objects");
    const file=path.join(directory,"sealed.bundle");
    await mkdir(objects,{mode:0o700});
    await publishPrivateOnce(file,bundle);
    await git(objects,["init","--quiet","--template=","--object-format=sha1",...(productOrigin?[]:["--bare"])]);
    const refs=(await gitText(objects,["bundle","list-heads",file])).split("\n").sort();
    requireThat(refs.length===2&&refs[0]===commit+" HEAD"&&refs[1]===commit+" "+exportBranch,
      "REPAIR_RECHECK_BUNDLE_REFS_CONFLICT");
    await git(objects,["-c","protocol.file.allow=always","fetch","--quiet","--no-tags","--no-auto-maintenance",
      "--no-recurse-submodules","--no-write-fetch-head","--",file,exportBranch+":"+exportBranch]);
    await git(objects,["symbolic-ref","HEAD",exportBranch]);
    requireThat(await gitText(objects,["rev-list","--parents","-n","1","HEAD"])===commit+" "+parent.commit,
      "REPAIR_RECHECK_PARENT_CONFLICT");
    for(const identity of [baseline,parent,{commit,tree:result.candidate_tree}])
      requireThat(gitId.test(identity.commit)&&gitId.test(identity.tree)&&
        await gitText(objects,["rev-parse",identity.commit+"^{tree}"])===identity.tree,"REPAIR_RECHECK_TREE_CONFLICT");
    await git(objects,["merge-base","--is-ancestor",baseline.commit,parent.commit]);
    const repairDelta=await delta(objects,parent.commit,commit);
    const changedPaths:string[]=[];
    for (const change of manifest.changed) {
      requireThat(record(change)&&typeof change.path==="string"&&allowedPaths.includes(change.path)&&
        !changedPaths.includes(change.path)&&typeof change.blob==="string"&&gitId.test(change.blob)&&
        (change.mode==="100644"||change.mode==="100755"),"REPAIR_RECHECK_FILE_SCOPE_CONFLICT");
      const name=change.path;
      const entry=await gitText(objects,["ls-tree",commit,"--",name]);
      const previous=await gitText(objects,["ls-tree",parent.commit,"--",name]);
      const original=proposedFiles?.find(source=>source.path===name);
      requireThat(entry===`${change.mode} blob ${change.blob}\t${name}`&&
        previous.startsWith(change.mode+" blob ")&&(!proposedFiles||original?.candidate_sha256===change.before_sha256)&&
        sha(await git(objects,["cat-file","blob",parent.commit+":"+name]))===change.before_sha256&&
        sha(await git(objects,["cat-file","blob",change.blob]))===change.after_sha256,"REPAIR_RECHECK_BLOB_CONFLICT");
      requireThat(repairDelta.some((value,index)=>index%2===0&&value==="M"&&repairDelta[index+1]===name),
        "REPAIR_RECHECK_DELTA_CONFLICT");
      changedPaths.push(name);
    }
    requireThat(repairDelta.length===changedPaths.length*2,"REPAIR_RECHECK_DELTA_CONFLICT");
    // product.py 还会独立核对 origin 与产品登记。此处只登记本地来源，C1 的身份来自封存 Bundle。
    if(productOrigin)await git(objects,["config","--local","remote.origin.url",productOrigin]);
    const source={comparison_baseline:baseline,repair_input:parent,candidate:{commit,tree:result.candidate_tree},
      candidate_digest:result.candidate_digest,changed_paths:changedPaths.sort(),
      source_tree_matches_baseline:baseline.tree===result.candidate_tree};
    return {directory,repository:objects,source};
  } catch(error) {
    await rm(directory,{force:true,recursive:true});
    throw error;
  }
}

/**
 * prepare-recheck 的票据使用首个发布者的路径。重复调用先从原封存包重建临时副本，
 * 再核验票据选中的工作目录。仅容许恢复整个目录已丢失的情况，保留原票据和运行身份。
 */
export async function reuseFrozenRepairRepository(saved:unknown,fresh:Awaited<ReturnType<typeof importScopedRepairBundle>>,
  productOrigin?:string) {
  const errorCode="REPAIR_CODEX_RECHECK_TICKET_CONFLICT";
  if(saved===fresh.repository)return;
  try {
    requireThat(typeof saved==="string"&&path.basename(saved)==="objects"&&
      path.dirname(path.dirname(saved))===path.dirname(fresh.directory)&&
      /^\.recheck-candidate-[a-zA-Z0-9]+$/.test(path.basename(path.dirname(saved))),errorCode);
    const directory=path.dirname(saved);
    const existing=await lstat(directory).catch(error=>{
      if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      return null;
    });
    if(!existing) {
      // 换入整个已验证目录。并发恢复时首个完成者胜出，后续调用校验其对象库。
      await rename(fresh.directory,directory).catch(error=>{
        if(!["ENOTEMPTY","EEXIST"].includes((error as NodeJS.ErrnoException).code??""))throw error;
      });
    }
    requireThat(await realpath(saved)===saved,errorCode);
    const gitDirectory=await gitText(saved,["rev-parse","--absolute-git-dir"]);
    requireThat([saved,path.join(saved,".git")].includes(gitDirectory)&&await realpath(gitDirectory)===gitDirectory,errorCode);
    if(productOrigin)requireThat(gitDirectory===path.join(saved,".git")&&
      await gitText(saved,["config","--local","--get","remote.origin.url"])===productOrigin,errorCode);
    const identity=fresh.source;
    requireThat(await gitText(saved,["rev-parse","--verify","HEAD"])===identity.candidate.commit,errorCode);
    for(const revision of [identity.comparison_baseline,identity.repair_input,identity.candidate])
      requireThat(await gitText(saved,["rev-parse","--verify",revision.commit+"^{tree}"])===revision.tree,errorCode);
  } finally {
    await rm(fresh.directory,{recursive:true,force:true});
  }
}
