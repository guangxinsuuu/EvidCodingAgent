import {createHash} from "node:crypto";
import {dirname,isAbsolute,join} from "node:path";
import {httpReplayKind} from "@egap/contracts";
import {digest,httpCases,httpReplayFacts,httpReplayScope,keyStages,type Json} from "@egap/verify-runtime/review-inputs";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {readKeyProbeExperimentInput} from "./r6-key-probe-handoff.js";

const hash=/^[0-9a-f]{64}$/;
const obj=(x:unknown):x is Json=>!!x&&typeof x==="object"&&!Array.isArray(x);
const sha=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
function check(v:unknown):asserts v{if(!v)throw new Error("MATCHED_HTTP_SOURCE_CHANGED");}

/** 把回滚确认、逐行原件、SQL 和父 Graph 的读回执相互核对。只允许把注册的观测值交给决策模型。 */
export async function readHttpReplaySource(path:string){
  const config=await readPhasePrivateFile(path,8192),v=JSON.parse(config.toString("utf8"));
  check(obj(v)&&Object.keys(v).length===7&&v.schema_version===1);
  for(const k of ["method","plan","result"])check(typeof v[k+"_file"]==="string"&&isAbsolute(String(v[k+"_file"]))&&hash.test(String(v[k+"_sha256"])));
  const parent=await readKeyProbeExperimentInput(String(v.method_file),String(v.method_sha256)),folder=dirname(String(v.plan_file));
  check(v.plan_file===join(folder,"plan.private.json")&&v.result_file===join(folder,"result.private.json"));
  const [pb,rb]=await Promise.all([readPhasePrivateFile(String(v.plan_file),65_536),readPhasePrivateFile(String(v.result_file),131_072)]);
  const plan=JSON.parse(pb.toString("utf8")),envelope=JSON.parse(rb.toString("utf8")),r=envelope?.result;
  check(sha(pb)===v.plan_sha256&&envelope.result_sha256===v.result_sha256&&obj(r)&&sha(JSON.stringify(r))===v.result_sha256&&
    rb.equals(Buffer.from(JSON.stringify(envelope)))&&plan.protocol==="R6_MATCHED_HTTP_REPLAY_V1"&&plan.route==="POST /integrations/disputes"&&
    plan.scope===httpReplayScope&&plan.identity_source==="INJECTED_TEST_IDENTITY"&&r.scope===plan.scope&&r.protocol===plan.protocol&&r.identity_source===plan.identity_source&&
    r.stage_rollbacks_confirmed===true&&r.plan_sha256===v.plan_sha256&&digest(parent)===digest(plan.parent)&&digest(parent)===digest(r.parent)&&
    digest(plan.cases)===digest(httpCases)&&digest(plan.stages)===digest(keyStages)&&plan.max_http_requests===24&&plan.max_product_selects===30&&
    Array.isArray(r.stages)&&r.stages.length===3);
  for(const x of [plan,r])check(x.full_service_dispatched===false&&x.final_eligible===false&&x.release_authorized===false&&Array.isArray(x.current_candidate_coverage)&&!x.current_candidate_coverage.length);
  for(const side of ["baseline","candidate"] as const)check(["commit","tree","method_sha256"].every(k=>plan.versions[side][k]===parent[side][k]));
  const cases=[],fixtures=new Set<string>();
  check(obj(r.observation)&&Array.isArray(r.observation.pairs)&&r.observation.pairs.length===12);
  const pairs=r.observation.pairs;
  for(const [i,stage] of keyStages.entries()){
    const s=r.stages[i],packet=JSON.parse((await readPhasePrivateFile(join(folder,stage+".complete.private.json"),40_960)).toString("utf8"));
    const identity={plan_sha256:v.plan_sha256,stage};
    check(obj(s)&&s.stage===stage&&typeof s.before_sha256==="string"&&hash.test(s.before_sha256)&&s.before_sha256===s.after_sha256&&!fixtures.has(s.before_sha256)&&
      digest(packet.identity)===digest(identity)&&digest(packet.receipt)===digest(s)&&packet.receipt_sha256===sha(JSON.stringify([packet.identity,packet.receipt]))&&
      Array.isArray(s.rows)&&s.rows.length===8);
    const fixture=s.before_sha256;
    fixtures.add(fixture);
    const rows=s.rows;
    for(const [j,input] of httpCases.entries()){
      function arm(side:"baseline"|"candidate"){
        const row=rows[j+(side==="baseline"?0:4)],queries=plan.versions[side].query_sha256;
        const body={tenant_id:"test-company",conversation_id:20,invoice_id:input==="CONFLICTING_INVOICE"?"other-invoice":"test-invoice",
          operation_key:input==="DUPLICATE_INPUT_ALIAS"?"alias":"original"};
        check(obj(row)&&row.stage===stage&&row.side===side&&row.input===input&&row.fixture_sha256===fixture&&
          row.request_body_sha256===digest(body)&&Array.isArray(row.product_lookups)&&row.product_lookups.length<=1);
        const pair=pairs[i*4+j];
        check(obj(pair)&&pair.stage===stage&&pair.input===input&&obj(pair[side])&&pair[side].http_status===row.http_status&&
          pair[side].observed===row.observed&&pair[side].receipt_sha256===sha(JSON.stringify(row))&&hash.test(String(row.response_sha256)));
        // 字节摘要和真实 HTTP body 的业务身份须一致，202 本身无法区分是哪张工单。
        const role=["J1","J2","OTHER_J1","OTHER_J2"].indexOf(String(row.observed));
        if(row.observed!=="OTHER_JSON_RESPONSE")check(row.response_sha256===digest(role>=0?
          {job_id:String(role+1).repeat(32),reused:true}:{error_code:row.observed}));
        for(const call of row.product_lookups)check(obj(call)&&call.request_sha256===digest({...body,subject:"same-person"})&&
          Array.isArray(call.queries)&&call.queries.length>=1&&call.queries.length<=2&&call.queries.every((q,n)=>obj(q)&&q.query_sha256===queries[n]&&(q.row_count===0||q.row_count===1)));
        return {http_status:row.http_status,observed:row.observed,identity_checks:row.identity_checks,product_lookups:row.product_lookups.length,receipt_sha256:sha(JSON.stringify(row))};
      }
      cases.push({row_ref:stage+"."+input,baseline:arm("baseline"),candidate:arm("candidate")});
    }
  }
  const data={kind:httpReplayKind,scope:plan.scope,identity_source:plan.identity_source,plan_run_id:parent.plan_run_id,plan_binding_sha256:parent.plan_binding_sha256,
    method_intake_run:parent.intake_run_id,method_read_ref:parent.receipt_ref,method_result_sha256:parent.method_result_sha256,plan_sha256:String(v.plan_sha256),
    result_sha256:String(v.result_sha256),baseline_sha:String(parent.baseline.commit),candidate_sha:String(parent.candidate.commit),cases,
    full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  const raw={...data,material_sha256:digest(data)};httpReplayFacts(raw);
  check(config.equals(await readPhasePrivateFile(path,8192)));return raw;
}
