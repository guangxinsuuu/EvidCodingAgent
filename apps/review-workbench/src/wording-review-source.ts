import {dirname,resolve} from "node:path";
import {canonical,digest} from "./store.js";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {ReviewError} from "./types.js";

const hash=/^[a-f0-9]{64}$/;
const git=/^[a-f0-9]{40}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const party=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
const valid=(value:unknown,pattern:RegExp):value is string=>typeof value==="string"&&pattern.test(value);
const text=(value:unknown,limit:number):value is string=>typeof value==="string"&&value.trim().length>0&&Buffer.byteLength(value)<=limit;
function check(condition:unknown,code:string,status=409):asserts condition{if(!condition)throw new ReviewError(code,status);}

/** 私有归档 → 包的完整摘要 → 两侧文本与原 QA 引用。对浏览器只投影审查需要的材料。 */
function wordingPacket(value:unknown,expected:string) {
  check(object(value),"WORDING_PACKET_INVALID");
  const {packet_digest:packetDigest,...body}=value;
  const {run_id,permit_id,paired_evidence_digest,case:caseLabel,stage,qa_review_item,originals,reference_rule,review_questions}=body;
  check(packetDigest===expected&&digest(canonical(body))===expected&&body.schema_version===1&&
    body.kind==="SCOPED_SAAS_WORDING_REVIEW_PACKET"&&body.semantic_verdict==="AWAITING_INDEPENDENT_REVIEW"&&
    body.release_authorized===false&&Array.isArray(body.current_candidate_coverage)&&body.current_candidate_coverage.length===0&&
    valid(run_id,uuid)&&valid(permit_id,uuid)&&valid(paired_evidence_digest,hash)&&valid(caseLabel,/^[a-z][a-z0-9_]{1,60}$/)&&
    (stage==="initial"||stage==="after_seal")&&valid(qa_review_item,/^[A-Z_0-9]{1,100}$/)&&
    object(originals)&&object(reference_rule)&&Array.isArray(review_questions)&&
    review_questions.length>=1&&review_questions.length<=8&&review_questions.every(question=>text(question,1024)),
    "WORDING_PACKET_SCOPE_MISMATCH");
  const rule=reference_rule;
  check(rule.material_ref==="rule:R5"&&rule.applicability==="INDEPENDENT_REVIEW_REQUIRED"&&
    text(rule.knowledge_revision,160)&&valid(rule.document_sha256,hash)&&text(rule.excerpt,8192)&&
    digest(rule.excerpt)===rule.excerpt_sha256,"WORDING_PACKET_RULE_MISMATCH");
  const compared=originals;
  function side(name:"baseline"|"candidate"){
    const original=compared[name];
    check(object(original),"WORDING_PACKET_ORIGINAL_INVALID");
    const {candidate_sha,independent_qa,source,structured_facts,model_and_stored_draft,delivered_private_note}=original;
    check(valid(candidate_sha,git)&&valid(independent_qa,party)&&object(source)&&object(structured_facts)&&
      text(model_and_stored_draft,16384)&&text(delivered_private_note,16384)&&
      source.provider_text_equals_stored===true&&source.stored_text_in_private_note===true&&
      Array.isArray(source.gaps)&&source.gaps.length===0&&Array.isArray(source.qa_review_items)&&
      (name==="baseline"||source.qa_review_items.includes(qa_review_item))&&
      digest(model_and_stored_draft)===source.provider_draft_sha256&&source.provider_draft_sha256===source.stored_draft_sha256&&
      digest(delivered_private_note)===source.delivered_note_sha256&&delivered_private_note.includes(model_and_stored_draft),
      "WORDING_PACKET_ORIGINAL_MISMATCH");
    return {candidate_sha,independent_qa,structured_facts,model_and_stored_draft,delivered_private_note};
  }
  const baseline=side("baseline"),candidate=side("candidate");
  check(baseline.candidate_sha!==candidate.candidate_sha,"WORDING_PACKET_CANDIDATE_MISMATCH");
  return {packet_digest:expected,run_id,permit_id,paired_evidence_digest,case:caseLabel,stage,qa_review_item,
    baseline,candidate,reference_rule:{material_ref:rule.material_ref,edition:rule.knowledge_revision,excerpt:rule.excerpt,
      excerpt_sha256:String(rule.excerpt_sha256)},review_questions:review_questions as string[]};
}

type WordingPacket=ReturnType<typeof wordingPacket>;
export interface LocalWordingReviewSource {
  tenant_id:string;reviewer_actor_id:string;packet_digest:string;
  readCurrent():Promise<WordingPacket>;
}

/** 安装者显式给出本机 QA 和可信归档。登录者不能上传归档或选择文件路径。 */
export async function loadLocalWordingReviewSource(filename:string):Promise<LocalWordingReviewSource>{
  const configFile=resolve(filename),raw=await readPhasePrivateFile(configFile,16384);
  const value:unknown=JSON.parse(raw.toString("utf8"));
  const fields=["schema_version","tenant_id","reviewer_actor_id","packet_file","packet_digest"];
  check(object(value)&&Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key))&&
    value.schema_version===1&&valid(value.tenant_id,party)&&valid(value.reviewer_actor_id,party)&&
    text(value.packet_file,1024)&&valid(value.packet_digest,hash),"WORDING_REVIEW_CONFIG_INVALID",400);
  const file=resolve(dirname(configFile),value.packet_file);
  const {tenant_id,reviewer_actor_id,packet_digest}=value;
  return {tenant_id,reviewer_actor_id,packet_digest,async readCurrent(){
    // 每次读取同一份私有注册。当前配置更改、原件下线或摘要变化都会关闭新决定。
    try {
      check((await readPhasePrivateFile(configFile,16384)).equals(raw),"WORDING_REVIEW_INSTALLATION_CHANGED");
      const bytes=await readPhasePrivateFile(file,131_072);
      return wordingPacket(JSON.parse(bytes.toString("utf8")),packet_digest);
    } catch(error) {
      if(error instanceof ReviewError)throw error;
      throw new ReviewError("WORDING_REVIEW_SOURCE_UNAVAILABLE",503);
    }
  }};
}
