import {createHash} from "node:crypto";
import {isAbsolute} from "node:path";
import {keyProbeKind} from "@egap/contracts";
import {digest,keyExpected,keyInputs,keyProbeFacts,keyStages,type Json} from "@egap/verify-runtime/review-inputs";
import {readPhasePrivateFile} from "./phase-result-mcp.js";
import {readHistoryPair} from "./r6-history-handoff.js";

const hash=/^[a-f0-9]{64}$/;
const record=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const sha=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
function check(v:unknown):asserts v{if(!v)throw new Error("MATCHED_KEY_PROBE_SOURCE_CHANGED");}
function limited(v:Json){return v.full_service_dispatched===false&&v.final_eligible===false&&v.release_authorized===false&&
  Array.isArray(v.current_candidate_coverage)&&v.current_candidate_coverage.length===0;}

/** 核对同一份历史交接、获准的产品方法、每阶段不变的数据及实际 SQL 回执，再生成 Graph 可以取得的逐行证据。 */
export function projectKeyProbe(source:Awaited<ReturnType<typeof readHistoryPair>>,plan:Json,result:Json,planSha:string,resultSha:string){
  check(source.requires_paired_service_recheck&&source.kind==="R6_HISTORY_QUERY_PROBE_INPUT"&&plan.protocol==="R6_SAME_INPUT_KEY_LOOKUP_V1"&&
    result.protocol===plan.protocol&&plan.scope==="PRODUCT_METHOD_AND_POSTGRES_ONLY"&&result.scope===plan.scope&&
    limited(plan)&&limited(result)&&result.rollback_confirmed===true&&hash.test(planSha)&&hash.test(resultSha)&&result.plan_sha256===planSha&&
    digest(source)===digest(plan.source)&&digest(source)===digest(result.source)&&record(plan.versions)&&
    digest(plan.versions)===digest(result.versions)&&plan.method==="IntegrationStore.operation"&&plan.input_scope==="ONE_SYNTHETIC_TENANT"&&
    plan.max_method_calls===24&&plan.max_product_selects===36&&digest(plan.stages)===digest(keyStages)&&digest(plan.inputs)===digest(keyInputs)&&
    digest(plan.expected_by_input)===digest(Object.fromEntries(keyInputs.map((k,i)=>[k,keyExpected[i]]))));
  const versions=plan.versions;
  function version(side:"baseline"|"candidate"){
    const v=versions[side],original=source[side];
    check(record(v)&&v.commit===original.commit&&v.tree===original.tree&&typeof v.method_sha256==="string"&&hash.test(v.method_sha256)&&
      Array.isArray(v.query_sha256)&&v.query_sha256.length===2&&v.query_sha256.every(x=>typeof x==="string"&&hash.test(x))&&
      v.query_sha256[0]!==v.query_sha256[1]);
    return {commit:v.commit,tree:v.tree,method_sha256:v.method_sha256,queries:v.query_sha256 as string[]};
  }
  const b=version("baseline"),c=version("candidate");
  check(b.queries[0]===c.queries[0]&&b.queries[1]!==c.queries[1]&&Array.isArray(result.fixture_observations)&&result.fixture_observations.length===3&&
    Array.isArray(result.rows)&&result.rows.length===24);
  const fixtures=result.fixture_observations.map((v:unknown,i:number)=>{
    check(record(v)&&v.stage===keyStages[i]&&typeof v.before_sha256==="string"&&hash.test(v.before_sha256)&&v.before_sha256===v.after_sha256);
    return v.before_sha256;
  });
  const rows=result.rows.map((v:unknown,i:number)=>{
    const arm=i%8<4?"baseline":"candidate",stage=Math.floor(i/8),input=i%4,queries=(arm==="baseline"?b:c).queries;
    check(record(v)&&v.side===arm&&v.stage===keyStages[stage]&&v.input===keyInputs[input]&&v.expected===keyExpected[input]&&
      v.matched===(v.expected===v.observed)&&v.fixture_sha256===fixtures[stage]&&Array.isArray(v.queries)&&v.queries.length===(input<2?2:1));
    // 查原键命中之后，产品可能在第二次查询取不到覆盖项，并退回第一次的 J1。保留这个真实的零行结果。
    const lookupRows=v.queries.map((q:unknown,index:number)=>{
      check(record(q)&&q.query_sha256===queries[index]&&(q.row_count===0||q.row_count===1)&&
        (index!==0||q.row_count===(input===2?0:1)));
      return q.row_count;
    });
    return {stage:v.stage,side:arm,input:v.input,expected:v.expected,observed:v.observed,fixture_sha256:v.fixture_sha256,
      row_sha256:digest(v),lookup_rows:lookupRows};
  });
  const {queries:_b,...baseline}=b,{queries:_c,...candidate}=c;
  const data={kind:keyProbeKind,scope:plan.scope,prior_plan_run:source.plan_run_id,prior_intake_run:source.intake_run_id,prior_read_ref:source.receipt_ref,
    history_sha256:source.history_sha256,accepted_binding_sha256:source.plan_binding_sha256,plan_sha256:planSha,result_sha256:resultSha,baseline,candidate,
    postgres_version_num:result.postgres_version_num,rows,rollback_confirmed:true,full_service_dispatched:false,current_candidate_coverage:[],final_eligible:false,release_authorized:false};
  const material={...data,material_sha256:digest(data)};keyProbeFacts(material);return material;
}

/** 每次受权读取都重新打开私有原件。Python 按码点排序；计划用原始字节验签，保留生产者的键序核对结果正文。 */
export async function readKeyProbeSource(file:string){
  const config=await readPhasePrivateFile(file,16_384),v=JSON.parse(config.toString("utf8"));
  check(record(v)&&Object.keys(v).length===7&&v.schema_version===1);
  for(const k of ["history","plan","result"])check(typeof v[k+"_file"]==="string"&&isAbsolute(v[k+"_file"] as string)&&
    typeof v[k+"_sha256"]==="string"&&hash.test(v[k+"_sha256"] as string));
  const [source,planBytes,resultBytes]=await Promise.all([readHistoryPair(String(v.history_file),String(v.history_sha256)),
    readPhasePrivateFile(String(v.plan_file),32_768),readPhasePrivateFile(String(v.result_file),65_536)]);
  const plan=JSON.parse(planBytes.toString("utf8")),envelope=JSON.parse(resultBytes.toString("utf8"));
  check(sha(planBytes)===v.plan_sha256&&record(plan)&&record(envelope)&&Object.keys(envelope).length===2&&record(envelope.result)&&
    envelope.result_sha256===v.result_sha256&&sha(JSON.stringify(envelope.result))===v.result_sha256&&resultBytes.equals(Buffer.from(JSON.stringify(envelope)))&&
    config.equals(await readPhasePrivateFile(file,16_384)));
  return projectKeyProbe(source,plan,envelope.result,String(v.plan_sha256),String(v.result_sha256));
}
