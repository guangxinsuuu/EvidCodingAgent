import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {mkdtemp,writeFile,chmod,symlink,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {RegisteredPhaseResults,createPhaseResultMcpServer,McpPhaseResultReader,readPhasePrivateFile,
  type PhaseResultGrant,type FreshPhaseResultPort} from "./phase-result-mcp.js";

const token="phase-result-test-private-token-".repeat(2);
const sha=(text:string)=>createHash("sha256").update(text).digest("hex");

/** 合成配对用于权限/协议测试；没有执行业务，也不能当作模型能力或候选 PASS。 */
function fixture() {
  const grant:PhaseResultGrant={review_run_id:randomUUID(),parent_run_id:randomUUID(),permit_id:randomUUID(),
    config_file:"/private/phase-fixture.json",baseline_sha:"a".repeat(40),candidate_sha:"b".repeat(40),
    plan_binding_digest:"c".repeat(64),permit_binding_digest:"d".repeat(64),evidence_digest:"e".repeat(64)};
  const side=(name:"baseline"|"candidate")=>({schema_version:1,status:"INDEPENDENT_PHASE_RESULT",run_id:grant.parent_run_id,
    permit_id:grant.permit_id,side:name,candidate_sha:grant[name==="baseline"?"baseline_sha":"candidate_sha"],
    plan_binding_digest:grant.plan_binding_digest,qa_binding_digest:"f".repeat(64),
    qa_receipt:{attempt_id:(name==="baseline"?"1":"2").repeat(32),output_sha256:(name==="baseline"?"3":"4").repeat(64)},
    scoped_result:name==="baseline"?"PASS_SCOPED_DETERMINISTIC_CHECKS":"FAIL",semantic_quality_status:"NOT_FULLY_EVALUATED",
    business_reexecuted:false,agent_coverage_updated:false,final_eligible:false,release_authorized:false});
  const followUp=(name:"baseline"|"candidate")=>({original_ref:"qa:"+side(name).qa_receipt.attempt_id,
    output_sha256:side(name).qa_receipt.output_sha256,findings:[{status:"REVIEW_REQUIRED",code:"SEMANTIC_REVIEW"}],
    failed_checks:name==="baseline"?[]:[{code:"NEW_JOB_REQUIRED"}],incomplete_cases:[]});
  const original={status:"PHASE_RESULT_HANDOFF_READY",evidence_digest:grant.evidence_digest,
    original_qa_receipts_revalidated:true,source_access:"REAUTHORIZED_FOR_THIS_READ_ONLY",fresh_business_execution:false,
    execution_permission_current_status:"REVOKED",evidence:{schema_version:1,kind:"PAIRED_PHASE_OBSERVATIONS",
      authority:"LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",run_id:grant.parent_run_id,permit_id:grant.permit_id,
      baseline_sha:grant.baseline_sha,candidate_sha:grant.candidate_sha,plan_binding_digest:grant.plan_binding_digest,
      permit_binding_digest:grant.permit_binding_digest,qa_binding_digest:"f".repeat(64),
      business_reexecuted:false,agent_coverage_updated:false,final_eligible:false,release_authorized:false,
      comparison:{status:"OBSERVED_PAIR",forecast_matches:{baseline:true,candidate:true},full_requirement_verified:false},
      plan:{observation_field:"new_job_created"},sides:{baseline:side("baseline"),candidate:side("candidate")},
      qa_follow_up:{baseline:followUp("baseline"),candidate:followUp("candidate")}}};
  let reads=0,denied=false;
  const port:FreshPhaseResultPort={async readFresh(){reads++;if(denied)throw new Error("SOURCE_ACCESS_DENIED");return structuredClone(original);}};
  const registry=new RegisteredPhaseResults(port);registry.register(grant);
  return {grant,original,registry,reads:()=>reads,deny:()=>{denied=true;}};
}
async function inputFor(f:ReturnType<typeof fixture>,index=0) {
  const item=(await f.registry.list(f.grant.review_run_id))[index] as {material_ref:string;sha256:string;line_count:number};
  return {run_id:f.grant.review_run_id,operation_id:randomUUID(),material_ref:item.material_ref,sha256:item.sha256,
    start_line:1,end_line:item.line_count};
}

test("phase MCP separates forecasts, scoped QA failure and semantic follow-up; revoked execution does not erase facts",async()=>{
  const f=fixture(),input=await inputFor(f);
  const read=await f.registry.read(input),body=JSON.parse(read.content);
  assert.equal(body.comparison.forecast_matches.candidate,true);
  assert.equal(body.sides.candidate.scoped_result,"FAIL");
  assert.equal(body.final_eligible,false);assert.equal(body.release_authorized,false);
  const qa=JSON.parse((await f.registry.read(await inputFor(f,3))).content);
  assert.equal(qa.findings[0].status,"REVIEW_REQUIRED");assert.equal(qa.failed_checks[0].code,"NEW_JOB_REQUIRED");
  assert.equal(read.segment_sha256,sha(read.content));
});

test("every list/read reauthorizes: prior successful read cannot survive source ACL loss",async()=>{
  const f=fixture(),input=await inputFor(f);
  await f.registry.read(input);assert.equal(f.reads(),2);
  f.deny();
  await assert.rejects(f.registry.read(input),/SOURCE_ACCESS_DENIED/);
  await assert.rejects(f.registry.list(f.grant.review_run_id),/SOURCE_ACCESS_DENIED/);
  assert.equal(f.reads(),4);
});

test("registration freezes exact review/parent/permit identity and cannot accept arbitrary extra keys",async()=>{
  const f=fixture();f.registry.register({...f.grant});
  assert.throws(()=>f.registry.register({...f.grant,candidate_sha:"0".repeat(40)}),/GRANT_CONFLICT/);
  assert.throws(()=>f.registry.register({...f.grant,review_run_id:f.grant.parent_run_id}),/GRANT_INVALID/);
  assert.throws(()=>f.registry.register({...f.grant,path:"/etc/passwd"} as PhaseResultGrant),/GRANT_INVALID/);
  const input=await inputFor(f),count=f.reads();
  await assert.rejects(f.registry.read({...input,run_id:f.grant.parent_run_id}),/SCOPE_DENIED/);
  assert.equal(f.reads(),count,"未登记的 Run 不得触发资料访问");
});

test("wrong candidate, original QA and unknown handoff are rejected before material publication",async()=>{
  for(const fault of ["candidate","plan","side","qa","unknown","revalidated","final"]){
    const f=fixture();
    if(fault==="candidate")f.original.evidence.candidate_sha="0".repeat(40);
    if(fault==="plan")f.original.evidence.plan_binding_digest="0".repeat(64);
    if(fault==="side")f.original.evidence.sides.candidate.candidate_sha=f.grant.baseline_sha;
    if(fault==="qa")f.original.evidence.qa_follow_up.candidate.output_sha256="0".repeat(64);
    if(fault==="unknown")f.original.status="UNKNOWN";
    if(fault==="revalidated")f.original.original_qa_receipts_revalidated=false;
    if(fault==="final")f.original.evidence.final_eligible=true;
    await assert.rejects(f.registry.list(f.grant.review_run_id),/PHASE_RESULT_/,fault);
  }
});

test("material refs, ranges, hashes and arguments cannot expand registered evidence",async()=>{
  const f=fixture(),input=await inputFor(f);
  for(const delta of [{material_ref:"file:/etc/passwd"},{sha256:"0".repeat(64)},
    {end_line:201},{start_line:0},{end_line:input.end_line+1},{path:"/private/token"}]) {
    await assert.rejects(f.registry.read({...input,...delta}),/PHASE_RESULT_/);
  }
});

test("fixed phase tool surface rejects mutation, archive alias, browser identity and leaking port errors",async()=>{
  const f=fixture(),app=createPhaseResultMcpServer(f.registry,token);
  const headers={host:"127.0.0.1:4700",authorization:`Bearer ${token}`,"mcp-protocol-version":"2025-06-18"};
  const call=(method:string,params:object,extra={})=>app.inject({method:"POST",url:"/mcp",headers:{...headers,...extra},
    payload:{jsonrpc:"2.0",id:1,method,params}});
  try {
    assert.deepEqual((await call("tools/list",{})).json().result.tools.map((v:{name:string})=>v.name),["phase.results.list","phase.results.read"]);
    for(const name of ["phase.execute","review.accept","evidence.read_registered","register"])
      assert.equal((await call("tools/call",{name,arguments:{}})).json().error.code,-32602);
    assert.equal((await call("tools/list",{},{origin:"https://other.example"})).statusCode,403);
    assert.equal((await call("tools/list",{},{authorization:"Bearer browser"})).statusCode,403);
  } finally {await app.close();}
  const unsafe=new RegisteredPhaseResults({async readFresh(){throw new Error("private path /secrets and postgres://credential");}});
  unsafe.register(f.grant);const failed=createPhaseResultMcpServer(unsafe,token);
  try {
    const response=await failed.inject({method:"POST",url:"/mcp",headers,payload:{jsonrpc:"2.0",id:2,method:"tools/call",
      params:{name:"phase.results.list",arguments:{run_id:f.grant.review_run_id}}}});
    assert.equal(response.json().result.content[0].text,"MCP_READ_FAILED");assert.doesNotMatch(response.body,/secrets|postgres/);
  } finally {await failed.close();}
});

test("real loopback phase MCP reader binds original bytes and fails after ACL revocation",async()=>{
  const f=fixture(),input=await inputFor(f),app=createPhaseResultMcpServer(f.registry,token);
  try {
    await app.listen({host:"127.0.0.1",port:0});const address=app.server.address();assert.ok(address&&typeof address!=="string");
    const reader=new McpPhaseResultReader(`http://127.0.0.1:${address.port}/mcp`,token);
    const result=await reader.read(input);assert.equal(result.segment_sha256,sha(result.content));
    f.deny();await assert.rejects(reader.read(input),/MCP_READ_REJECTED/);
  } finally {await app.close();}
});

test("private file read rejects group access, symlinks, directories and oversized originals",async()=>{
  // macOS /var 是链接，使用已规范化 tmpdir 的真实路径才测试目标文件约束。
  const {realpath}=await import("node:fs/promises");
  const dir=await mkdtemp(join(await realpath(tmpdir()),"egap-phase-mcp-")),file=join(dir,"result.private.json");
  try {
    await writeFile(file,"私有原件",{mode:0o600});
    assert.equal((await readPhasePrivateFile(file,100)).toString(),"私有原件");
    await assert.rejects(readPhasePrivateFile(file,3),/PRIVATE_FILE_REQUIRED/);
    await chmod(file,0o640);await assert.rejects(readPhasePrivateFile(file,100),/PRIVATE_FILE_REQUIRED/);await chmod(file,0o600);
    const link=join(dir,"link");await symlink(file,link);await assert.rejects(readPhasePrivateFile(link,100),/PRIVATE_PATH_INVALID/);
    await assert.rejects(readPhasePrivateFile(dir,100),/PRIVATE_FILE_REQUIRED/);
  } finally {await rm(dir,{recursive:true,force:true});}
});
