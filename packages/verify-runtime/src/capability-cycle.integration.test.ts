import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {mkdtemp,mkdir,writeFile,readFile,rm} from "node:fs/promises";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { parseReviewDecisionProposal, type ReviewRequest } from "@egap/contracts";
import { capabilityContract, phaseContract } from "./capability-authority.js";
import { commercialBaselineReview } from "./business-packs/saas-support-contracts.js";
import { assessCommercialFixtureReachability } from "./business-packs/saas-commercial-fixture-reachability.js";
import { contractBooleanGuardImpact, coverageStatusMembershipImpact, invoiceKindMembershipImpact, paymentAmountComparisonPreservation,
  paymentStatusMembershipImpact, paymentTimeBoundaryImpact, reconciliationGuardImpact } from "./business-packs/saas-commercial-source-impact.js";
import { bindCommercialContrastAssertion } from "./business-packs/saas-commercial-assertions.js";
import { selectionOptions, sourceContrastAssertion } from "./capability-selection.js";
import { assessCapabilityGap } from "./capability-gap.js";
import { buildCommercialPlanHandoff } from "./commercial-plan-handoff.js";
import { readPhasePreviewSnapshot } from "./phase-plan-preview.js";
import { assessPlanSemantics } from "./plan-semantics.js";
import { phaseAssertionPolicy } from "./phase-assertions.js";
import { Runtime } from "./runtime.js";
import {createVerifyServer} from "./server.js";
import {contextView} from "./context.js";
import { allowedReviewActions, currentPlanReady, currentSelection,reviewPlanBasis,capabilityFirstPrompt,reviewModelSchema } from "./review-profile.js";
import {boundPlanCloseContextVersion, capabilityChoiceContextVersion, projectDecisionPrompt} from "./decision-prompt.js";
import { sha, type Json, type Limits, type ReleaseBundle, type RuntimeConfig, type RunState } from "./types.js";

const databaseUrl = process.env["EGAP_VERIFY_TEST_DATABASE_URL"];
const pgTest = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, { skip: !databaseUrl, timeout: 20_000 }, fn);
type ReviewBundle = ReleaseBundle & { review_request: ReviewRequest };
type Reply = Json | ((context: Json) => Json) | null;

/**
 * 真实 PostgreSQL + 本机 Provider stub → Runtime。只证明选择、绑定和恢复协议，
 * 不把固定的模型回答当作模型选测能力，也不运行候选或改变企业业务事实。
 */
function bundle(): ReviewBundle {
  const path = (capabilityContract.entrypoint as { path: string }).path;
  const baseline = readFileSync(new URL("../../../" + path, import.meta.url), "utf8");
  const candidate = baseline.replace('instant(acceptance["accepted_at"]) > renewed', 'instant(acceptance["accepted_at"]) > claimed');
  assert.notEqual(candidate, baseline);
  const diff = `--- a/${path}\n+++ b/${path}\n@@ -270 +270 @@\n-            or instant(acceptance["accepted_at"]) > renewed:\n+            or instant(acceptance["accepted_at"]) > claimed:\n`;
  const rule = "本地校准：合同应在续费前接受；保留已确认付款及客户绑定的前提。";
  const goal = "确认合同接受时间变化的可观察能力，再设计主组与对照";
  const baselineSha = "a".repeat(40), candidateSha = "b".repeat(40), rulesSha = "d".repeat(40);
  return {
    schema_version: 2, task_mode: "RELEASE_VERIFICATION", scope: "LOCAL_SYNTHETIC_PLANNING", input_provenance: "CALIBRATION_SYNTHETIC",
    goal, baseline_sha: baselineSha, candidate_sha: candidateSha, catalog_commit: "c".repeat(40), catalog_basis_commit: rulesSha,
    requirement_refs: ["R4"], changes: [{ path, diff_material_ref: "diff:commercial.py" }],
    materials: [
      { material_ref: "rule:R4", kind: "REGISTERED_RULE_EXCERPT", title: "本地规则", git_commit: rulesSha, path: "business-source-pack/v1/policies/rules.md", content: rule, sha256: sha(rule) },
      { material_ref: "baseline:commercial.py", kind: "BASELINE_SOURCE", title: "基线", git_commit: baselineSha, path, content: baseline, sha256: sha(baseline) },
      { material_ref: "candidate:commercial.py", kind: "CANDIDATE_SOURCE", title: "候选", git_commit: candidateSha, path, content: candidate, sha256: sha(candidate) },
      { material_ref: "diff:commercial.py", kind: "UNTRUSTED_DIFF", title: "实际条件差异", git_commit: candidateSha, path, content: diff, sha256: sha(diff) },
    ],
    catalog: { status: "DRAFT", dispatch_authorized: false,
      requirements: [{ id: "R4", material_ref: "rule:R4", source_ref: "rules" }],
      sources: [{ id: "sut_runtime", kind: "PRODUCT_EXECUTION" }, { id: "rules", kind: "BUSINESS_RULE" }],
      capabilities: [{ id: "probe.commercial_decision", requirement_refs: ["R4"], dispatch_enabled: false }],
      scenarios: [{ id: "commercial_unit", stages: [{ stage_ref: "commercial_unit.evaluate" }] }] },
    planning_contracts: [capabilityContract], gaps: [], current_candidate_coverage: [], evaluation_status: "NOT_RUN",
    review_request: { schema_version: 1, request_id: "review:" + randomUUID(), revision: 1,
      requester_ref: "operator:capability-integration", owner_ref: "owner:local", goal,
      non_goals: ["不执行业务、不产生发布决定"], baseline: { commit: baselineSha, reason: "协议夹具基线", source_ref: "git:baseline" },
      candidate: { commit: candidateSha, source_ref: "git:candidate" }, requirements: [{ id: "R4", kind: "PRESERVE",
        statement: "保留合同接受时点语义", material_ref: "rule:R4", authority: "LOCAL_CALIBRATION", status: "CONFIRMED_LOCAL", owner_ref: "owner:local" }],
      known_gaps: [], predecessor_run_id: null },
  };
}

function decision(action_kind: string, payload: Json): Json {
  return { action_kind, payload, requirement_refs: ["R4"], hypothesis_refs: ["H:acceptance"], evidence_refs: ["diff:commercial.py"],
    expected_information: "核对接受时间关系所需的材料或实验。", rationale: "按未决假设选择有界工作。", hypothesis_updates: [],
    decision_frame: { unresolved_questions: [{ id: "q:acceptance", question: "新的接受时间上界是否改变资格？",
      why_unresolved: "目前只有差异与规则，尚无候选执行结果。", evidence_refs: ["diff:commercial.py"] }],
      selected_question_id: "q:acceptance", outcome_branches: [
        { observation: "工具确能观察该关系", implication: "形成该能力的具体实验", next_action: "PLAN_DRAFT" },
        { observation: "缺少适用工具或规则依据", implication: "保留能力缺口并补证", next_action: "READ" },
      ] } };
}
function direction(statement = "接受上界放宽可能允许续费后接受的合同。"): Json {
  return { ...decision("UPDATE_DIRECTION", { focus: "接受时间边界" }), hypothesis_refs: [],
    hypothesis_updates: [{ id: "H:acceptance", statement, status: "OPEN", evidence_refs: ["diff:commercial.py"] }] };
}
const readRule = () => decision("READ", { material_ref: "rule:R4", start_line: 1, end_line: 1 });
function select(overrides: Json = {}): Json {
  const body = decision("SELECT_CAPABILITY", { selection: { capability_ref: "probe.commercial_decision", requirement_ref: "R4",
    hypothesis_ref: "H:acceptance", diff_ref: "diff:commercial.py", changed_fields: ["accepted_at"], observation_field: "decision.eligibility",
    reachability_reason: "工具执行已冻结商业模块中的合同接受时间条件，传入的合同事实能触及该分支。",
    discrimination_reason: "比较续费前与续费后接受合同的资格，区分上界放宽是否改变业务行为。", ...overrides } });
  // 对原生模型接口只提交一次引用；重复的外层范围由 Runtime 从已选项展开。
  delete body.requirement_refs; delete body.hypothesis_refs; delete body.hypothesis_updates;
  return body;
}
function draft(overrides: Json = {}): Json {
  const body = decision("PLAN_DRAFT", { draft: { objective: "比较续费后、申请前接受合同的资格", plan_semantics_version: 2, forecast_relation: "DIFFERENT",
    inputs: [{ name: "commercial_source.contracts.0.acceptance.accepted_at", value: "2026-11-05T00:00:00Z" }],
    control_inputs: [{ name: "commercial_source.contracts.0.acceptance.accepted_at", value: "2026-11-01T00:00:00Z" }],
    operator: "EQUALS", expected_value: "NEEDS_MORE_EVIDENCE", expected_baseline: "NEEDS_MORE_EVIDENCE", expected_candidate: "ELIGIBLE",
    control_relation: "DIFFERENT", control_reason: "只改变接受时间，其余输入沿用同一固定夹具。",
    change_reason: "续费上界改为申请时间，可能放宽两个时点之间接受的合同。", ...overrides } });
  // 草案不复制选择身份或不变量；原件与 Runtime 展开的提案须分别保留。
  delete body.requirement_refs; delete body.hypothesis_refs; delete body.hypothesis_updates;
  return body;
}
function novel(spec?:Json):Json {
  const body=decision("NOVEL_CHECK",{objective:"需要观察合同接受时点影响",capability_gap:"需要实验来确认结果。",
    ...(spec?{gap_spec:{version:1,requirement_ref:"R4",hypothesis_ref:"H:acceptance",diff_ref:"diff:commercial.py",
      capability_ref:capabilityContract.capability_ref,...spec}}:{})});
  if(spec){delete body.requirement_refs;delete body.hypothesis_refs;delete body.hypothesis_updates;}
  return body;
}
function accept(context: Json): Json {
  const plan = (context.review_cycle as Json).draft as Json;
  return decision("ACCEPT_PLAN", { draft_ref: plan.ref, draft_digest: plan.digest });
}
/** 使用当前投影的不可变身份重开；模型的理由保留，但不被记成新业务证据。 */
function reopen(target:"PLAN"|"CAPABILITY",issue_paths:string[]): Reply {
  return context=>{
    const artifact=(context.review_cycle as Json)[target==="PLAN" ? "draft" : "selection"] as Json;
    const value=decision("REOPEN_PLANNING",{target,artifact_ref:artifact.ref,artifact_digest:artifact.digest,issue_paths,
      reason:"审查发现当前实验尚有具体可改进项，需要限定范围重新规划。"});
    delete value.hypothesis_updates;return value;
  };
}
const command = (projection: Json) => ({ command_id: projection.next_command_id as string,
  based_on_decision_revision: projection.decision_basis_revision as number });

pgTest("真实 Provider 名称与原账本协议分离；别名结构错误仍消费原修正池",async t=>{
  const gap=novel({kind:"INPUT_FIELD_MISSING",input_name:"commercial_source.billing_timezone"});
  gap.action_kind="DECLARE_CAPABILITY_GAP";
  const broken=structuredClone(gap);delete ((broken.payload as Json).gap_spec as Json).input_name;
  const h=await harness(t,[direction(),readRule(),broken,gap],{model_calls:6,reads:2,no_progress:3,plan_repairs:1});
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const invalid=await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)));
  assert.equal(invalid.status,"INVALID");
  const pending=await h.runtime.projection(h.runId);
  assert.equal((pending.review_repair as Json).pending_action,"NOVEL_CHECK");
  assert.equal((pending.review_repair as Json).attempts_used,0);
  const accepted=await step(h.runtime,h.runId);
  assert.equal(accepted.result.status,"PROPOSED_ONLY");assert.equal(accepted.result.trusted_capability_gap,false);
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.status,"BLOCKED");assert.equal((final.review_repair as Json).attempts_used,1);
  assert.deepEqual(final.current_candidate_coverage,[]);assert.equal((final.final_eligibility as Json).eligible,false);
  const saved=(await h.runtime.store.pool.query<{raw_response:string;proposal:Json}>(
    "SELECT raw_response,proposal FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at DESC LIMIT 1",[h.runId])).rows[0]!;
  assert.equal(JSON.parse(JSON.parse(saved.raw_response).message.content).action_kind,"DECLARE_CAPABILITY_GAP");
  assert.equal(saved.proposal.action_kind,"NOVEL_CHECK");
  const wire=h.requests.at(-1)!,context=JSON.parse((wire.messages as Json[])[1]!.content as string).context_view as Json;
  assert.ok((context.allowed_actions as string[]).includes("DECLARE_CAPABILITY_GAP"));
  const actions=((wire.format as Json).oneOf as Json[]).map(branch=>((branch.properties as Json).action_kind as Json).const);
  assert.ok(actions.includes("DECLARE_CAPABILITY_GAP"));assert.equal(actions.includes("NOVEL_CHECK"),false);
  assert.doesNotMatch((wire.messages as Json[])[0]!.content as string,/NOVEL_CHECK/);
});

/** 模型可故意不遵守原生 Schema；权威接收协议仍须拒绝，不信任 stub 或客户端。 */
async function harness(t: TestContext, responses: Reply[], limits: Limits = { model_calls: 7, reads: 3, no_progress: 3, plan_repairs: 2 },
  input = bundle(),settings:Partial<RuntimeConfig> = {}) {
  const requests: Json[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/tags") { res.end(JSON.stringify({ models: [{ name: "capability-cycle-stub", digest: "e".repeat(64) }] })); return; }
    let bytes = ""; for await (const chunk of req) bytes += String(chunk);
    const request = JSON.parse(bytes) as Json, index = requests.length; requests.push(request);
    const context = JSON.parse((request.messages as Json[])[1]!.content as string).context_view as Json;
    const reply = responses[index];
    if(reply===null){res.destroy();return;}
    const body = typeof reply === "function" ? reply(context) : reply ?? { action_kind: "UNEXPECTED_EXTRA_CALL" };
    res.end(JSON.stringify({ model: "capability-cycle-stub", done: true, message: { content: JSON.stringify(body) }, prompt_eval_count: 100, eval_count: 40 }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const config: RuntimeConfig = { databaseUrl: databaseUrl!, plannerPrompt: "unused-v1-prompt", model: {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, name: "capability-cycle-stub", digest: "e".repeat(64), timeoutMs: 3000, maxOutputTokens: 2000 } };
  const opened = new Set<Runtime>();
  const open = async (overrides: Partial<RuntimeConfig> = {}) => {
    const runtime = new Runtime({ ...config, ...settings, ...overrides }); opened.add(runtime); await runtime.store.migrate(); return runtime;
  };
  const close = async (runtime: Runtime) => { if (opened.delete(runtime)) await runtime.close(); };
  t.after(async () => { for (const runtime of opened) await close(runtime); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const runtime = await open(), token = randomUUID() + randomUUID();
  const runId = await runtime.acceptRun(input, token, limits);
  return { runtime, runId, input, limits, token, requests, open, close };
}
async function step(runtime: Runtime, runId: string) {
  const before=await runtime.projection(runId);
  const call = await runtime.decide(runId, command(before));
  assert.equal(call.status, "COMPLETED");
  // 与真实 Python Graph 相同：预算预留不是新业务依据，不能让返回提案换上下文身份。
  assert.equal((call.proposal as Json).context_view_ref,before.context_view_ref);
  assert.equal((call.proposal as Json).based_on_decision_revision,before.decision_basis_revision);
  const operation = await runtime.submit(runId, call.proposal);
  return { call, operation, result: operation.result as Json };
}
const cycle = (projection: Json) => projection.review_cycle as Json;

pgTest("修正身份Graph：真实Python主图消费修正响应并完成审查，终态恢复不新增调用",async t=>{
  const badGap=()=>novel({kind:"OBSERVATION_MISSING",observation_field:"decision.eligibility"});
  const h=await harness(t,[direction(),readRule(),
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1}),select(),badGap(),badGap(),draft(),accept],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<5;i++)await step(h.runtime,h.runId);
  const root=fileURLToPath(new URL("../../../",import.meta.url)),tmp=join(root,"tmp");
  await mkdir(tmp,{recursive:true});const folder=await mkdtemp(join(tmp,"repair-graph-"));
  const api=createVerifyServer(h.runtime);await api.listen({host:"127.0.0.1",port:0});
  try {
    const token=join(folder,"token.private");await writeFile(token,h.token,{mode:0o600});
    const launch=async(name:string)=>{
      const output=join(folder,name+".json"),address=api.server.address() as AddressInfo;
      // Graph 只得到 scoped HTTP token，不继承测试 DSN 或模型凭据；模型响应仍为协议替身。
      const code=await new Promise<number|null>((resolve,reject)=>{
        const child=spawn(join(root,"services/verify-agent/.venv/bin/python"),["-m","verify_agent",
          "--runtime",`http://127.0.0.1:${address.port}`,"--run-id",h.runId,"--token-file",token,"--output",output],
          {cwd:root,env:{PATH:process.env.PATH,LANG:"en_US.UTF-8",PYTHONPATH:join(root,"services/verify-agent/src"),
            LANGSMITH_TRACING:"false",LANGCHAIN_TRACING_V2:"false"},stdio:"ignore"});
        const timer=setTimeout(()=>child.kill("SIGKILL"),12_000);
        child.once("error",error=>{clearTimeout(timer);reject(error);});
        child.once("exit",value=>{clearTimeout(timer);resolve(value);});
      });
      assert.equal(code,0);return JSON.parse(await readFile(output,"utf8")) as Json;
    };
    const result=await launch("first");assert.equal(result.outcome,"PLANNED");
    assert.equal(result.iterations_this_process,3);
    assert.ok(!(result.trace as Json[]).some(row=>row.error_code));
    const after=await h.runtime.projection(h.runId);
    assert.equal(after.model_calls_used,8);assert.equal(cycle(after).repair_calls_used,2);
    assert.equal((after.review_repair as Json).status,"SATISFIED");
    assert.deepEqual(after.current_candidate_coverage,[]);
    const recovered=await launch("recovered");assert.equal(recovered.outcome,"PLANNED");
    assert.equal(recovered.iterations_this_process,0);assert.equal(h.requests.length,8);
  }finally{await api.close();await rm(folder,{recursive:true,force:true});}
});

for(const kind of ["SEMANTIC","SCHEMA"] as const)pgTest(`修正身份PG：${kind}结算不改变派发前上下文，跨重启保留真实探索余额`,async t=>{
  const badGap=()=>novel({kind:"OBSERVATION_MISSING",observation_field:"decision.eligibility"});
  const invalid=draft({inputs:[{name:"billing.total_amount_cents",value:42}]});
  const h=await harness(t,[direction(),readRule(),
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1}),select(),badGap(),
    kind==="SEMANTIC"?badGap():invalid,draft(),accept],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<5;i++)await step(h.runtime,h.runId);
  const before=await h.runtime.projection(h.runId);
  assert.equal(cycle(before).decisions_completed,5);assert.equal(cycle(before).repair_calls_used,0);
  assert.deepEqual(contextView(h.input,before as unknown as RunState).reopen_targets,[],"剩余两轮探索不足以重选再起草审查");
  const call=await h.runtime.decide(h.runId,command(before));
  const reserved=(await h.runtime.store.pool.query("SELECT context_ref FROM verify_runtime.calls WHERE id=$1",[call.model_call_id])).rows[0]!;
  assert.equal(reserved.context_ref,before.context_view_ref,"预留修正不能虚增剩余探索轮数");
  if(kind==="SEMANTIC"){
    assert.equal(call.status,"COMPLETED");assert.equal((call.proposal as Json).context_view_ref,before.context_view_ref);
    await h.runtime.submit(h.runId,call.proposal);
  }else assert.equal(call.status,"INVALID");
  await h.close(h.runtime);const resumed=await h.open(),after=await resumed.projection(h.runId);
  assert.equal(after.model_calls_used,6);assert.equal(cycle(after).decisions_completed,6);
  assert.equal(cycle(after).repair_calls_used,1);assert.equal((after.review_repair as Json).attempts_used,1);
  assert.deepEqual(contextView(h.input,after as unknown as RunState).reopen_targets,[]);
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  const fixed=await resumed.projection(h.runId);
  assert.equal(cycle(fixed).repair_calls_used,2);assert.equal((fixed.review_repair as Json).status,"SATISFIED");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await resumed.projection(h.runId);assert.equal(final.model_calls_used,8);
  assert.equal(cycle(final).repair_calls_used,2);assert.equal(cycle(final).decisions_completed,8);
  assert.equal(cycle(final).closure_calls_used,0);assert.equal(final.status,"PLANNED");
  assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("决策提示PG：逐轮范围来自真实上下文，原样派发与政策回执在同一账本留存",async t=>{
  const h=await harness(t,[direction(),readRule(),select(),draft(),accept],
    {model_calls:8,reads:2,no_progress:3,plan_repairs:2});
  for(let i=0;i<5;i++)await step(h.runtime,h.runId);
  const calls=(await h.runtime.store.pool.query("SELECT id,request_text FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id",[h.runId])).rows;
  const events=(await h.runtime.store.pool.query("SELECT payload FROM verify_runtime.events WHERE run_id=$1 AND kind='MODEL_RESERVED' ORDER BY seq",[h.runId])).rows;
  assert.equal(calls.length,5);assert.equal(events.length,5);
  for(let i=0;i<5;i++){
    const request=h.requests[i]!,messages=request.messages as Json[];
    const input=JSON.parse(messages[1]!.content as string).context_view as Json;
    const p=projectDecisionPrompt(capabilityFirstPrompt,input);
    assert.equal(messages[0]!.content,p.text);
    assert.equal(calls[i]!.request_text,JSON.stringify(request),"账本保存实际派发字节");
    assert.deepEqual(events[i]!.payload.prompt_projection,p.receipt);
    assert.equal(events[i]!.payload.model_call_id,calls[i]!.id);
    assert.equal(events[i]!.payload.request_bytes_sha256,sha(calls[i]!.request_text));
    assert.equal(p.receipt.status,"ACTION_SCOPED");
  }
  const first=events[0]!.payload.prompt_projection as Json,drafting=events[3]!.payload.prompt_projection as Json;
  assert.ok((first.omitted_sections as string[]).includes("plan_draft"));
  assert.ok((drafting.included_sections as string[]).includes("pure_fixture_inputs"));
  assert.ok(((events[4]!.payload.prompt_projection as Json).omitted_sections as string[]).includes("pure_fixture_inputs"));
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.status,"PLANNED");assert.equal(final.model_calls_used,5);assert.equal(final.reads_used,1);
  assert.deepEqual(final.current_candidate_coverage,[]);assert.equal((final.final_eligibility as Json).eligible,false);
});

pgTest("外部基线PG：混合能力任务保留基线复核凭据，审阅不生成结果或授权",async t=>{
  const input=bundle(),registered=commercialBaselineReview;
  input.input_provenance="REGISTERED_EXTERNAL_PRODUCT";
  input.baseline_sha=registered.baseline_commits[0]!;
  input.product_binding={schema_version:1,authority:"OPERATOR_REGISTERED_LOCAL_CHECKOUT",product_id:registered.product_id,
    repository_url:registered.repository_url,logical_prefix:"services/genai-support-sut/",remote_attestation:false,
    baseline:{commit:input.baseline_sha,tree:registered.baseline_tree},
    candidate:{commit:input.candidate_sha,tree:"b".repeat(40)},egap_commit:"c".repeat(40)};
  input.review_request={...input.review_request,
    baseline:{...input.review_request.baseline,commit:input.baseline_sha,source_ref:registered.repository_url},
    candidate:{...input.review_request.candidate,source_ref:registered.repository_url}};
  input.planning_contracts=[phaseContract,capabilityContract];
  const init="def __init__(self, base_url: str, read_token: str, *, audit: Any = None) -> None:";
  for(const material of input.materials.filter(row=>row.kind!=="REGISTERED_RULE_EXCERPT")){
    material.repository_id=registered.product_id;material.source_path=registered.source_path;
    if(material.kind==="UNTRUSTED_DIFF")continue;
    // 合成候选仅用于协议测试。复原已复核的外部入口字节，避免用伪造摘要冒充本地合同。
    material.content=material.content.replace(init,init.replace("None) ->","None, allowed_origins: tuple[str, ...] = ()) ->"))
      .replace('"commercial", audit)','"commercial", audit, allowed_origins=allowed_origins)');
    material.sha256=sha(material.content);
    if(material.kind==="BASELINE_SOURCE"){
      material.git_commit=input.baseline_sha;
      assert.equal(material.sha256,registered.source_sha256);
    }
  }
  const h=await harness(t,[direction(),readRule(),select(),draft(),accept],undefined,input);
  for(let i=0;i<2;i++)await step(h.runtime,h.runId);
  const fullChoice=contextView(input,await h.runtime.projection(h.runId) as unknown as RunState);
  await step(h.runtime,h.runId);
  const call=h.requests[2]!;
  const choice=JSON.parse((call.messages as Json[])[1]!.content as string).context_view as Json;
  assert.equal(choice.model_context_projection,capabilityChoiceContextVersion);
  const catalog=choice.capability_catalog as Json[];
  const fullCatalog=fullChoice.capability_catalog as Json[];
  assert.deepEqual(catalog.find(row=>row.capability_ref===capabilityContract.capability_ref),
    fullCatalog.find(row=>row.capability_ref===capabilityContract.capability_ref));
  const unused=catalog.find(row=>row.capability_ref===phaseContract.capability_ref)!;
  assert.ok(fullCatalog.find(row=>row.capability_ref===phaseContract.capability_ref)?.fixture_inputs);
  assert.equal(unused.fixture_inputs,undefined);
  const reservations=(await h.runtime.store.pool.query(
    "SELECT payload FROM verify_runtime.events WHERE run_id=$1 AND kind='MODEL_RESERVED' ORDER BY seq",[h.runId])).rows;
  const projection=reservations[2]!.payload.model_context_projection;
  assert.equal(projection.version,capabilityChoiceContextVersion);
  assert.ok(projection.projected_bytes<projection.full_bytes);
  const bound=await step(h.runtime,h.runId);
  assert.equal(bound.result.status,"BOUND_PLAN");
  const proof=bound.result.baseline_source_review as Json;
  assert.equal(proof.source_sha256,registered.source_sha256);
  assert.equal(proof.compatibility_evidence_sha256,registered.compatibility_evidence_sha256);
  assert.equal(bound.result.execution_authorized,false);
  await h.close(h.runtime);
  const resumed=await h.open();
  const projected=await resumed.projection(h.runId);
  assert.deepEqual((cycle(projected).draft as Json).baseline_source_review,proof);
  const accepted=await step(resumed,h.runId);
  assert.equal(accepted.result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  assert.deepEqual(accepted.result.baseline_source_review,proof);
  assert.equal(accepted.result.experiment_executed,false);
  const final=await resumed.projection(h.runId);
  assert.deepEqual(final.current_candidate_coverage,[]);
  assert.equal((final.final_eligibility as Json).eligible,false);
});

pgTest("修正目标PG：草案冲突跨READ与重启保留，重选不能冒充草案修正或续杯",async t=>{
  const replies=[direction(),readRule(),select(),draft({forecast_relation:"SAME"}),
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1}),select()];
  const h=await harness(t,replies,{model_calls:9,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);assert.equal(rejected.result.status,"NEEDS_REVISION");
  const before=await h.runtime.projection(h.runId),repair=before.review_repair as Json;
  assert.equal(repair.pending_action,"PLAN_DRAFT");
  const snapshot=repair.latest_rejection as Json;
  assert.ok((snapshot.issues as Json[]).some(i=>i.code==="PLAN_FORECAST_CONFLICT"));
  await step(h.runtime,h.runId);await h.close(h.runtime);const resumed=await h.open();
  const read=await resumed.projection(h.runId);
  assert.equal((read.latest_feedback as Json).issues,undefined);
  assert.deepEqual((read.review_repair as Json).latest_rejection,snapshot);
  const view=contextView(h.input,read as unknown as RunState),focus=view.repair_focus as Json;
  assert.deepEqual(focus.issues,snapshot.issues);assert.equal(focus.pending_action,"PLAN_DRAFT");
  const selection=await step(resumed,h.runId);assert.equal(selection.result.status,"CAPABILITY_SELECTED");
  const stopped=await resumed.projection(h.runId),after=stopped.review_repair as Json;
  assert.equal(after.status,"EXHAUSTED");assert.equal(after.pending_action,"PLAN_DRAFT");
  assert.equal(after.root_proposal_id,repair.root_proposal_id);assert.equal(after.attempts_used,2);
  assert.deepEqual(after.latest_rejection,snapshot);
  assert.equal(stopped.stop_reason,"CHECK_REPAIR_LIMIT");assert.equal(stopped.model_calls_used,6);
  assert.equal((cycle(stopped).draft as Json).status,"NEEDS_REVISION");
  await assert.rejects(resumed.decide(h.runId,command(stopped)),/RUN_NOT_ACTIVE/);
  assert.equal((await resumed.submit(h.runId,selection.call.proposal)).operation_id,selection.operation.operation_id);
});

pgTest("修正目标PG：能力缺口可改为有依据的计划，选择仅是中间步骤且共用原预算",async t=>{
  const h=await harness(t,[direction(),readRule(),novel(),select(),draft(),accept],
    {model_calls:8,reads:2,no_progress:3,plan_repairs:2});
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=(await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(rejected.pending_action,"NOVEL_CHECK");
  await step(h.runtime,h.runId);
  const intermediate=(await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(intermediate.status,"PENDING");assert.equal(intermediate.attempts_used,1);
  assert.deepEqual(intermediate.latest_rejection,rejected.latest_rejection);
  assert.equal((await step(h.runtime,h.runId)).result.status,"BOUND_PLAN");
  const corrected=(await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(corrected.status,"SATISFIED");assert.equal(corrected.attempts_used,2);
  assert.equal(corrected.root_proposal_id,rejected.root_proposal_id);
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await h.runtime.projection(h.runId);assert.equal(final.status,"PLANNED");
  assert.equal(final.model_calls_used,6);assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("修正反馈PG：结构错误定位保留准确调用引用，后续读取不能改写为成功",async t=>{
  const invalid=draft({inputs:[{name:"billing.total_amount_cents",value:42}]});
  const h=await harness(t,[direction(),readRule(),select(),invalid,
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1})],
    {model_calls:9,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const call=await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)));
  assert.equal(call.status,"INVALID");
  const before=await h.runtime.projection(h.runId),snapshot=(before.review_repair as Json).latest_rejection as Json;
  assert.equal(snapshot.kind,"SCHEMA");assert.equal(snapshot.rejected_ref,"model-call:"+call.model_call_id);
  assert.ok((snapshot.issues as Json[]).length>0);
  await step(h.runtime,h.runId);await h.close(h.runtime);const resumed=await h.open();
  const after=await resumed.projection(h.runId);
  assert.deepEqual((after.review_repair as Json).latest_rejection,snapshot);
  assert.deepEqual((contextView(h.input,after as unknown as RunState).repair_focus as Json).issues,snapshot.issues);
  assert.equal((after.review_repair as Json).attempts_used,1);assert.equal(after.model_calls_used,5);
  await resumed.cancel(h.runId);
});

pgTest("工作记忆PG：原件回看跨重启保留焦点/选择，精确重放不新增读取或业务观察",async t=>{
  const input=bundle();
  for(const label of ["first","second"]) {
    const content="# "+label+"\n"+label[0]!.repeat(9300),ref="candidate:"+label;
    input.materials.push({material_ref:ref,kind:"CANDIDATE_SOURCE",title:ref,path:label+".py",
      git_commit:input.candidate_sha,content,sha256:sha(content)});
  }
  const read=(label:string)=>decision("READ",{material_ref:"candidate:"+label,start_line:1,end_line:2});
  const recall:Reply=context=>{
    const item=(context.material_index as Json[]).find(m=>m.material_ref==="candidate:first")!;
    const window=(item.read_windows as Json[]).find(w=>w.purpose==="RECALL_RECEIPT")!;
    assert.ok(window);return decision("READ",{window_ref:window.window_ref});
  };
  const h=await harness(t,[direction(),readRule(),read("first"),read("second"),select(),recall,draft(),accept],
    {model_calls:12,reads:3,no_progress:3,plan_repairs:2},input);
  for(let i=0;i<5;i++)await step(h.runtime,h.runId);
  const before=await h.runtime.projection(h.runId),selection=cycle(before).selection,basis=reviewPlanBasis(input,before as unknown as RunState);
  const first=(before.read_receipts as Json[]).find(r=>r.material_ref==="candidate:first")!;
  await h.close(h.runtime);const resumed=await h.open();
  const result=await step(resumed,h.runId);assert.equal(result.result.status,"CACHE_REUSED");
  const after=await resumed.projection(h.runId);
  assert.equal(after.reads_used,3);assert.equal(after.model_calls_used,6);assert.equal(after.no_progress,1);
  assert.equal(after.working_evidence_focus,first.receipt_ref);assert.deepEqual(after.read_receipts,before.read_receipts);
  assert.deepEqual(cycle(after).selection,selection);assert.equal(reviewPlanBasis(input,after as unknown as RunState),basis);
  const replay=await resumed.submit(h.runId,result.call.proposal);assert.equal(replay.operation_id,result.operation.operation_id);
  assert.equal((await resumed.projection(h.runId)).model_calls_used,6);
  assert.equal(Number((await resumed.store.pool.query("SELECT count(*) FROM verify_runtime.outbox WHERE run_id=$1 AND kind='READ'",[h.runId])).rows[0].count),3);
  await h.close(resumed);const again=await h.open();
  const view=contextView(input,await again.projection(h.runId) as unknown as RunState);
  assert.equal((view.read_receipts as Json[]).find(r=>r.receipt_ref===first.receipt_ref)!.content,first.content);
  assert.equal((view.latest_feedback as Json).new_evidence,false);
  assert.equal((await step(again,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(again,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await again.projection(h.runId);assert.equal(final.status,"PLANNED");assert.deepEqual(final.current_candidate_coverage,[]);
  const rows=(await again.store.pool.query("SELECT raw_response,usage FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id",[h.runId])).rows;
  assert.equal(rows.length,8);assert.ok(JSON.parse(JSON.parse(rows[5].raw_response).message.content).payload.window_ref.startsWith("RECALL:"));
  assert.ok(rows.every(row=>row.usage.prompt_tokens===100));
});

pgTest("能力缺口PG：笼统退出跨重启修正为真实绑定计划，原选择、提案和成本保留",async t=>{
  const h=await harness(t,[direction(),readRule(),select(),novel(),draft(),accept],{model_calls:8,reads:3,no_progress:2,plan_repairs:2});
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const selection=cycle(await h.runtime.projection(h.runId)).selection;
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.operation.status,"REJECTED");assert.equal(rejected.result.status,"NEEDS_REVISION");
  assert.equal((rejected.result.issues as Json[])[0]!.code,"CAPABILITY_GAP_SPEC_REQUIRED");
  const state=await h.runtime.projection(h.runId),repair=state.review_repair as Json;
  assert.equal(state.status,"ACTIVE");assert.equal(repair.attempts_used,0);assert.deepEqual(cycle(state).selection,selection);
  const replay=await h.runtime.submit(h.runId,rejected.call.proposal);assert.equal(replay.operation_id,rejected.operation.operation_id);
  await h.close(h.runtime);const resumed=await h.open();
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const after=await resumed.projection(h.runId);assert.equal(after.status,"PLANNED");assert.equal(after.model_calls_used,6);
  assert.equal((after.review_repair as Json).attempts_used,1);assert.equal((after.review_repair as Json).root_proposal_id,repair.root_proposal_id);
  assert.deepEqual(after.current_candidate_coverage,[]);
  const calls=(await resumed.store.pool.query("SELECT raw_response,usage FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at,id",[h.runId])).rows;
  assert.equal(calls.length,6);assert.equal(JSON.parse(JSON.parse(calls[3].raw_response).message.content).payload.gap_spec,undefined);
  assert.ok(calls.every(c=>c.usage.prompt_tokens===100&&c.usage.output_tokens===40));
});

pgTest("能力缺口PG：纯函数的内部检查名不能登记成新阶段，修正沿用已选观察与预算",async t=>{
  const falseStage=novel({kind:"STAGE_MISSING",stage_ref:"evaluate_payment_consistency"});
  const h=await harness(t,[direction(),readRule(),select(),falseStage,ctx=>{
    assert.equal((ctx.repair_focus as Json).next_planning_action,"PLAN_DRAFT");
    assert.ok(!(ctx.allowed_actions as string[]).includes("READ"));
    return draft();
  },accept],{model_calls:7,reads:3,no_progress:3,plan_repairs:1});
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const selected=cycle(await h.runtime.projection(h.runId)).selection;
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.operation.status,"REJECTED");
  assert.equal((rejected.result.issues as Json[])[0]?.code,"CAPABILITY_GAP_PURE_STAGE_UNBOUND");
  const format=h.requests[3]!.format as Json;
  const variant=(format.oneOf as Json[]).map(branch=>branch.properties as Json)
    .find(props=>(props.action_kind as Json).const==="DECLARE_CAPABILITY_GAP")!;
  const gapSchema=((variant.payload as Json).properties as Json).gap_spec as Json;
  const kinds=(gapSchema.oneOf as Json[]).map(branch=>((branch.properties as Json).kind as Json).const);
  assert.ok(kinds.includes("INPUT_FIELD_MISSING")&&kinds.includes("OBSERVATION_MISSING"));
  assert.ok(!kinds.includes("STAGE_MISSING"));
  await h.close(h.runtime);const resumed=await h.open();
  assert.deepEqual(cycle(await resumed.projection(h.runId)).selection,selected);
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const after=await resumed.projection(h.runId);
  assert.equal((after.review_repair as Json).attempts_used,1);
  assert.deepEqual(after.current_candidate_coverage,[]);
});

pgTest("能力缺口PG：已支持观察不能冒充缺项，重复主张耗尽原修正池且不改假设",async t=>{
  const falseGap=novel({kind:"OBSERVATION_MISSING",observation_field:"decision.eligibility"});
  const h=await harness(t,[direction(),readRule(),select(),falseGap,context=>{
    assert.equal((context.repair_focus as Json).next_planning_action,"PLAN_DRAFT");
    assert.equal(((context.repair_focus as Json).registered_observation as Json).observation_field,"decision.eligibility");
    assert.ok((context.allowed_actions as string[]).includes("PLAN_DRAFT"));
    assert.ok(!(context.allowed_actions as string[]).includes("READ"));
    assert.ok(!(context.allowed_actions as string[]).includes("DECLARE_CAPABILITY_GAP"));
    return falseGap;
  }],{model_calls:6,reads:2,no_progress:2,plan_repairs:1});
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const before=await h.runtime.projection(h.runId);
  const first=await step(h.runtime,h.runId);assert.equal(first.operation.status,"REJECTED");
  assert.ok((first.result.issues as Json[]).some(i=>i.code==="CAPABILITY_GAP_OBSERVATION_ALREADY_SUPPORTED"));
  await h.close(h.runtime);const resumed=await h.open();
  const duplicate=await step(resumed,h.runId);
  assert.equal(duplicate.operation.status,"REJECTED");
  assert.equal(duplicate.result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
  const variants=(h.requests[4]!.format as Json).oneOf as Json[];
  assert.ok(!variants.some(branch=>((branch.properties as Json).action_kind as Json).const==="DECLARE_CAPABILITY_GAP"));
  const after=await resumed.projection(h.runId);
  assert.equal(after.status,"STOPPED");assert.equal(after.stop_reason,"CHECK_REPAIR_LIMIT");
  assert.equal(after.model_calls_used,5);assert.equal((after.review_repair as Json).attempts_used,1);
  assert.deepEqual(after.hypotheses,before.hypotheses);assert.deepEqual(after.current_candidate_coverage,[]);
  await assert.rejects(resumed.decide(h.runId,command(after)));assert.equal(h.requests.length,5);
});

pgTest("能力缺口PG：合法的接口限制留作待审提案，不冒充业务证据或确认的全局缺口",async t=>{
  const h=await harness(t,[direction(),readRule(),novel({kind:"OBSERVATION_MISSING",observation_field:"contract_signature_audit"})]);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const registered=await step(h.runtime,h.runId),assessment=registered.result.capability_gap_assessment as Json;
  assert.equal(registered.result.status,"PROPOSED_ONLY");assert.equal(registered.result.trusted_capability_gap,false);
  assert.equal(assessment.status,"INTERFACE_LIMIT_IDENTIFIED");assert.equal(assessment.semantic_correctness,"NOT_ESTABLISHED");
  assert.equal(assessment.global_capability_gap_confirmed,false);assert.equal(assessment.execution_authorized,false);
  const after=await h.runtime.projection(h.runId);assert.equal(after.status,"BLOCKED");assert.equal(after.stop_reason,"CAPABILITY_GAP");
  assert.deepEqual(after.current_candidate_coverage,[]);assert.equal(after.model_calls_used,3);
});

pgTest("能力缺口PG：坏结构使用同一有限修正根，不能写入假设状态",async t=>{
  const malformed=novel({kind:"OBSERVATION_MISSING",observation_field:42});
  const h=await harness(t,[direction(),readRule(),select(),malformed,draft(),accept]);
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const invalid=await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)));
  assert.equal(invalid.status,"INVALID");const root="model-call:"+invalid.model_call_id;
  assert.equal(((await h.runtime.projection(h.runId)).review_repair as Json).root_proposal_id,root);
  assert.equal((await step(h.runtime,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const after=await h.runtime.projection(h.runId);assert.equal((after.review_repair as Json).attempts_used,1);
  assert.equal((after.review_repair as Json).root_proposal_id,root);assert.equal(h.requests.length,6);
});

pgTest("能力缺口PG：拒绝附带的假设改写，避免失败提案通过统一回写分支污染依据",async t=>{
  const attempt=novel({kind:"OBSERVATION_MISSING",observation_field:"contract_signature_audit"});
  attempt.hypothesis_updates=[{id:"H:acceptance",statement:"没有实验也已经证实",status:"SUPPORTED",evidence_refs:["diff:commercial.py"]}];
  const h=await harness(t,[direction(),readRule(),select(),attempt]);
  for(let i=0;i<3;i++)await step(h.runtime,h.runId);
  const before=await h.runtime.projection(h.runId);
  const denied=await step(h.runtime,h.runId);
  assert.equal(denied.operation.status,"REJECTED");assert.equal(denied.result.error_code,"CAPABILITY_GAP_HYPOTHESIS_UPDATE_NOT_ALLOWED");
  const after=await h.runtime.projection(h.runId);
  assert.deepEqual(after.hypotheses,before.hypotheses);assert.deepEqual(cycle(after).selection,cycle(before).selection);
  assert.equal(after.status,"ACTIVE");assert.equal((after.review_repair as Json).attempts_used,0);
});

function withStructure(input=bundle(),rows:Json[]=[{purpose:"protocol fixture only; no business conclusion"}]) {
  const change=input.changes[0]!,path=String(change.path);
  const originals=["baseline","candidate"].map(side=>input.materials.find(m=>m.material_ref===side+":commercial.py")!);
  const content=JSON.stringify({schema_version:1,parser:"python-ast-structure.v1",authority:"STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF",
    derived_sources:originals.map((m,i)=>({side:i?"candidate":"baseline",material_ref:m.material_ref,git_commit:m.git_commit,sha256:m.sha256}))})+
    '\n'+rows.map(row=>JSON.stringify(row)).join("\n");
  const structure={material_ref:"structure:commercial.py",kind:"STATIC_SOURCE_STRUCTURE",title:"协议结构夹具",path,
    git_commit:input.candidate_sha,content,sha256:sha(content)};
  Object.assign(change,{baseline_material_ref:originals[0]!.material_ref,candidate_material_ref:originals[1]!.material_ref,
    source_structure_material_ref:structure.material_ref});input.materials.push(structure);
  return {input,structure,content};
}

const invoiceKindInput = "commercial_source.invoice_link.native_invoice_kind";
function invoiceGuardFixture(allowed: string[]) {
  const input = bundle();
  const [rule, source, changed, diff] = input.materials;
  const baseValues = '"INITIAL", "RENEWAL"', headValues = allowed.map(value => JSON.stringify(value)).join(", ");
  const before = source!.content.split("\n");
  const index = before.findIndex(line => line.includes("native_invoice_kind") && line.includes(baseValues));
  assert.ok(index >= 0);
  const guard = before[index]!;
  const next = guard.replace(baseValues, headValues);
  assert.notEqual(next, guard);
  const after = [...before]; after[index] = next;
  changed!.content = after.join("\n"); changed!.sha256 = sha(changed!.content);
  diff!.content = "--- a/" + source!.path + "\n+++ b/" + source!.path +
    "\n@@ -" + (index + 1) + " +" + (index + 1) + " @@\n-" + guard + "\n+" + next + "\n";
  diff!.sha256 = sha(diff!.content);
  rule!.content = "终止关闭账单不能作为续期正例。初始账单必须保留本地实验映射。";
  rule!.sha256 = sha(rule!.content);
  const side = (name: string, values: string[]) => [
    { side: name, changed_source_lines: [index + 1], changes_truncated: false },
    { scope: "_assess", start_line: index - 10, end_line: index + 10, changed_lines: [index + 1] },
    { kind: "IF", line: index + 1, enclosing: [], expression_truncated: false,
      expression: "link.get('native_invoice_kind') not in {" + values.map(value => "'" + value + "'").join(", ") + "}" },
  ];
  // 原源码逐字核对。结构记录这里仅为协议夹具，真实装配器原件另外做离线回放。
  return withStructure(input, [...side("baseline", ["INITIAL", "RENEWAL"]), ...side("candidate", allowed)]);
}

test("原件对照可识别集合缩小和未登记的新成员；额外源变更退出窄化判断", () => {
  const narrowed = invoiceGuardFixture(["INITIAL"]);
  const impact = invoiceKindMembershipImpact(narrowed.structure, narrowed.input)!;
  assert.deepEqual((impact.plan_input_contrast as Json).distinguishing_values, ["RENEWAL"]);
  assert.deepEqual((impact.plan_input_contrast as Json).stable_control_values, ["INITIAL"]);
  const sourceBranch = (impact.plan_input_contrast as Json).source_branch as Json;
  assert.deepEqual(sourceBranch.changed_term_by_input, [
    {input_value:"RENEWAL",baseline_excluded_by_invoice_kind:false,candidate_excluded_by_invoice_kind:true},
    {input_value:"INITIAL",baseline_excluded_by_invoice_kind:false,candidate_excluded_by_invoice_kind:false},
  ]);
  assert.equal(sourceBranch.recorded_branch_body, 'missing.append("RENEWAL_INVOICE_MAPPING")');
  assert.equal(impact.business_outcome_observed, false);
  const expanded = invoiceGuardFixture(["INITIAL", "RENEWAL", "OTHER"]);
  const limit = invoiceKindMembershipImpact(expanded.structure, expanded.input)!;
  assert.equal(limit.plan_input_contrast, undefined);
  assert.equal((limit.known_contrast_limit as Json).required_value, "OTHER");
  narrowed.input.changes.push({ ...narrowed.input.changes[0]!, diff_material_ref: "diff:other" });
  assert.equal(invoiceKindMembershipImpact(narrowed.structure, narrowed.input), undefined);
  narrowed.input.changes.pop();
  const changed = narrowed.input.materials.find(row => row.kind === "CANDIDATE_SOURCE")!;
  changed.content += "# unrelated edited line\n";
  changed.sha256 = sha(changed.content);
  assert.equal(invoiceKindMembershipImpact(narrowed.structure, narrowed.input), undefined);
});

/** 使用版本化规则原件校验测试调用路径，保留协议夹具的人工 B/C 版本。 */
function registeredRuleExcerpt(rule: string, next: string): string {
  const rules = readFileSync(new URL("../../../business-source-pack/v1/policies/rules.md", import.meta.url), "utf8");
  return rules.slice(rules.indexOf(`## ${rule} `), rules.indexOf(`## ${next} `)).trimEnd() + "\n\n";
}

function registerCommercialRule(input: ReviewBundle, rule: "R1" | "R3", next: "R2" | "R4", statement: string) {
  const text = registeredRuleExcerpt(rule, next);
  const originalRule = input.materials.find(row => row.kind === "REGISTERED_RULE_EXCERPT")!;
  const material_ref = `rule:${rule}`;
  Object.assign(originalRule, { material_ref, content: text, sha256: sha(text) });
  input.requirement_refs = [rule];
  input.catalog.requirements = [{ id: rule, material_ref, source_ref: "rules" }];
  input.catalog.capabilities = [{ id: "probe.commercial_decision", requirement_refs: [rule], dispatch_enabled: false }];
  input.review_request = { ...input.review_request, requirements: [{ ...input.review_request.requirements[0]!,
    id: rule, material_ref, statement }] };
}

/** 第一条规则看起来有改动，第二条规则存在真正可区分的输入。两条规则均来自已登记原件。 */
function paymentStatusFixture() {
  const input = bundle();
  const [r4, baseline, candidate, diff] = input.materials;
  r4!.content = registeredRuleExcerpt("R4", "R5");
  r4!.sha256 = sha(r4!.content);
  const r2Text = registeredRuleExcerpt("R2", "R3");
  input.materials.push({ ...r4!, material_ref: "rule:R2", title: "窗口与申请时点", content: r2Text, sha256: sha(r2Text) });
  input.requirement_refs.push("R2");
  (input.catalog.requirements as Json[]).push({ id: "R2", material_ref: "rule:R2", source_ref: "rules" });
  (input.catalog.capabilities as Json[])[0]!.requirement_refs = ["R2", "R4"];
  input.review_request = { ...input.review_request, requirements: [
    { ...input.review_request.requirements[0]!, statement: "需要独立的模拟付款事实" },
    { ...input.review_request.requirements[0]!, id: "R2", material_ref: "rule:R2", statement: "保留申请窗口边界" },
  ] };
  const lines = baseline!.content.split("\n");
  const changed = [
    ['0 <= elapsed <= terms["window_seconds"]', '(0 <= elapsed and elapsed <= terms["window_seconds"])'],
    ['payment.get("status") == "PAID"', 'payment.get("status") in {"PAID", "UNPAID"}'],
  ].map(([before, after]) => {
    const index = lines.findIndex(line => line.includes(before!));
    assert.ok(index >= 0);
    return { line: index + 1, before: lines[index]!, after: lines[index]!.replace(before!, after!) };
  });
  candidate!.content = changed.reduce((value, row) => value.replace(row.before, row.after), baseline!.content);
  candidate!.sha256 = sha(candidate!.content);
  diff!.content = `--- a/${baseline!.path}\n+++ b/${baseline!.path}\n` +
    changed.map(({ line, before, after }) => `@@ -${line} +${line} @@\n-${before}\n+${after}\n`).join("");
  diff!.sha256 = sha(diff!.content);
  const start_line = lines.findIndex(line => line.startsWith("def _assess(")) + 1;
  const nextFunction = lines.findIndex((line, index) => index > start_line && line.startsWith("def "));
  const end_line = nextFunction < 0 ? lines.length : nextFunction;
  assert.ok(start_line > 0 && end_line > changed[1]!.line);
  return withStructure(input, ["baseline", "candidate"].flatMap(side => [
    { side, changed_source_lines: changed.map(row => row.line), changes_truncated: false },
    { scope: "_assess", start_line, end_line },
  ]));
}

test("付款集合变化优先于等价窗口重写，其余行为变化交回一般调查", () => {
  const { input, structure } = paymentStatusFixture();
  const impact = paymentStatusMembershipImpact(structure, input)!;
  assert.equal(impact.requirement_ref, "R4");
  assert.equal(impact.observation_field, "decision.billing_paid");
  assert.equal(impact.business_outcome_observed, false);
  assert.deepEqual((impact.equivalent_changes as Json[]).map(row => row.requirement_ref), ["R2"]);
  const contrast = impact.plan_input_contrast as Json;
  assert.deepEqual(contrast.distinguishing_values, ["UNPAID"]);
  assert.deepEqual(contrast.stable_control_values, ["PAID"]);
  const candidate = input.materials.find(material => material.kind === "CANDIDATE_SOURCE")!;
  // 多改一个行为条件时，不能继续把付款视作唯一应优先验证的操作。
  candidate.content = candidate.content.replace('instant(payment["paid_at"]) <= claimed', 'instant(payment["paid_at"]) < claimed');
  candidate.sha256 = sha(candidate.content);
  assert.equal(paymentStatusMembershipImpact(structure, input), undefined);
});

test("原件只交换已验证整数的等式操作数时，建议按同一工况比较 B/C", () => {
  const input = bundle();
  const [, baseline, candidate, diff] = input.materials;
  const equal = 'payment["amount_minor"] == context["billing"]["total_amount_cents"]';
  const swapped = 'context["billing"]["total_amount_cents"] == payment["amount_minor"]';
  const lines = baseline!.content.split("\n");
  const index = lines.findIndex(line => line.includes(equal));
  assert.ok(index > 0);
  const before = lines[index]!, after = before.replace(equal, swapped), line = index + 1;
  candidate!.content = baseline!.content.replace(before, after);
  candidate!.sha256 = sha(candidate!.content);
  diff!.content = `--- a/${baseline!.path}\n+++ b/${baseline!.path}\n@@ -${line} +${line} @@\n-${before}\n+${after}\n`;
  diff!.sha256 = sha(diff!.content);
  const start_line = lines.findIndex(text => text.startsWith("def _assess(")) + 1;
  const { structure } = withStructure(input, ["baseline", "candidate"].flatMap(side => [
    { side, changed_source_lines: [line], changes_truncated: false },
    { scope: "_assess", start_line, end_line: lines.length },
  ]));
  const impact = paymentAmountComparisonPreservation(structure, input)!;
  assert.equal(impact.kind, "PAYMENT_AMOUNT_EQUALITY_PRESERVATION");
  assert.equal(impact.business_outcome_observed, false);
  assert.equal((impact.preservation_check as Json).input_name, "commercial_source.payment.amount_minor");
  // 同一行改成上界，以及另行编辑付款日期界限，都会打破等价依据。
  const exchange = candidate!.content;
  for (const content of [exchange.replace(swapped, swapped.replace(" == ", " <= ")),
    exchange.replace('instant(payment["paid_at"]) <= claimed', 'instant(payment["paid_at"]) < claimed')]) {
    candidate!.content = content;
    candidate!.sha256 = sha(content);
    assert.equal(paymentAmountComparisonPreservation(structure, input), undefined);
  }
});

pgTest("多处改动PG：读到等价重写后仍须读付款规则、更新方向，再绑定实质变化的计划", async t => {
  const { input, structure } = paymentStatusFixture();
  const pickRule = (rule: string, statement: string) => ({
    ...direction(statement), requirement_refs: [rule],
    payload: { focus: "q:acceptance", focus_requirement_ref: rule },
  });
  const read = (ref: string, rule: string): Reply => view => {
    const item = (view.material_index as Json[]).find(row => row.material_ref === ref)!;
    return { ...decision("READ", { window_ref: (item.read_windows as Json[])[0]!.window_ref }), requirement_refs: [rule] };
  };
  const plan = draft({
    objective: "用相同发票的未付款和已付款记录核对资格所需的付款事实",
    inputs: [{ name: "commercial_source.payment.status", value: "UNPAID" }],
    control_inputs: [{ name: "commercial_source.payment.status", value: "PAID" }],
    expected_value: "null", expected_baseline: "null", expected_candidate: "true",
    change_reason: "新增 UNPAID 使付款分支可能记录无效付款。", control_reason: "PAID 在两版都满足同一条件。",
    control_comparisons: { baseline_primary_to_control: "DIFFERENT", candidate_primary_to_control: "SAME",
      control_between_versions: "SAME" },
  });
  delete ((plan.payload as Json).draft as Json).control_relation;
  const h = await harness(t, [pickRule("R2", "窗口比较的重写可能改变入界条件。"), read("rule:R2", "R2"),
    read(structure.material_ref, "R2"), read("rule:R4", "R4"), pickRule("R2", "尝试继续检查未变化的业务条件。"),
    pickRule("R4", "未付款记录可能进入付款成功分支。"),
    select({ changed_fields: ["status"], observation_field: "decision.billing_paid" }), plan, accept],
  { model_calls: 10, reads: 4, no_progress: 3, plan_repairs: 1 }, input);

  for (let i = 0; i < 3; i++) await step(h.runtime, h.runId);
  const context = async () => contextView(input, await h.runtime.projection(h.runId) as unknown as RunState);
  const beforePaymentRule = await context();
  const ruleRead = beforePaymentRule.investigation_focus as Json;
  assert.equal(ruleRead.status, "DIRECT_OBSERVATION_RULE_READ_REQUIRED");
  assert.deepEqual(ruleRead.restricted_material_refs, ["rule:R4"]);
  assert.ok(!(beforePaymentRule.allowed_actions as string[]).includes("SELECT_CAPABILITY"));

  await step(h.runtime, h.runId);
  const redirect = await context();
  assert.equal((redirect.investigation_focus as Json).status, "DIRECT_OBSERVATION_DIRECTION_REQUIRED");
  assert.deepEqual((redirect.investigation_focus as Json).direction_requirement_refs, ["R4"]);
  assert.ok((redirect.allowed_actions as string[]).includes("UPDATE_DIRECTION"));
  assert.ok(!(redirect.allowed_actions as string[]).includes("SELECT_CAPABILITY"));
  const redirectState = await h.runtime.projection(h.runId) as unknown as RunState;
  const wire = reviewModelSchema(input, redirectState, ["R2", "R4"]);
  const branch = (wire.oneOf as Json[]).map(row => row.properties as Json)
    .find(props => (props.action_kind as Json).const === "UPDATE_DIRECTION")!;
  assert.deepEqual(((branch.payload as Json).properties as Json).focus_requirement_ref, { type: "string", enum: ["R4"] });
  const rejected = await step(h.runtime, h.runId);
  assert.equal(rejected.result.error_code, "DIRECTION_DIRECT_OBSERVATION_REQUIRED");

  await step(h.runtime, h.runId);
  const focused = await h.runtime.projection(h.runId) as unknown as RunState;
  assert.deepEqual(selectionOptions(input, focused, ["R2", "R4"]).map(row => [row.requirements, row.fields]),
    [[["R4"], ["decision.billing_paid"]]]);
  assert.equal((await step(h.runtime, h.runId)).result.status, "CAPABILITY_SELECTED");
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  const final = await h.runtime.projection(h.runId);
  assert.deepEqual(final.current_candidate_coverage, []);
  assert.equal((final.final_eligibility as Json).eligible, false);
});

pgTest("装配可达性PG：共同覆盖订阅会提前返回，修正时保留原草案及预算", async t => {
  const unsupportedSubscription = { name: "subscription.external_subscription_id", value: "different-calibration-subscription" };
  const plan = draft();
  const masked = structuredClone(plan), value = (masked.payload as Json).draft as Json;
  (value.inputs as Json[]).push(unsupportedSubscription);
  (value.control_inputs as Json[]).push(unsupportedSubscription);
  const h = await harness(t, [direction(), readRule(), select(), masked, plan, accept],
    { model_calls: 7, reads: 2, no_progress: 3, plan_repairs: 1 });
  for (let i = 0; i < 3; i++) await step(h.runtime, h.runId);
  const rejected = await step(h.runtime, h.runId);
  assert.equal(rejected.result.status, "NEEDS_REVISION");
  const issues = rejected.result.issues as Json[];
  assert.deepEqual(issues.map(issue => issue.code), ["PLAN_BOTH_CASES_BLOCKED_BY_COMMERCIAL_SCOPE"]);
  assert.match(String(issues[0]!.message), /subscription_id/);
  const compiled = (rejected.result.binding as Json).compiled_plan as Json;

  // 某组有有效关联时仍允许做不匹配对照。顶层新增定义也不能套用原函数的证明。
  const withValidControl = structuredClone(compiled);
  withValidControl.control_context = structuredClone((capabilityContract.fixture as Json).context);
  assert.deepEqual(assessCommercialFixtureReachability(h.input, withValidControl), []);
  const reassigned = structuredClone(h.input);
  reassigned.materials.find(row => row.kind === "CANDIDATE_SOURCE")!.content += "\n_assess = another_assessment\n";
  assert.deepEqual(assessCommercialFixtureReachability(reassigned, compiled), []);

  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  const projection = await h.runtime.projection(h.runId);
  assert.equal((projection.review_repair as Json).attempts_used, 1);
  assert.deepEqual(projection.current_candidate_coverage, []);
  const persisted = (await h.runtime.store.pool.query<{ stored: string }>(
    "SELECT proposal->'payload'->'draft'->'inputs'->1->>'value' AS stored FROM verify_runtime.operations WHERE id=$1",
    [rejected.operation.operation_id])).rows[0]!;
  assert.equal(persisted.stored, unsupportedSubscription.value);
});

pgTest("付款时点PG：固定原申请并覆盖付款时间，规范断言仍须独立依据", async t => {
  const input = bundle();
  const [, baseline, candidate, diff] = input.materials;
  const previous = 'instant(payment["paid_at"]) <= claimed';
  const lines = baseline!.content.split("\n");
  const index = lines.findIndex(text=>text.includes(previous));
  assert.ok(index >= 0);
  const line=index+1, before=lines[index]!, after=before.replace(previous,'instant(payment["paid_at"]) < claimed');
  candidate!.content=baseline!.content.replace(before,after); candidate!.sha256=sha(candidate!.content);
  diff!.content=`--- a/${baseline!.path}\n+++ b/${baseline!.path}\n@@ -${line} +${line} @@\n-${before}\n+${after}\n`;
  diff!.sha256=sha(diff!.content);
  const start_line=lines.findIndex(text=>text.startsWith("def _assess("))+1;
  const {structure}=withStructure(input,["baseline","candidate"].flatMap(side=>[
    {side,changed_source_lines:[line],changes_truncated:false},
    {scope:"_assess",start_line,end_line:lines.length},
  ]));
  const impact=paymentTimeBoundaryImpact(structure,input)!;
  assert.equal(impact.business_outcome_observed,false);
  const contrast=impact.plan_input_contrast as Json;
  const main=new Date(String((contrast.distinguishing_values as string[])[0])).toISOString();
  const earlier=(contrast.stable_control_values as string[])[0]!;
  const makeDraft=(name: string)=>draft({
    objective:"核对付款与原始申请的等时点及更早付款。",
    inputs:[{name,value:main}],control_inputs:[{name,value:earlier}],
    observation_field:"decision.payment_simulated", expected_value:"true",
    expected_baseline:"true",expected_candidate:"false",forecast_relation:"DIFFERENT",control_relation:"DIFFERENT",
    change_reason:"候选将允许的等时点改成严格早于。",control_reason:"早一秒的付款满足两版时间条件。",
  });
  const readStructure:Reply=view=>{
    const material=(view.material_index as Json[]).find(row=>row.material_ref===structure.material_ref)!;
    return decision("READ",{window_ref:(material.read_windows as Json[])[0]!.window_ref});
  };
  const h=await harness(t,[direction("付款时间等于原申请时间时，两版可能给出不同结果。"),
    readRule(),readStructure,select({changed_fields:["claimed"],observation_field:"decision.payment_simulated"}),
    makeDraft("commercial_source.claim.claimed_at"),makeDraft("commercial_source.payment.paid_at"),accept],
  {model_calls:8,reads:3,no_progress:3,plan_repairs:1},input);
  for (let i=0;i<4;i++) await step(h.runtime,h.runId);
  const invalid=await step(h.runtime,h.runId);
  assert.equal(invalid.result.status,"NEEDS_REVISION");
  assert.ok((invalid.result.issues as Json[]).some(issue=>issue.code==="PLAN_MAIN_MISSES_EDITED_GUARD"));
  assert.equal((await step(h.runtime,h.runId)).result.status,"BOUND_PLAN");
  const projection=await h.runtime.projection(h.runId);
  assert.equal(sourceContrastAssertion(input,projectionState(projection),"diff:commercial.py",String(capabilityContract.capability_ref),
    "R4","decision.payment_simulated"),undefined);
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
});

function specialContractFixture(condition: string) {
  const operand = 'contract["terms"].get("special_terms")', before = "if " + operand + " is not False:";
  const input = bundle();
  const original = input.materials.find(row => row.kind === "BASELINE_SOURCE")!;
  const candidate = input.materials.find(row => row.kind === "CANDIDATE_SOURCE")!;
  const diff = input.materials.find(row => row.kind === "UNTRUSTED_DIFF")!;
  const line = original.content.split("\n").findIndex(row => row.includes(before)) + 1;
  const after = "if " + operand + " is " + condition + ":";
  assert.ok(line > 0);
  candidate.content = original.content.replace(before, after);
  candidate.sha256 = sha(candidate.content);
  diff.content = `--- a/${original.path}\n+++ b/${original.path}\n@@ -${line} +${line} @@\n-    ${before}\n+    ${after}\n`;
  diff.sha256 = sha(diff.content);
  registerCommercialRule(input, "R1", "R2", "保留特殊条款的补证要求");
  const side = (name: string, expression: string) => [
    { side: name, changed_source_lines: [line], changes_truncated: false },
    { scope: "_assess", start_line: line - 10, end_line: line + 1 },
    { kind: "IF", line, enclosing: [], expression_truncated: false, expression },
  ];
  return withStructure(input, [...side("baseline", before), ...side("candidate", after)]);
}

test("布尔域只在存在受影响值和稳定对照时收敛到原操作数", () => {
  const narrowed = specialContractFixture("None"), impact = contractBooleanGuardImpact(narrowed.structure, narrowed.input)!;
  const contrast = impact.plan_input_contrast as Json;
  assert.equal(impact.requirement_ref, "R1");
  assert.equal(impact.business_outcome_observed, false);
  assert.equal(contrast.input_name, "commercial_source.contracts.0.terms.special_terms");
  assert.deepEqual(contrast.distinguishing_values, ["true"]);
  assert.deepEqual(contrast.stable_control_values, ["false"]);
  assert.ok((contrast.observation_fields as string[]).includes("decision.missing_evidence"));
  assert.ok(!(contrast.observation_fields as string[]).includes("decision.proposed_action"));
  const proof = { capability_ref: String(capabilityContract.capability_ref), requirement_ref: "R1",
    input_name: String(contrast.input_name), distinguishing_values: ["true"] };
  assert.equal(bindCommercialContrastAssertion(narrowed.input, proof, "decision.contract_terms_match")?.expected_value,"false");
  assert.equal(bindCommercialContrastAssertion(narrowed.input, proof, "decision.missing_evidence")?.expected_value,"SPECIAL_CONTRACT_TERMS");
  assert.equal(bindCommercialContrastAssertion(narrowed.input, {...proof,distinguishing_values:["false"]}, "decision.contract_terms_match"),undefined);
  assert.equal(bindCommercialContrastAssertion(narrowed.input, proof, "decision.proposed_action"),undefined);
  const originalRule = narrowed.input.materials.find(row=>row.material_ref==="rule:R1")!;
  originalRule.content = originalRule.content.replace("人工补证", "自动适用");
  assert.equal(bindCommercialContrastAssertion(narrowed.input, proof, "decision.contract_terms_match"),undefined);
  for (const token of ["True", "False"]) {
    const other = specialContractFixture(token);
    assert.equal(contractBooleanGuardImpact(other.structure, other.input), undefined);
  }
});

const reconciliationInput = "commercial_source.coverage.reconciliation.matched";
const reconciliationComparisons = { baseline_primary_to_control: "DIFFERENT", candidate_primary_to_control: "SAME",
  control_between_versions: "SAME" } as const;

function usageGuardFixture(beforeTerm='if reconciliation.get("matched") is not True or receipt.get("service")',
  afterTerm='if receipt.get("service")') {
  const input = bundle();
  const original = input.materials.find(row => row.kind === "BASELINE_SOURCE")!;
  const candidate = input.materials.find(row => row.kind === "CANDIDATE_SOURCE")!;
  const diff = input.materials.find(row => row.kind === "UNTRUSTED_DIFF")!;
  const lines = original.content.split("\n"), line = lines.findIndex(row => row.startsWith("    " + beforeTerm)) + 1;
  const before = lines[line - 1]!, after = before.replace(beforeTerm, afterTerm);
  const reject = lines.indexOf("        return None", line) + 1;
  assert.ok(line > 0 && reject > line);
  candidate.content = original.content.replace(before, after);
  candidate.sha256 = sha(candidate.content);
  diff.content = `--- a/${original.path}\n+++ b/${original.path}\n@@ -${line} +${line} @@\n-${before}\n+${after}\n`;
  diff.sha256 = sha(diff.content);
  registerCommercialRule(input, "R3", "R4", "保留对账未确认时的用量证据要求");
  const side = (name: string, expression: string) => [
    { side: name, changed_source_lines: [line], changes_truncated: false },
    { scope: "_coverage_units", start_line: line - 12, end_line: line + 8 },
    { kind: "IF", line, enclosing: [], expression_truncated: false, expression },
    { kind: "RETURN", line: reject, enclosing: [{ branch: "IF_TRUE", line }], expression_truncated: false, expression: "None" },
  ];
  return withStructure(input, [...side("baseline", before), ...side("candidate", after)]);
}

test("用量对账只绑定可追溯的直接观察，有额外改动时回到一般影响分析", () => {
  const { input, structure } = usageGuardFixture();
  const impact = reconciliationGuardImpact(structure, input)!;
  const contrast = impact.plan_input_contrast as Json;
  assert.equal(impact.business_outcome_observed, false);
  assert.deepEqual(contrast.observation_fields, ["decision.missing_evidence", "decision.usage_units", "decision.usage_within_limit"]);
  assert.deepEqual(contrast.distinguishing_values, ["false"]);
  assert.deepEqual(contrast.stable_control_values, ["true"]);
  const proof = { capability_ref: String(capabilityContract.capability_ref), requirement_ref: "R3",
    input_name: reconciliationInput, distinguishing_values: ["false"] };
  assert.equal(bindCommercialContrastAssertion(input, proof, "decision.usage_within_limit")?.expected_value, "null");
  assert.equal(bindCommercialContrastAssertion(input, proof, "decision.workflow_revision"), undefined);
  const comparisons = assessPlanSemantics(input, { objective:"对账检查", requirement_ref:"R3", plan_semantics_version:2,
    forecast_relation:"DIFFERENT", control_relation:"SAME", control_comparisons:{...reconciliationComparisons,
      baseline_primary_to_control:"SAME"} }, {pureControlComparisons:true});
  assert.deepEqual(comparisons.issues.map(row=>row.code),["PLAN_CONTROL_COMPARISONS_CONFLICT"]);
  const changed = input.materials.find(row => row.kind === "CANDIDATE_SOURCE")!;
  changed.content = changed.content.replace('missing.append("USAGE_COMPLETENESS")', 'missing.append("OTHER")');
  changed.sha256 = sha(changed.content);
  assert.equal(reconciliationGuardImpact(structure, input), undefined);
});

test("有限枚举的等价写法不会制造新工况，集合扩展才改变用量状态的主组",()=>{
  const before='if coverage.get("status") != "SEALED"';
  const equivalent=usageGuardFixture(before,'if coverage.get("status") not in {"SEALED"}');
  assert.equal(coverageStatusMembershipImpact(equivalent.structure,equivalent.input),undefined);
  const expanded=usageGuardFixture(before,'if coverage.get("status") not in {"OPEN", "SEALED"}');
  const impact=coverageStatusMembershipImpact(expanded.structure,expanded.input)!;
  const contrast=impact.plan_input_contrast as Json;
  assert.deepEqual(contrast.distinguishing_values,["OPEN"]);
  assert.deepEqual(contrast.stable_control_values,["SEALED"]);
  assert.equal(contrast.preserve_fixture_defaults,true);
  assert.ok((contrast.observation_fields as string[]).includes("decision.usage_units"));
  assert.equal(impact.business_outcome_observed,false);
});

pgTest("用量对账PG：拒绝无关观察和共享输入，保留合法的空值断言与 B/C 预测", async t => {
  const { input, structure } = usageGuardFixture();
  input.planning_contracts!.push(phaseContract);
  (input.catalog.capabilities as Json[]).push({ id:phaseContract.capability_ref, requirement_refs:["R3"], dispatch_enabled:false });
  const read = (ref: string): Reply => view => {
    const item = (view.material_index as Json[]).find(row => row.material_ref === ref)!;
    return { ...decision("READ", { window_ref: (item.read_windows as Json[])[0]!.window_ref }), requirement_refs: ["R3"] };
  };
  const choose = (observation_field: string) => select({ requirement_ref: "R3", changed_fields: ["matched"], observation_field });
  const plan = (override: boolean) => {
    const shared = override ? [{ name: "billing.total_amount_cents", value: "101" }] : [];
    const proposal = draft({ objective: "核对对账标志未确认时是否错误地产出用量是否达标的结论",
      inputs: [...shared, { name: reconciliationInput, value: "false" }],
      control_inputs: [...shared, { name: reconciliationInput, value: "true" }],
      operator: "EQUALS", expected_value: "null",
      forecast_cases:{ baseline: { primary: "null", control: "true" }, candidate: { primary: "true", control: "true" } },
      control_reason: "对账已经确认的场景应在两版保持相同。", change_reason: "删除拒绝分支的一项条件可能让未核对的值进入用量限制判定。",
    });
    const wire = (proposal.payload as Json).draft as Json;
    for (const key of ["expected_baseline", "expected_candidate", "forecast_relation", "control_relation"]) delete wire[key];
    return proposal;
  };
  const initial = { ...direction("对账标志缺失时新版可能误用零值，确认的同一账期作对照。"), requirement_refs: ["R3"] };
  const finish: Reply = view => ({ ...accept(view), requirement_refs: ["R3"] });
  const h = await harness(t, [initial, read("rule:R3"), read(structure.material_ref), choose("decision.workflow_revision"),
    choose("decision.usage_within_limit"), plan(true), plan(false), finish],
  { model_calls: 8, reads: 2, no_progress: 3, plan_repairs: 2 }, input);
  for (let i = 0; i < 3; i++) await step(h.runtime, h.runId);
  const ready = await h.runtime.projection(h.runId) as unknown as RunState;
  assert.deepEqual(selectionOptions(input, ready, ["R3"]).filter(row=>row.capability_ref===capabilityContract.capability_ref)
    .flatMap(row => row.fields).sort(),
    ["decision.missing_evidence", "decision.usage_units", "decision.usage_within_limit"]);
  assert.ok(!(contextView(input,ready).allowed_actions as string[]).includes("NOVEL_CHECK"));
  const attemptedGap = parseReviewDecisionProposal({ ...decision("NOVEL_CHECK", { objective:"核对用量对账",
    capability_gap:"阶段合同未返回商业缺项", gap_spec:{ version:1, kind:"OBSERVATION_MISSING", requirement_ref:"R3",
      hypothesis_ref:"H:acceptance", diff_ref:"diff:commercial.py", capability_ref:phaseContract.capability_ref,
      observation_field:"decision.missing_evidence" } }), requirement_refs:["R3"],
    schema_version:3, proposal_id:randomUUID(), based_on_decision_revision:ready.decision_basis_revision,
    candidate_epoch:ready.candidate_epoch, context_view_ref:`context:${"a".repeat(64)}` });
  assert.equal(attemptedGap.action_kind,"NOVEL_CHECK");
  const gap = assessCapabilityGap(input,ready,attemptedGap,["R3"],new Set(["diff:commercial.py"]));
  assert.equal(gap.registered_observation?.capability_ref,capabilityContract.capability_ref);
  assert.deepEqual(gap.issues.map(row=>row.code),["CAPABILITY_GAP_ALTERNATE_CONTRAST_AVAILABLE"]);
  assert.deepEqual(((await step(h.runtime, h.runId)).result.issues as Json[]).map(row => row.code),
    ["SELECTION_OBSERVATION_MISSES_EDITED_GUARD"]);
  assert.equal((await step(h.runtime, h.runId)).result.status, "CAPABILITY_SELECTED");
  const selected = await h.runtime.projection(h.runId) as unknown as RunState;
  const definition = (reviewModelSchema(input, selected, ["R3"]).$defs as Json).planDraft as Json;
  const properties = (definition.oneOf as Json[])[0]!.properties as Json;
  assert.deepEqual(properties.expected_value, { const: "null" });
  assert.deepEqual(properties.shared_inputs, { const: [] });
  assert.ok(properties.forecast_cases);
  assert.equal(properties.control_comparisons, undefined);
  assert.equal(properties.control_relation,undefined);
  assert.deepEqual(((await step(h.runtime, h.runId)).result.issues as Json[]).map(row => row.code),
    ["PLAN_CONTRAST_REQUIRES_FIXED_FIXTURE"]);
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  assert.deepEqual((await h.runtime.projection(h.runId)).current_candidate_coverage, []);

  // 按正式交接使用只读账本截面；原接受、预测、对照与组件执行资格各自核对。
  const connection = await h.runtime.store.pool.connect();
  try {
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = await readPhasePreviewSnapshot(connection, h.runId);
    const expected = { run_id:h.runId, bundle_digest:snapshot.run.bundle_digest,
      baseline_sha:input.baseline_sha, candidate_sha:input.candidate_sha };
    const handoff = buildCommercialPlanHandoff(snapshot, expected);
    assert.equal(handoff.status, "COMMERCIAL_PLAN_REVALIDATED");
    assert.equal(handoff.binding.origins.length, 3);
    assert.equal(handoff.execution_authorized, false);
    assert.deepEqual(handoff.binding.control_comparisons,reconciliationComparisons);
    assert.deepEqual(handoff.binding.control_forecasts,{baseline:true,candidate:true});
    assert.deepEqual(handoff.binding.plan.assertions, [{ observation_ref: "primary", field: "decision.usage_within_limit",
      operator:"EQUALS", value:null, requirement_ref:"R3" }]);
    assert.throws(()=>buildCommercialPlanHandoff(snapshot,{...expected,candidate_sha:"0".repeat(40)}),
      /COMMERCIAL_HANDOFF_TASK_MISMATCH/);
    const stale = structuredClone(snapshot);
    stale.run.state.status = "STOPPED";
    assert.throws(()=>buildCommercialPlanHandoff(stale,expected), /COMMERCIAL_HANDOFF_NOT_ACCEPTED/);
    const changed = structuredClone(snapshot);
    const origin = changed.calls.find(call=>handoff.binding.origins[1]!.model_call_id===call.id)!;
    const raw = JSON.parse(origin.raw_response!);
    const body = JSON.parse(raw.message.content);
    body.payload.draft.forecast_cases.candidate.control="false";
    origin.raw_response=JSON.stringify({...raw,message:{...raw.message,content:JSON.stringify(body)}});
    assert.throws(()=>buildCommercialPlanHandoff(changed,expected), /COMMERCIAL_HANDOFF_MODEL_RESPONSE_MISMATCH/);
  } finally {
    await connection.query("ROLLBACK");
    connection.release();
  }
});

pgTest("布尔条件PG：从已读 R1 绑定主工况断言，错误期望可有限修正", async t => {
  const { input, structure } = specialContractFixture("None");
  const read = (ref:string):Reply => view => {
    const item = (view.material_index as Json[]).find(row=>row.material_ref===ref)!;
    return {...decision("READ",{window_ref:(item.read_windows as Json[])[0]!.window_ref}),requirement_refs:["R1"]};
  };
  const choose = select({ requirement_ref:"R1", changed_fields:["special_terms"], observation_field:"decision.contract_terms_match" });
  const initial = {...direction("特殊条款不再进入原补证分支，标准合同应保持"),requirement_refs:["R1"]};
  const assertion = (expected_value:string) => draft({
    objective:"区分特殊条款是否仍会触发补证",
    inputs:[{name:"commercial_source.contracts.0.terms.special_terms",value:"true"}],
    control_inputs:[{name:"commercial_source.contracts.0.terms.special_terms",value:"false"}],
    operator:"EQUALS",expected_value,expected_baseline:"false",expected_candidate:"true",control_relation:"SAME",
    control_reason:"标准合同分支在两版保持一致。",change_reason:"两版对 True 的身份比较结果不同。",
  });
  const finish:Reply = context => ({...accept(context),requirement_refs:["R1"]});
  const h = await harness(t,[initial,read("rule:R1"),read(structure.material_ref),choose,assertion("true"),assertion("false"),finish],
    {model_calls:7,reads:2,no_progress:3,plan_repairs:1},input);
  for(let i=0;i<4;i++)await step(h.runtime,h.runId);
  const state=await h.runtime.projection(h.runId) as unknown as RunState;
  const view=contextView(input,state);
  assert.equal((view.normative_assertions as Json[])[0]?.expected_value,"false");
  assert.ok(!(view.allowed_actions as string[]).includes("CLARIFY"));
  const rejected=await step(h.runtime,h.runId);
  assert.deepEqual((rejected.result.issues as Json[]).map(row=>row.code),["PLAN_CONTRAST_NORMATIVE_ASSERTION_MISMATCH"]);
  assert.equal((await step(h.runtime,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.model_calls_used,7);
  assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("选测实质PG：观察与主对照必须触及变化，拒绝、原提案和有限修正跨重启保留", async t => {
  const { input, structure } = invoiceGuardFixture(["INITIAL", "RENEWAL", "TERMINATION"]);
  const read = (ref: string): Reply => view => {
    const item = (view.material_index as Json[]).find(row => row.material_ref === ref)!;
    return decision("READ", { window_ref: (item.read_windows as Json[])[0]!.window_ref });
  };
  const choose = select({ changed_fields: ["native_invoice_kind"], observation_field: "decision.missing_evidence" });
  const plan = (main: string, varyOther: boolean) => draft({
    objective: "核对终止账单能否进入续期资格",
    inputs: [{ name: invoiceKindInput, value: main }],
    control_inputs: [{ name: invoiceKindInput, value: "RENEWAL" },
      ...(varyOther ? [{ name: "billing.total_amount_cents", value: "101" }] : [])],
    operator: "CONTAINS", expected_value: "RENEWAL_INVOICE_MAPPING", forecast_relation: varyOther ? "SAME" : "DIFFERENT",
    expected_baseline: varyOther ? ["diff:commercial.py"] : ["RENEWAL_INVOICE_MAPPING"],
    expected_candidate: varyOther ? ["diff:commercial.py"] : [],
    change_reason: "变化点是续期账单类型的集合，不是原申请时间。",
    control_reason: "用登记的续期账单作为两版可接受的发票映射对照。",
  });
  const h = await harness(t, [direction("续期发票类型放宽可能让关闭账单获得资格。"), read("rule:R4"),
    read(structure.material_ref), choose, plan("INITIAL", true), plan("TERMINATION", false), accept],
  { model_calls: 7, reads: 2, no_progress: 3, plan_repairs: 1 }, input);
  for (let i = 0; i < 3; i++) await step(h.runtime, h.runId);
  const state = await h.runtime.projection(h.runId) as unknown as RunState;
  const fields = selectionOptions(input, state, ["R4"]).flatMap(row => row.fields);
  assert.ok(fields.includes("decision.eligibility"));
  assert.equal(fields.includes("decision.within_window"), false);
  assert.ok(!(contextView(input,state).allowed_actions as string[]).includes("NOVEL_CHECK"));
  assert.equal((await step(h.runtime, h.runId)).result.status, "CAPABILITY_SELECTED");
  const schema = reviewModelSchema(input, await h.runtime.projection(h.runId) as unknown as RunState, ["R4"]);
  const pairs = ((schema.$defs as Json).pairedInput0 as Json).oneOf as Json[];
  assert.deepEqual(pairs.map(pair => pair.properties), [
    {name:{ const:invoiceKindInput },main_value:{ const:"TERMINATION" },control_value:{ enum:["INITIAL","RENEWAL"] }},
  ]);
  const definition = (schema.$defs as Json).planDraft as Json;
  const properties = (definition.oneOf as Json[])[0]!.properties as Json;
  const forecast = (properties.forecast_cases as Json).properties as Json;
  const primary = ((forecast.baseline as Json).properties as Json).primary as Json;
  const elements = primary.items as Json;
  assert.ok((elements.enum as string[]).includes("RENEWAL_INVOICE_MAPPING"));
  assert.ok(!(elements.enum as string[]).includes("diff:commercial.py"));
  const rejection = await step(h.runtime, h.runId);
  assert.equal(rejection.result.status, "NEEDS_REVISION");
  assert.deepEqual((rejection.result.issues as Json[]).map(issue => issue.code),
    ["PLAN_MAIN_MISSES_EDITED_GUARD", "PLAN_CONTRAST_ALTERS_OTHER_FACTS",
      "PLAN_OBSERVATION_MEMBER_OUTSIDE_REGISTERED_CODES", "PLAN_OBSERVATION_MEMBER_OUTSIDE_REGISTERED_CODES"]);
  assert.deepEqual((rejection.result.issues as Json[]).slice(-2).map(issue => issue.path),
    ["/payload/draft/expected_baseline", "/payload/draft/expected_candidate"]);
  await h.close(h.runtime);
  const resumed = await h.open();
  const revised = await step(resumed, h.runId);
  assert.equal(revised.result.status, "BOUND_PLAN");
  assert.equal(revised.result.execution_authorized, false);
  assert.equal((((revised.result.compiled_check as Json).check_spec as Json).change_relation as Json).expected_candidate, "[]");
  const review = contextView(input,await resumed.projection(h.runId) as unknown as RunState);
  assert.ok((review.allowed_actions as string[]).includes("SUBMIT_PLAN_FOR_REVIEW"));
  assert.ok(!(review.allowed_actions as string[]).includes("NOVEL_CHECK"));
  assert.equal((await step(resumed, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  const final = await resumed.projection(h.runId);
  assert.equal(final.model_calls_used, 7);
  assert.equal((final.review_repair as Json).attempts_used, 1);
  const captured = (await resumed.store.pool.query("SELECT raw_response,usage FROM verify_runtime.calls WHERE run_id=$1 ORDER BY created_at",
    [h.runId])).rows;
  assert.equal(captured.length, 7);
  assert.ok(captured[4]!.raw_response.includes("INITIAL"));
  const received = JSON.parse(JSON.parse(captured[5]!.raw_response).message.content);
  assert.deepEqual(received.payload.draft.expected_baseline, ["RENEWAL_INVOICE_MAPPING"]);
  assert.ok(captured[4]!.usage.output_tokens > 0);
  assert.deepEqual(final.current_candidate_coverage, []);
  assert.equal((final.final_eligibility as Json).eligible, false);
});

pgTest("窗口READ经真实HTTP和PG跨重启展开，持久化原始引用与准确来源回执",async t=>{
  const {input,structure,content}=withStructure();
  const readWindow=(ref:string):Reply=>context=>{
    const item=(context.material_index as Json[]).find(m=>m.material_ref===ref)!;
    const windows=item.read_windows as Json[];assert.equal(windows.length,1);
    return decision("READ",{window_ref:windows[0]!.window_ref});
  };
  const h=await harness(t,[direction(),readWindow("rule:R4"),readWindow(structure.material_ref),select(),draft(),accept],
    {model_calls:8,reads:3,no_progress:3,plan_repairs:2},input);
  await step(h.runtime,h.runId);
  const rule=await step(h.runtime,h.runId);
  assert.equal(rule.result.status,"COMPLETED");
  const before=contextView(input,await h.runtime.projection(h.runId) as unknown as RunState);
  assert.equal((before.investigation_focus as Json).status,"SOURCE_STRUCTURE_INVESTIGATION_REQUIRED");
  assert.ok(!(before.allowed_actions as string[]).includes("SELECT_CAPABILITY"));
  assert.ok(!(before.allowed_actions as string[]).includes("UPDATE_DIRECTION"));
  await h.close(h.runtime);const resumed=await h.open();
  const source=await step(resumed,h.runId);assert.equal(source.result.status,"COMPLETED");
  assert.equal((await step(resumed,h.runId)).result.status,"CAPABILITY_SELECTED");
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const calls=(await resumed.store.pool.query("SELECT raw_response,proposal,usage FROM verify_runtime.calls WHERE run_id=$1 AND proposal->>'action_kind'='READ' ORDER BY created_at",[h.runId])).rows;
  assert.equal(calls.length,2);
  for(const [index,call] of calls.entries()) {
    const wire=JSON.parse(JSON.parse(call.raw_response).message.content);
    assert.deepEqual(Object.keys(wire.payload),["window_ref"]);
    assert.equal(call.proposal.payload.window_ref,undefined);
    assert.equal(call.proposal.payload.material_ref,index===0?"rule:R4":structure.material_ref);
    assert.ok(call.usage.output_tokens>0,"所有原始调用及成本保留");
  }
  const state=(await resumed.store.pool.query("SELECT state FROM verify_runtime.runs WHERE id=$1",[h.runId])).rows[0].state as RunState;
  const receipt=state.read_receipts.find(r=>r.material_ref===structure.material_ref)!;
  assert.equal(receipt.source_sha256,structure.sha256);assert.equal(receipt.content,content);
  assert.equal(receipt.git_commit,input.candidate_sha);assert.equal(state.model_calls_used,6);
  assert.equal(state.reads_used,2);
  assert.deepEqual((await resumed.projection(h.runId)).current_candidate_coverage,[]);
});

pgTest("唯一前置READ：重复命令和重启复用原操作，选测保留真实模型额度",async t=>{
  const {input,structure}=withStructure();
  const focused={...direction(),payload:{focus_requirement_ref:"R4"}};
  const h=await harness(t,[focused,select(),draft(),accept],
    {model_calls:5,reads:2,no_progress:3,plan_repairs:1},input,{planningPrerequisiteReads:"SINGLE_WINDOW_V1"});
  const first = await step(h.runtime,h.runId);
  assert.equal((first.call.proposal as Json).action_kind,"UPDATE_DIRECTION");
  assert.equal(((first.call.proposal as Json).payload as Json).focus,"q:acceptance");
  const before=await h.runtime.projection(h.runId),read=command(before);
  const responses=await Promise.all([h.runtime.decide(h.runId,read),h.runtime.decide(h.runId,read)]);
  for(const response of responses){
    assert.equal(response.status,"PLANNING_PREREQUISITE_READ");
    assert.equal(response.operation_id,responses[0]!.operation_id);
    assert.equal(response.proposal,undefined);
  }
  const afterRule=await h.runtime.projection(h.runId);
  assert.equal(afterRule.model_calls_used,1);assert.equal(afterRule.reads_used,1);
  assert.equal(afterRule.no_progress,before.no_progress);
  assert.equal(cycle(afterRule).decisions_completed,cycle(before).decisions_completed);
  await h.close(h.runtime);const resumed=await h.open();
  assert.deepEqual(await resumed.decide(h.runId,read),{status:"PLANNING_PREREQUISITE_READ",
    operation_id:responses[0]!.operation_id,operation_status:"COMPLETED"});
  await assert.rejects(resumed.decide(h.runId,{...read,based_on_decision_revision:0}),/COMMAND_ID_CONFLICT/);
  const source=await resumed.decide(h.runId,command(afterRule));
  assert.equal(source.status,"PLANNING_PREREQUISITE_READ");assert.equal(source.operation_status,"COMPLETED");
  const beforeSelect=await resumed.projection(h.runId);
  assert.equal(beforeSelect.model_calls_used,1);assert.equal(beforeSelect.reads_used,2);
  const receipts=beforeSelect.read_receipts as Json[];
  assert.deepEqual(receipts.map(r=>[r.material_ref,r.read_origin,r.proves_current_business_behavior]),[
    ["rule:R4","PLANNING_PREREQUISITE",false],[structure.material_ref,"PLANNING_PREREQUISITE",false]]);
  assert.equal(receipts[1]!.source_sha256,structure.sha256);
  assert.equal(receipts[1]!.content,structure.content);
  assert.equal(h.requests.length,1);
  assert.equal((await step(resumed,h.runId)).result.status,"CAPABILITY_SELECTED");
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await resumed.projection(h.runId);
  assert.equal(final.model_calls_used,4);assert.equal(final.reads_used,2);
  assert.equal(cycle(final).decisions_completed,4);assert.deepEqual(final.current_candidate_coverage,[]);
  const saved=await resumed.store.pool.query(`SELECT o.id, b.status FROM verify_runtime.operations o
    JOIN verify_runtime.outbox b ON b.id=o.id WHERE o.run_id=$1 AND o.proposal->>'origin'='PLANNING_PREREQUISITE'`,[h.runId]);
  assert.deepEqual(saved.rows.map(row=>row.id).sort(),[responses[0]!.operation_id,source.operation_id].sort());
  assert.ok(saved.rows.every(row=>row.status==="DONE"));
});

pgTest("唯一前置READ：多窗口交回Agent，读取不足时保留剩余原件",async t=>{
  const input=bundle(),rule=input.materials.find(m=>m.material_ref==="rule:R4")!;
  rule.content=Array.from({length:201},(_,index)=>`规则细节 ${index+1}`).join("\n");
  rule.sha256=sha(rule.content);
  const focused={...direction(),payload:{focus:"q:acceptance",focus_requirement_ref:"R4"}};
  const h=await harness(t,[focused,ctx=>{
    const windows=(ctx.material_index as Json[]).find(row=>row.material_ref==="rule:R4")!.read_windows as Json[];
    assert.equal(windows.length,2);
    return decision("READ",{window_ref:windows[0]!.window_ref});
  }],{model_calls:6,reads:1,no_progress:3,plan_repairs:1},input,{planningPrerequisiteReads:"SINGLE_WINDOW_V1"});
  await step(h.runtime,h.runId);
  const read=await step(h.runtime,h.runId);
  assert.equal(read.result.status,"COMPLETED");assert.equal(read.result.read_origin,undefined);
  const current=await h.runtime.projection(h.runId);
  assert.equal(current.model_calls_used,2);assert.equal(current.reads_used,1);
  assert.equal((contextView(input,current as unknown as RunState).investigation_focus as Json).status,"FOCUSED_RULE_READ_REQUIRED");
  assert.deepEqual(current.current_candidate_coverage,[]);
});

pgTest("模型 UNKNOWN 保留经真实READ核对的接口限制，重启不补发和不授予业务结论",async t=>{
  const input=bundle();
  const baseline=input.materials.find(m=>m.material_ref==="baseline:commercial.py")!;
  const head=input.materials.find(m=>m.material_ref==="candidate:commercial.py")!;
  const match='start <= instant(row["occurred_at"]) <= end';
  const changed=match.replace("<= end","< end");
  assert.equal(baseline.content.split(match).length,2);
  head.content=baseline.content.replace(match,changed);head.sha256=sha(head.content);
  const diff=input.materials.find(m=>m.material_ref==="diff:commercial.py")!;
  diff.content=`-${match}\n+${changed}`;diff.sha256=sha(diff.content);
  const rule=input.materials.find(m=>m.material_ref==="rule:R4")!;
  Object.assign(rule,{material_ref:"rule:R3",content:"保留经核对的用量明细范围，原申请时点的事件也计入。"});
  rule.sha256=sha(rule.content);
  input.requirement_refs=["R3"];
  input.catalog.requirements=[{id:"R3",material_ref:rule.material_ref,source_ref:"rules"}];
  input.review_request={...input.review_request,requirements:[{...input.review_request.requirements[0]!,
    id:"R3",material_ref:rule.material_ref,statement:rule.content}]};
  input.planning_contracts=[capabilityContract,phaseContract];
  const line=baseline.content.split("\n").findIndex(body=>body.includes(match))+1;
  const rawRange=(side:string,source:string)=>[{side,changes_truncated:false,changed_source_lines:[line]},
    {scope:"_coverage_units",start_line:line-5,end_line:line+18},
    {kind:"ASSIGN",line,expression:`selected = sum((number(row['units']) for row in expected if ${source.replaceAll('"',"'")}), Decimal(0))`,
      expression_truncated:false,enclosing:[]}];
  const {structure}=withStructure(input,[...rawRange("baseline",match),...rawRange("candidate",changed)]);
  const focus={...direction("原申请时点的用量可能被排除。"),requirement_refs:["R3"]};
  const read={...decision("READ",{material_ref:rule.material_ref,start_line:1,end_line:1}),requirement_refs:["R3"]};
  const h=await harness(t,[focus,read,null],{model_calls:6,reads:3,no_progress:3,plan_repairs:1},input,
    {planningPrerequisiteReads:"SINGLE_WINDOW_V1"});
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const structureRead=await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)));
  assert.equal(structureRead.status,"PLANNING_PREREQUISITE_READ");
  assert.equal(structureRead.operation_status,"COMPLETED");
  const decisionCommand=command(await h.runtime.projection(h.runId));
  const interruption=await h.runtime.decide(h.runId,decisionCommand);
  assert.equal(interruption.status,"UNKNOWN");
  await h.close(h.runtime);const resumed=await h.open();
  const after=await resumed.projection(h.runId),gaps=after.registered_contrast_limitations as Json[];
  assert.equal(after.stop_reason,"MODEL_EXECUTION_UNCERTAIN");
  assert.equal(gaps.length,1);assert.equal(gaps[0]!.requirement_ref,"R3");
  assert.equal(gaps[0]!.business_outcome_observed,false);
  const limits=gaps[0]!.registered_interface_limits as Json[];
  assert.equal(limits.length,2);
  assert.ok(limits.every(row=>row.source_sha256===structure.sha256));
  assert.equal((await resumed.decide(h.runId,decisionCommand)).model_call_id,interruption.model_call_id);
  assert.equal(h.requests.length,3);
  assert.deepEqual(after.current_candidate_coverage,[]);
  assert.equal((after.final_eligibility as Json).eligible,false);
  const e=(await resumed.store.pool.query(`SELECT payload FROM verify_runtime.events WHERE run_id=$1 AND kind='MODEL_UNKNOWN'`,[h.runId])).rows;
  assert.equal(e.length,1);assert.deepEqual(e[0]!.payload.registered_contrast_limitations,gaps);
});

pgTest("能力优先PG：结构错误以原调用为根跨重启修正，与后续计划错误共用额度",async t=>{
  const malformed=select({changed_fields:"accepted_at"});
  delete (((malformed.payload as Json).selection) as Json).reachability_reason;
  const h=await harness(t,[direction(),readRule(),malformed,select(),draft({control_inputs:[]}),draft(),accept]);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const invalid=await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)));
  assert.equal(invalid.status,"INVALID");
  const before=await h.runtime.projection(h.runId), root="model-call:"+String(invalid.model_call_id);
  assert.equal((before.review_repair as Json).root_proposal_id,root);
  const issues=(before.latest_feedback as Json).validation_issues as Json[];
  assert.ok(issues.some(i=>i.expected_type === "array" && i.path === "/payload/selection/changed_fields"));
  assert.ok(issues.some(i=>i.missing_field === "reachability_reason"));
  await h.close(h.runtime);const resumed=await h.open();
  assert.equal((await step(resumed,h.runId)).result.status,"CAPABILITY_SELECTED");
  assert.equal((await step(resumed,h.runId)).result.status,"NEEDS_REVISION");
  assert.equal((await step(resumed,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(resumed,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await resumed.projection(h.runId), repair=final.review_repair as Json;
  assert.equal(repair.root_proposal_id,root);assert.equal(repair.attempts_used,2);
  assert.equal(final.model_calls_used,7);assert.deepEqual(final.current_candidate_coverage,[]);
  const saved=(await resumed.store.pool.query("SELECT raw_response,proposal,usage FROM verify_runtime.calls WHERE id=$1",[invalid.model_call_id])).rows[0];
  assert.equal(saved.proposal,null);assert.equal(saved.usage.output_tokens,40);
  assert.equal(JSON.parse(JSON.parse(saved.raw_response).message.content).payload.selection.changed_fields,"accepted_at");
});

pgTest("能力优先PG：重复结构错误耗尽原修正池，身份覆盖不得开启修正",async t=>{
  await t.test("错误结构次数有界",async sub=>{
    const bad=select({changed_fields:"accepted_at"});
    const h=await harness(sub,[direction(),readRule(),bad,bad,bad],{model_calls:10,reads:3,no_progress:2,plan_repairs:2});
    await step(h.runtime,h.runId);await step(h.runtime,h.runId);
    for(let i=0;i<3;i++) assert.equal((await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)))).status,"INVALID");
    const final=await h.runtime.projection(h.runId);
    assert.equal(final.stop_reason,"CHECK_REPAIR_LIMIT");assert.equal((final.review_repair as Json).attempts_used,2);
    assert.equal(final.model_calls_used,5);assert.equal((final.review_repair as Json).status,"EXHAUSTED");
  });
  await t.test("身份覆盖没有修正权",async sub=>{
    const h=await harness(sub,[direction(),readRule(),{...select(),candidate_epoch:99}]);
    await step(h.runtime,h.runId);await step(h.runtime,h.runId);
    assert.equal((await h.runtime.decide(h.runId,command(await h.runtime.projection(h.runId)))).status,"INVALID");
    const final=await h.runtime.projection(h.runId);
    assert.equal(final.review_repair,undefined);assert.equal(final.candidate_epoch,1);
  });
});

pgTest("能力优先PG：选择→草案→重启后接受；原响应不含的身份仅在提案中展开", async t => {
  const h = await harness(t, [direction(), readRule(), select(), draft(), accept]);
  await step(h.runtime, h.runId); await step(h.runtime, h.runId);
  const chosen = await step(h.runtime, h.runId);
  assert.equal(chosen.result.status, "CAPABILITY_SELECTED");
  const selected = cycle(await h.runtime.projection(h.runId)).selection as Json;
  assert.equal(selected.ref, chosen.result.selection_ref); assert.equal(selected.digest, chosen.result.selection_digest);
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  await h.close(h.runtime); const resumed = await h.open();
  const before = await resumed.projection(h.runId);
  assert.equal(before.review_planning_mode, "CAPABILITY_FIRST");
  assert.deepEqual(cycle(before).selection, selected);
  const accepted = await step(resumed, h.runId);
  assert.equal(accepted.result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  assert.equal((accepted.call.proposal as Json).context_view_ref, before.context_view_ref, "收口预留不能改变本次选择与草案依据");
  const final = await resumed.projection(h.runId);
  assert.equal(final.status, "PLANNED"); assert.equal(final.model_calls_used, 5); assert.equal(final.review_close_calls_reserved, 1);
  assert.deepEqual(final.current_candidate_coverage, []); assert.equal((final.final_eligibility as Json).eligible, false);
  const rows = (await resumed.store.pool.query("SELECT raw_response,proposal,usage FROM verify_runtime.calls WHERE run_id=$1 AND proposal->>'action_kind' IN ('SELECT_CAPABILITY','PLAN_DRAFT') ORDER BY created_at,id", [h.runId])).rows;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const raw = JSON.parse(JSON.parse(row.raw_response).message.content) as Json;
    assert.equal(raw.requirement_refs, undefined); assert.equal(raw.hypothesis_refs, undefined);
    assert.equal(raw.hypothesis_updates, undefined); assert.deepEqual(row.proposal.hypothesis_updates, []);
    assert.deepEqual(row.proposal.requirement_refs, ["R4"]); assert.deepEqual(row.proposal.hypothesis_refs, ["H:acceptance"]);
    assert.deepEqual(row.usage, { prompt_tokens: 100, output_tokens: 40, cost: null, cost_basis: "LOCAL_NO_PROVIDER_BILL" });
    if (row.proposal.action_kind === "PLAN_DRAFT") {
      const original = (raw.payload as Json).draft as Json, expanded = row.proposal.payload.draft;
      for (const key of ["selection_ref", "selection_digest", "capability_ref", "requirement_ref", "diff_ref", "changed_fields", "observation_field"])
        assert.equal(original[key], undefined, key);
      assert.equal(expanded.selection_ref, selected.ref); assert.equal(expanded.selection_digest, selected.digest);
      assert.equal(expanded.observation_field, "decision.eligibility");
    }
  }
});

pgTest("能力优先PG：引用错误与草案缺项共用修正根，选择成功不重置已用次数", async t => {
  const h = await harness(t, [direction(), readRule(), select({ hypothesis_ref: "rule:R4" }), select(), draft({ control_inputs: [] }), draft(), accept]);
  await step(h.runtime, h.runId); await step(h.runtime, h.runId);
  const rejected = await step(h.runtime, h.runId);
  assert.equal(rejected.operation.status, "REJECTED");
  assert.equal(rejected.result.error_code, "HYPOTHESIS_REFERENCE_INVALID");
  const root = (rejected.call.proposal as Json).proposal_id;
  let repair = (await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(repair.root_proposal_id, root); assert.equal(repair.attempts_used, 0);
  assert.equal((await step(h.runtime, h.runId)).result.status, "CAPABILITY_SELECTED");
  repair = (await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(repair.status, "SATISFIED"); assert.equal(repair.attempts_used, 1); assert.equal(repair.root_proposal_id, root);
  assert.equal((await step(h.runtime, h.runId)).result.status, "NEEDS_REVISION");
  repair = (await h.runtime.projection(h.runId)).review_repair as Json;
  assert.equal(repair.status, "PENDING"); assert.equal(repair.attempts_used, 1); assert.equal(repair.root_proposal_id, root);
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  const final = await h.runtime.projection(h.runId);
  assert.equal(final.model_calls_used, 7); assert.equal(final.review_close_calls_reserved, 1);
  assert.equal((final.review_repair as Json).attempts_used, 2); assert.equal((final.review_repair as Json).root_proposal_id, root);
});

pgTest("能力优先PG：用完修正后重选、重启不能续杯，传输重放仍返回原拒绝", async t => {
  const wrong = () => select({ hypothesis_ref: "rule:R4" });
  const h = await harness(t, [direction(), readRule(), wrong(), wrong(), wrong()]);
  await step(h.runtime, h.runId); await step(h.runtime, h.runId); await step(h.runtime, h.runId); await step(h.runtime, h.runId);
  const last = await step(h.runtime, h.runId);
  const stopped = await h.runtime.projection(h.runId);
  assert.equal(stopped.status, "STOPPED"); assert.equal(stopped.stop_reason, "CHECK_REPAIR_LIMIT");
  assert.equal((stopped.review_repair as Json).attempts_used, 2);
  await h.close(h.runtime); const resumed = await h.open();
  const repeated = await resumed.submit(h.runId, last.call.proposal);
  assert.equal(repeated.operation_id, last.operation.operation_id);
  assert.equal(repeated.status, "REJECTED");
  await assert.rejects(resumed.decide(h.runId, command(await resumed.projection(h.runId))), /RUN_NOT_ACTIVE/);
  assert.equal(h.requests.length, 5); assert.equal((await resumed.projection(h.runId)).model_calls_used, 5);
});

pgTest("能力优先PG：新读取或假设变化都使选择与旧草案失效", async t => {
  for (const cause of ["READ", "UPDATE_DIRECTION"] as const) await t.test(cause, async sub => {
    const replies: Reply[] = [direction(), readRule(), select(), draft()];
    const h = await harness(sub, replies, { model_calls: 12, reads: 4, no_progress: 3, plan_repairs: 2 });
    for (let i = 0; i < 4; i++) await step(h.runtime, h.runId);
    const old = cycle(await h.runtime.projection(h.runId)).draft as Json;
    replies.push(cause === "READ" ? decision("READ", { material_ref: "baseline:commercial.py", start_line: 1, end_line: 1 })
      : direction("新的解释仍需检验接受时点，但原选择依据中的假设已经改变。"));
    replies.push(decision("ACCEPT_PLAN", { draft_ref: old.ref, draft_digest: old.digest }));
    await step(h.runtime, h.runId);
    const rejected = await step(h.runtime, h.runId);
    assert.equal(rejected.operation.status, "REJECTED"); assert.equal(rejected.result.error_code, "PLAN_BASIS_STALE");
    const after = await h.runtime.projection(h.runId);
    assert.equal(after.status, "ACTIVE"); assert.equal(after.review_repair, undefined, "过期依据不是可续杯的格式修正");
    assert.deepEqual(after.current_candidate_coverage, []);
  });
});

pgTest("能力优先PG：相同证据下重选产生新身份，旧草案也不能接受", async t => {
  const replies: Reply[] = [direction(), readRule(), select(), draft(), reopen("CAPABILITY",["/changed_fields"]),select({changed_fields:["renewed"]})];
  const h = await harness(t, replies, { model_calls: 12, reads: 3, no_progress: 3, plan_repairs: 2 });
  await step(h.runtime, h.runId); await step(h.runtime, h.runId); await step(h.runtime, h.runId); await step(h.runtime, h.runId);
  const before = await h.runtime.projection(h.runId), oldSelection = cycle(before).selection as Json, oldPlan = cycle(before).draft as Json;
  await step(h.runtime, h.runId);
  await step(h.runtime, h.runId);
  const replaced = cycle(await h.runtime.projection(h.runId)).selection as Json;
  assert.equal(replaced.basis_digest, oldSelection.basis_digest, "该反例不能依赖来源/假设变化使旧计划自然过期");
  assert.notEqual(replaced.ref, oldSelection.ref);
  replies.push(decision("ACCEPT_PLAN", { draft_ref: oldPlan.ref, draft_digest: oldPlan.digest }), draft(), accept);
  const rejected = await step(h.runtime, h.runId);
  assert.equal(rejected.operation.status, "REJECTED");
  assert.ok(["PLAN_SELECTION_STALE", "PLAN_REFERENCE_INVALID", "REVIEW_ACTION_NOT_AVAILABLE"].includes(String(rejected.result.error_code)));
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
  const final = await h.runtime.projection(h.runId), currentPlan = cycle(final).draft as Json;
  assert.notEqual(currentPlan.digest, oldPlan.digest);
  assert.equal((((currentPlan.proposal as Json).payload as Json).draft as Json).selection_ref, replaced.ref);
});

pgTest("主图审查PG：重复草案或重选被拒绝，当前计划仍可经明确审查接受",async t=>{
  for(const repeated of [draft,select]) await t.test(repeated.name,async sub=>{
    const h=await harness(sub,[direction(),readRule(),select(),draft(),repeated(),accept],{model_calls:10,reads:3,no_progress:3,plan_repairs:2});
    for(let i=0;i<4;i++) await step(h.runtime,h.runId);
    const old=cycle(await h.runtime.projection(h.runId)).draft as Json;
    const rejected=await step(h.runtime,h.runId);
    assert.equal(rejected.result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
    assert.equal((cycle(await h.runtime.projection(h.runId)).draft as Json).ref,old.ref);
    const accepted=await step(h.runtime,h.runId);
    assert.equal(accepted.result.status,"PLAN_ACCEPTED_FOR_REVIEW");
    const semantics=accepted.result.planning_semantics as Json;
    assert.equal((semantics.requirement_intent as Json).kind,"PRESERVE");
    assert.equal((semantics.forecast as Json).relation,"DIFFERENT");
    assert.deepEqual((await h.runtime.projection(h.runId)).current_candidate_coverage,[]);
  });
});

pgTest("主图调查PG：可读规则未调查时不能直接交给人，拒绝后仍能读取并完成计划",async t=>{
  const h=await harness(t,[direction(),decision("CLARIFY",{question:"现成规则要求如何判断？"}),readRule(),select(),draft(),accept],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2});
  await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
  assert.equal((await h.runtime.projection(h.runId)).status,"ACTIVE");
  for(let i=0;i<4;i++) await step(h.runtime,h.runId);
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.status,"PLANNED");assert.equal(final.model_calls_used,6);
  assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("原草案审查PG：撤回错误缺口保留原计划与拒绝，在同一修正池内跨重启接受",async t=>{
  const h=await harness(t,[direction(),readRule(),select(),draft(),
    novel({kind:"OBSERVATION_MISSING",observation_field:"decision.eligibility"}),accept],
    {model_calls:8,reads:3,no_progress:2,plan_repairs:1});
  for(let i=0;i<4;i++)await step(h.runtime,h.runId);
  const original=(cycle(await h.runtime.projection(h.runId)).draft as Json);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.status,"NEEDS_REVISION");
  const pending=await h.runtime.projection(h.runId);
  assert.equal((pending.review_repair as Json).attempts_used,0);
  await h.close(h.runtime);const resumed=await h.open();
  const accepted=await step(resumed,h.runId);
  assert.equal(accepted.result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  assert.equal((accepted.result.repair_resolution as Json).original_plan_ref,original.ref);
  const final=await resumed.projection(h.runId);
  assert.equal(final.status,"PLANNED");assert.equal(cycle(final).accepted_plan_ref,original.ref);
  assert.equal((cycle(final).draft as Json).digest,original.digest);
  assert.equal((final.review_repair as Json).status,"SATISFIED");assert.equal((final.review_repair as Json).attempts_used,1);
  assert.equal(cycle(final).repair_calls_used,1);assert.equal(final.model_calls_used,6);
  const operations=final.operations as Json[];
  assert.equal(operations.filter(op=>op.action_kind==="PLAN_DRAFT").length,1,"无需通过重写已有工作伪造进展");
  assert.equal(operations.find(op=>op.action_kind==="NOVEL_CHECK")!.status,"REJECTED");
  assert.deepEqual(final.current_candidate_coverage,[]);assert.equal((final.final_eligibility as Json).eligible,false);
  const again=await resumed.projection(h.runId);assert.equal(again.model_calls_used,6);assert.equal(h.requests.length,6);
});

pgTest("原草案审查PG：纠错中取得新材料后，不能接受已过期计划",async t=>{
  let original:Json;
  const h=await harness(t,[direction(),readRule(),select(),draft(),
    novel({kind:"OBSERVATION_MISSING",observation_field:"decision.eligibility"}),
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1}),
    ()=>decision("ACCEPT_PLAN",{draft_ref:original.ref,draft_digest:original.digest})],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<4;i++)await step(h.runtime,h.runId);
  original=cycle(await h.runtime.projection(h.runId)).draft as Json;
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.error_code,"PLAN_BASIS_STALE");
  const final=await h.runtime.projection(h.runId);
  assert.equal(cycle(final).accepted_plan_ref,undefined);assert.notEqual(final.status,"PLANNED");
  assert.deepEqual(final.current_candidate_coverage,[]);
});

function boundPhaseFixture() {
  // 固定回复仅验证协议，不以本夹具的选择或计划评价模型选测质量。
  const input=JSON.parse(JSON.stringify(bundle()).replaceAll("R4","R6")) as ReviewBundle;
  input.planning_contracts=[phaseContract];
  Object.assign(input.materials.find(m=>m.material_ref==="rule:R6")!,{
    content:phaseAssertionPolicy.source_fragment,sha256:phaseAssertionPolicy.source_fragment_sha256});
  const phase=(value:Json)=>JSON.parse(JSON.stringify(value).replaceAll("R4","R6")) as Json;
  const read=phase(readRule());(read.payload as Json).end_line=String(phaseAssertionPolicy.source_fragment).split("\n").length;
  const selection=phase(select({capability_ref:phaseContract.capability_ref,observation_field:"new_job_created"}));
  const plan=phase(draft({inputs:[{name:"case",value:"late_usage"}],control_inputs:[{name:"case",value:"post_claim_usage"}],
    phase_stages:phaseContract.stages,expected_value:"true",expected_baseline:"true",expected_candidate:"false",control_relation:"SAME"}));
  return { input, read, selection, plan, phase };
}

pgTest("阶段时序PG：提前取值的重放被拒绝，跨重启登记实际缺少的调用",async t=>{
  const { input, read, phase }=boundPhaseFixture();
  const selection=phase(select({capability_ref:phaseContract.capability_ref,
    observation_field:"retry_reused",after_stage_ref:"observe.j2"}));
  const missing=phase(novel({kind:"STAGE_MISSING",capability_ref:phaseContract.capability_ref,
    stage_ref:"retry",after_stage_ref:"observe.j2"}));
  missing.action_kind="DECLARE_CAPABILITY_GAP";
  const h=await harness(t,[phase(direction("创建 J2 后原键可能返回另一个 Job。")),read,selection,missing],
    {model_calls:7,reads:2,no_progress:3,plan_repairs:1},input);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.status,"NEEDS_REVISION");
  assert.equal((rejected.result.issues as Json[])[0]?.code,"SELECTION_OBSERVATION_TOO_EARLY");
  const sent=(index:number)=>JSON.parse(((h.requests[index]!.messages as Json[])[1]!.content) as string).context_view as Json;
  assert.equal(sent(0).model_context_projection,"INVESTIGATION_NAVIGATION_V1");
  assert.equal(((sent(0).capability_catalog as Json[])[0]!).fixture_inputs,undefined);
  assert.ok(((sent(2).capability_catalog as Json[])[0]!).fixture_inputs,"开放选测后模型重新取得实际工况");
  assert.match(JSON.stringify(h.requests[2]!.format),/after_stage_ref/);
  await h.close(h.runtime);const renewed=await h.open();
  const recorded=await step(renewed,h.runId);
  assert.equal(recorded.result.status,"PROPOSED_ONLY");
  const binding=(recorded.result.capability_gap_assessment as Json).binding as Json;
  assert.deepEqual(binding.stage_scope,{stage_ref:"retry",after_stage_ref:"observe.j2",registered_stage_order:phaseContract.stages});
  const final=await renewed.projection(h.runId);
  assert.equal(final.stop_reason,"CAPABILITY_GAP");
  assert.equal((final.review_repair as Json).attempts_used,1);
  assert.equal(final.model_calls_used,4);
  assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("澄清范围PG：准确断言与草案不代替实测，拒绝泛泛澄清后可跨重启停止",async t=>{
  const { input, read, selection, plan, phase } = boundPhaseFixture();
  const h=await harness(t,[phase(direction()),read,selection,plan,
    phase(decision("CLARIFY",{question:"变更后的逻辑是否影响重试与重新评估行为？"})),
    phase(decision("STOP",{reason:"仍未获得候选实测证据，本轮停止，不接受实验或候选。"}))],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2},input);
  for(let i=0;i<4;i++)await step(h.runtime,h.runId);
  const view=await h.runtime.projection(h.runId);
  assert.equal(cycle(view).draft && (cycle(view).draft as Json).status,"BOUND_PLAN");
  assert.equal((await step(h.runtime,h.runId)).result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
  const context=JSON.parse((h.requests[4]!.messages as Json[])[1]!.content as string).context_view as Json;
  assert.ok(!(context.allowed_actions as string[]).includes("CLARIFY"));
  assert.ok((context.allowed_actions as string[]).includes("STOP"));
  await h.close(h.runtime);const resumed=await h.open();
  await step(resumed,h.runId);
  const final=await resumed.projection(h.runId);
  assert.equal(final.status,"STOPPED");assert.equal(cycle(final).accepted_plan_ref,undefined);
  assert.equal(final.model_calls_used,6);assert.deepEqual(final.current_candidate_coverage,[]);
  assert.equal((final.final_eligibility as Json).eligible,false);
  const call=(await resumed.store.pool.query("SELECT raw_response,proposal FROM verify_runtime.calls WHERE run_id=$1 AND proposal->>'action_kind'='CLARIFY'",[h.runId])).rows[0]!;
  assert.equal(call.proposal.payload.question,"变更后的逻辑是否影响重试与重新评估行为？");
  assert.equal(JSON.parse(JSON.parse(call.raw_response).message.content).action_kind,"CLARIFY");
});

pgTest("收口投影PG：保留同一草案和身份，跨重启只消费已结算调用", async t => {
  const { input, read, selection, plan, phase } = boundPhaseFixture();
  ((selection.payload as Json).selection as Json).after_stage_ref="seal";
  const h = await harness(t, [phase(direction()), read, selection, plan,
    view => phase({...accept(view),action_kind:"SUBMIT_PLAN_FOR_REVIEW"})],
    { model_calls: 7, reads: 2, no_progress: 3, plan_repairs: 2 }, input);
  for (let i = 0; i < 4; i++) await step(h.runtime, h.runId);

  const before = await h.runtime.projection(h.runId);
  assert.deepEqual((cycle(before).selection as Json).observation_timing,{capture_stage:"reevaluate",after_stage_ref:"seal"});
  const full = contextView(h.input, before as unknown as RunState);
  const call = await h.runtime.decide(h.runId, command(before));
  assert.equal(call.status, "COMPLETED");
  assert.equal((call.proposal as Json).context_view_ref, before.context_view_ref);
  const wire = h.requests.at(-1)!;
  const body = JSON.parse((wire.messages as Json[])[1]!.content as string);
  const projected = body.context_view;
  assert.equal(body.execution_limits.decision_phase, "REVIEW_CLOSE");
  assert.deepEqual(projected.allowed_actions, ["SUBMIT_PLAN_FOR_REVIEW", "STOP"]);
  assert.equal(projected.plan_review.experiment_state, "AWAITING_INDEPENDENT_EXECUTION");
  assert.equal(projected.plan_review.dispatch_authorized, false);
  assert.ok(((wire.format as Json).oneOf as Json[]).some(variant=>
    ((variant.properties as Json).action_kind as Json).const==="SUBMIT_PLAN_FOR_REVIEW"));
  assert.equal((call.proposal as Json).action_kind, "ACCEPT_PLAN");
  assert.equal(projected.model_context_projection, boundPlanCloseContextVersion);
  assert.deepEqual(projected.review_cycle, full.review_cycle);
  assert.deepEqual(projected.read_receipts, full.read_receipts);
  assert.deepEqual(projected.normative_assertions, full.normative_assertions);
  const receipt = (await h.runtime.store.pool.query(
    "SELECT payload FROM verify_runtime.events WHERE run_id=$1 AND kind='MODEL_RESERVED' ORDER BY seq DESC LIMIT 1",
    [h.runId])).rows[0]!.payload;
  assert.equal(receipt.model_context_projection.version, boundPlanCloseContextVersion);
  assert.ok(receipt.model_context_projection.projected_bytes < receipt.model_context_projection.full_bytes);
  assert.equal(receipt.request_bytes_sha256, sha(JSON.stringify(wire)));
  const {raw_response}=(await h.runtime.store.pool.query(
    "SELECT raw_response FROM verify_runtime.calls WHERE id=$1",[call.model_call_id])).rows[0]!;
  assert.equal(JSON.parse(JSON.parse(raw_response).message.content).action_kind, "SUBMIT_PLAN_FOR_REVIEW");

  await h.close(h.runtime);
  const resumed = await h.open();
  const cached = await resumed.decide(h.runId, command(before));
  assert.equal(cached.model_call_id, call.model_call_id);
  assert.equal(h.requests.length, 5);
  const accepted = await resumed.submit(h.runId, cached.proposal);
  assert.equal((accepted.result as Json).status, "PLAN_ACCEPTED_FOR_REVIEW");
  const final = await resumed.projection(h.runId);
  assert.equal(final.status, "PLANNED");
  assert.deepEqual(final.current_candidate_coverage, []);
  assert.equal((final.final_eligibility as Json).eligible, false);
});

pgTest("澄清范围PG：复合规则真实歧义保留，空范围拒绝后可明确请求人员决定",async t=>{
  const noScope=decision("CLARIFY",{question:"合同接受状态字段的适用含义需要确认。"});noScope.requirement_refs=[];
  const h=await harness(t,[direction(),readRule(),noScope,
    decision("CLARIFY",{question:"请确认合同接受时间相等时是否仍适用本条规则。"})],
    {model_calls:7,reads:2,no_progress:3,plan_repairs:2});
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.error_code,"CLARIFICATION_REQUIREMENT_SCOPE_REQUIRED");
  assert.match(String(rejected.result.correction),/clarification_policy.targets/);
  await step(h.runtime,h.runId);
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.status,"BLOCKED");assert.equal(final.stop_reason,"CLARIFICATION_REQUIRED");
  assert.equal(final.model_calls_used,4);assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("成对因素PG：原wire保留；同值仍拒绝，模型改变控制值后才形成可接受计划",async t=>{
  const paired = (control:string) => {
    const value=draft(),fields=(value.payload as Json).draft as Json;
    delete fields.inputs;delete fields.control_inputs;
    Object.assign(fields,{input_encoding:"PAIRED_OVERRIDES_V1",shared_inputs:[],input_contrasts:[{
      name:"commercial_source.contracts.0.acceptance.accepted_at",main_value:"2026-11-05T00:00:00Z",control_value:control}]});
    return value;
  };
  const h=await harness(t,[direction(),readRule(),select(),paired("2026-11-05T00:00:00Z"),paired("2026-11-01T00:00:00Z"),accept],
    {model_calls:7,reads:2,no_progress:3,plan_repairs:2});
  for(let i=0;i<3;i++) await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId);
  assert.equal(rejected.result.status,"NEEDS_REVISION");
  assert.ok((rejected.result.issues as Json[]).some(issue=>issue.code==="CONTROL_NOT_DISTINGUISHABLE"));
  assert.equal((await step(h.runtime,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const calls=(await h.runtime.store.pool.query("SELECT raw_response,proposal,usage FROM verify_runtime.calls WHERE run_id=$1 AND proposal->>'action_kind'='PLAN_DRAFT' ORDER BY created_at",[h.runId])).rows;
  assert.equal(calls.length,2);
  for(const call of calls){
    const wire=JSON.parse(JSON.parse(call.raw_response).message.content).payload.draft;
    assert.equal(wire.input_encoding,"PAIRED_OVERRIDES_V1");assert.equal(wire.inputs,undefined);
    const expanded=call.proposal.payload.draft;
    assert.deepEqual(expanded.inputs,[{name:wire.input_contrasts[0].name,value:wire.input_contrasts[0].main_value}]);
    assert.deepEqual(expanded.control_inputs,[{name:wire.input_contrasts[0].name,value:wire.input_contrasts[0].control_value}]);
    assert.equal(expanded.input_encoding,undefined);assert.ok(call.usage.output_tokens>0);
  }
  const final=await h.runtime.projection(h.runId);
  assert.equal(final.model_calls_used,6);assert.deepEqual(final.current_candidate_coverage,[]);
});

pgTest("主图重开PG：跨重启幂等，不退额度；修改后重新绑定并接受",async t=>{
  const h=await harness(t,[direction(),readRule(),select(),draft(),reopen("PLAN",["/inputs"]),
    draft({inputs:[{name:"commercial_source.contracts.0.acceptance.accepted_at",value:"2026-11-04T00:00:00Z"}]}),accept],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2});
  for(let i=0;i<4;i++) await step(h.runtime,h.runId);
  const old=cycle(await h.runtime.projection(h.runId)).draft as Json;
  const opened=await step(h.runtime,h.runId);
  assert.equal(opened.result.status,"PLANNING_REOPENED");
  await h.close(h.runtime);const resumed=await h.open();
  const before=await resumed.projection(h.runId);
  const duplicate=await resumed.submit(h.runId,opened.call.proposal);
  assert.equal(duplicate.operation_id,opened.operation.operation_id);
  const after=await resumed.projection(h.runId);
  assert.equal(after.model_calls_used,before.model_calls_used);assert.equal(cycle(after).reopen_count,1);
  assert.equal((cycle(after).draft as Json).ref,old.ref,"旧原件仍有身份，不被覆盖成新计划");
  assert.equal((cycle(after).draft as Json).status,"REOPENED");
  await step(resumed,h.runId);await step(resumed,h.runId);
  assert.equal((await resumed.projection(h.runId)).status,"PLANNED");
});

pgTest("主图重开PG：复制同一草案不构成新进展，最终受无进展限制停止",async t=>{
  const h=await harness(t,[direction(),readRule(),select(),draft(),reopen("PLAN",["/inputs"]),draft()],
    {model_calls:10,reads:3,no_progress:2,plan_repairs:2});
  for(let i=0;i<6;i++) await step(h.runtime,h.runId);
  const stopped=await h.runtime.projection(h.runId);
  assert.equal(stopped.status,"STOPPED");assert.equal(stopped.stop_reason,"NO_PROGRESS_LIMIT");
  assert.equal(cycle(stopped).accepted_plan_ref,undefined);
});

pgTest("能力优先PG：显式改写选择字段保留原文并拒绝，不能静默修成合法值", async t => {
  const h = await harness(t, [direction(), readRule(), select(), draft({ observation_field: "decision.reason_codes" }), draft(), accept]);
  await step(h.runtime, h.runId); await step(h.runtime, h.runId); await step(h.runtime, h.runId);
  const rejected = await step(h.runtime, h.runId);
  assert.equal(rejected.operation.status, "REJECTED"); assert.equal(rejected.result.error_code, "PLAN_SELECTION_BINDING_MISMATCH");
  assert.equal((((rejected.call.proposal as Json).payload as Json).draft as Json).observation_field, "decision.reason_codes");
  const saved = (await h.runtime.store.pool.query("SELECT raw_response FROM verify_runtime.calls WHERE id=$1", [rejected.call.model_call_id])).rows[0];
  assert.equal(JSON.parse(JSON.parse(saved.raw_response).message.content).payload.draft.observation_field, "decision.reason_codes");
  assert.equal((await step(h.runtime, h.runId)).result.status, "BOUND_PLAN");
  assert.equal((await step(h.runtime, h.runId)).result.status, "PLAN_ACCEPTED_FOR_REVIEW");
});

pgTest("能力优先PG：默认模式不可被 Bundle/模型改写，可信配置切换也不能继续原 Run", async t => {
  const input = Object.assign(bundle(), { review_planning_mode: "DIRECT_DRAFT" });
  const h = await harness(t, [{ ...direction(), review_planning_mode: "DIRECT_DRAFT" }], undefined, input);
  const before = await h.runtime.projection(h.runId);
  assert.equal(before.review_planning_mode, "CAPABILITY_FIRST");
  const invalid = await h.runtime.decide(h.runId, command(before));
  assert.equal(invalid.status, "INVALID");
  const after = await h.runtime.projection(h.runId);
  assert.equal(after.review_planning_mode, "CAPABILITY_FIRST");
  const comparator = await h.open({ reviewPlanningMode: "DIRECT_DRAFT" });
  await assert.rejects(comparator.decide(h.runId, command(after)), /CONFIG_DRIFT/);
  await assert.rejects(comparator.acceptRun(h.input, h.token, h.limits, h.runId), /RUN_IDENTITY_CONFLICT/);
  assert.equal(h.requests.length, 1); assert.equal((await h.runtime.projection(h.runId)).model_calls_used, 1);
});


/** 两处本地合成变化分别形成假设；不借评测样本或候选执行结果决定哪个实验正确。 */
function groundingFixture(): { input: ReviewBundle; initial: Json } {
  const input = bundle(), path = "services/genai-support-sut/src/genai_support/handoff.py";
  const content = `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-cutoff = renewed\n+cutoff = claimed\n`;
  input.changes.push({ path, diff_material_ref:"diff:handoff.py" });
  input.materials.push({ material_ref:"diff:handoff.py",kind:"UNTRUSTED_DIFF",title:"本地协议夹具的第二处变化",
    git_commit:input.candidate_sha,path,content,sha256:sha(content) });
  const initial = direction();
  (initial.hypothesis_updates as Json[]).push({ id:"H:handoff",status:"OPEN",
    statement:"调用方的截止点变化可能影响传递给商业模块的事实。",evidence_refs:["diff:handoff.py"] });
  return { input, initial };
}
function groundHandoff(overrides: Json = {}): Json {
  return { ...direction(),hypothesis_refs:["H:handoff"],hypothesis_updates:[{
    id:"H:handoff",status:"OPEN",statement:"需同时检验调用方截止点及商业模块接受时间边界的关联。",
    evidence_refs:["diff:handoff.py","diff:commercial.py"],...overrides }] };
}
const projectionState = (projection: Json): RunState => projection as unknown as RunState;

pgTest("能力优先PG：定向假设修正跨重启保留原额度，并使旧选择与草案失效", async t => {
  const f = groundingFixture();
  const replies: Reply[] = [f.initial,readRule(),select(),draft(),reopen("CAPABILITY",["/hypothesis_ref"]),select({ hypothesis_ref:"H:handoff" }),
    groundHandoff(),select({ hypothesis_ref:"H:handoff" }),draft(),context=>({...accept(context),hypothesis_refs:["H:handoff"]})];
  const h = await harness(t,replies,{model_calls:12,reads:3,no_progress:3,plan_repairs:2},f.input);
  for (let i=0;i<4;i++) await step(h.runtime,h.runId);
  const before = await h.runtime.projection(h.runId);
  const oldSelection = cycle(before).selection as Json, oldDraft = cycle(before).draft as Json;
  assert.equal((await step(h.runtime,h.runId)).result.status,"PLANNING_REOPENED");
  const rejected = await step(h.runtime,h.runId), root = (rejected.call.proposal as Json).proposal_id;
  assert.deepEqual((rejected.result.issues as Json[]).map(issue=>issue.code),["SELECTION_HYPOTHESIS_NOT_CHANGE_GROUNDED"]);
  assert.deepEqual(rejected.result.hypothesis_grounding,{hypothesis_ref:"H:handoff",diff_ref:"diff:commercial.py"});
  await h.close(h.runtime);const resumed=await h.open();
  const pending=await resumed.projection(h.runId), repair=pending.review_repair as Json;
  assert.equal(repair.root_proposal_id,root);assert.equal(repair.attempts_used,0);
  assert.deepEqual(repair.hypothesis_grounding,rejected.result.hypothesis_grounding);
  assert.ok(allowedReviewActions(h.input,projectionState(pending),["R4"]).includes("UPDATE_DIRECTION"));
  const updated=await step(resumed,h.runId);
  assert.equal(updated.result.status,"DIRECTION_UPDATED");
  assert.equal((updated.call.proposal as Json).context_view_ref,pending.context_view_ref,"修正预留递增次数不能改变同次 context 身份");
  const requestContext=JSON.parse((h.requests[6]!.messages as Json[])[1]!.content as string).context_view as Json;
  const target=(requestContext.review_repair as Json).hypothesis_grounding as Json;
  assert.equal(target.hypothesis_ref,"H:handoff");assert.equal(target.diff_ref,"diff:commercial.py");
  assert.ok(String(target.purpose).includes("same repair allowance"),"恢复目标来自持续账本，不能只依赖临时反馈");
  const after=await resumed.projection(h.runId), afterRepair=after.review_repair as Json;
  assert.equal(afterRepair.status,"PENDING");assert.equal(afterRepair.root_proposal_id,root);assert.equal(afterRepair.attempts_used,1);
  assert.equal(afterRepair.hypothesis_grounding,undefined,"一次定向更新后入口关闭，不给重复改写假设留循环");
  assert.equal(currentSelection(h.input,projectionState(after)),undefined);
  assert.equal(currentPlanReady(h.input,projectionState(after)),false);
  assert.equal(cycle(after).selection && (cycle(after).selection as Json).ref,oldSelection.ref,"保留旧工作产物供审计，而不是删除以掩盖过期");
  assert.equal((cycle(after).draft as Json).ref,oldDraft.ref);
  assert.ok(!allowedReviewActions(h.input,projectionState(after),["R4"]).includes("UPDATE_DIRECTION"));
  assert.ok(!allowedReviewActions(h.input,projectionState(after),["R4"]).includes("ACCEPT_PLAN"));
  await h.close(resumed);const restarted=await h.open();
  assert.equal(((await restarted.projection(h.runId)).review_repair as Json).attempts_used,1);
  assert.equal((await step(restarted,h.runId)).result.status,"CAPABILITY_SELECTED");
  const selected=await restarted.projection(h.runId), satisfied=selected.review_repair as Json;
  assert.equal(satisfied.status,"SATISFIED");assert.equal(satisfied.attempts_used,2);assert.equal(satisfied.root_proposal_id,root);
  assert.notEqual((cycle(selected).selection as Json).ref,oldSelection.ref);
  assert.equal((await step(restarted,h.runId)).result.status,"BOUND_PLAN");
  assert.equal((await step(restarted,h.runId)).result.status,"PLAN_ACCEPTED_FOR_REVIEW");
  const final=await restarted.projection(h.runId);
  assert.equal(final.model_calls_used,10);assert.equal((final.review_repair as Json).attempts_used,2);
  assert.equal((final.review_repair as Json).root_proposal_id,root);assert.deepEqual(final.current_candidate_coverage,[]);
  assert.equal((final.final_eligibility as Json).eligible,false);
});

pgTest("能力优先PG：定向修正不能改其他假设、漏掉目标diff或关闭假设；拒绝也扣同一额度", async t => {
  const cases: [string,Json][] = [["其他假设",groundHandoff({id:"H:acceptance"})],
    ["缺少目标差异",groundHandoff({evidence_refs:["diff:handoff.py"]})],
    ["擅自确认假设",groundHandoff({status:"SUPPORTED"})]];
  for (const [name,invalid] of cases) await t.test(name,async sub=>{
    const f=groundingFixture();
    const h=await harness(sub,[f.initial,readRule(),select({hypothesis_ref:"H:handoff"}),invalid,invalid],
      {model_calls:10,reads:3,no_progress:3,plan_repairs:2},f.input);
    await step(h.runtime,h.runId);await step(h.runtime,h.runId);
    const rejection=await step(h.runtime,h.runId), root=(rejection.call.proposal as Json).proposal_id;
    const original=(await h.runtime.projection(h.runId)).hypotheses;
    const wrong=await step(h.runtime,h.runId);
    assert.equal(wrong.operation.status,"REJECTED");assert.equal(wrong.result.error_code,"HYPOTHESIS_GROUNDING_REPAIR_SCOPE_INVALID");
    assert.deepEqual((await h.runtime.projection(h.runId)).hypotheses,original,"拒绝的更新不得进入假设账本");
    await h.close(h.runtime);const resumed=await h.open();
    assert.equal(((await resumed.projection(h.runId)).review_repair as Json).attempts_used,1);
    await step(resumed,h.runId);
    const stopped=await resumed.projection(h.runId), repair=stopped.review_repair as Json;
    assert.equal(stopped.status,"STOPPED");assert.equal(stopped.stop_reason,"CHECK_REPAIR_LIMIT");
    assert.equal(repair.root_proposal_id,root);assert.equal(repair.attempts_used,2);assert.equal(stopped.model_calls_used,5);
    assert.deepEqual(stopped.hypotheses,original);
    await assert.rejects(resumed.decide(h.runId,command(stopped)),/RUN_NOT_ACTIVE/);
    assert.equal(h.requests.length,5);
  });
});

pgTest("能力优先PG：其他选择错误不开放方向更新，不能借修正状态重新解释假设", async t=>{
  const h=await harness(t,[direction(),readRule(),select({hypothesis_ref:"rule:R4"}),direction()]);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const pending=await h.runtime.projection(h.runId);
  assert.equal((pending.review_repair as Json).hypothesis_grounding,undefined);
  assert.ok(!allowedReviewActions(h.input,projectionState(pending),["R4"]).includes("UPDATE_DIRECTION"));
  const refused=await step(h.runtime,h.runId);
  assert.equal(refused.operation.status,"REJECTED");assert.equal(refused.result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
  const after=await h.runtime.projection(h.runId);
  assert.equal((after.review_repair as Json).attempts_used,1);assert.deepEqual(after.hypotheses,pending.hypotheses);
});


pgTest("能力优先PG：READ覆盖临时反馈后仍保留定向修正范围，读取继续消耗原池", async t=>{
  const f=groundingFixture();
  const h=await harness(t,[f.initial,readRule(),select({hypothesis_ref:"H:handoff"}),
    decision("READ",{material_ref:"baseline:commercial.py",start_line:1,end_line:1}),groundHandoff()],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2},f.input);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId),root=(rejected.call.proposal as Json).proposal_id;
  await step(h.runtime,h.runId);
  const read=await h.runtime.projection(h.runId), repair=read.review_repair as Json;
  assert.equal(repair.root_proposal_id,root);assert.equal(repair.attempts_used,1);
  assert.equal((read.latest_feedback as Json).hypothesis_grounding,undefined,"READ回执已经覆盖临时选择反馈");
  assert.deepEqual(repair.hypothesis_grounding,{hypothesis_ref:"H:handoff",diff_ref:"diff:commercial.py"});
  await h.close(h.runtime);const resumed=await h.open();
  assert.ok(allowedReviewActions(h.input,projectionState(await resumed.projection(h.runId)),["R4"]).includes("UPDATE_DIRECTION"));
  assert.equal((await step(resumed,h.runId)).result.status,"DIRECTION_UPDATED");
  const after=await resumed.projection(h.runId);
  assert.equal((after.review_repair as Json).root_proposal_id,root);assert.equal((after.review_repair as Json).attempts_used,2);
  assert.equal((after.review_repair as Json).hypothesis_grounding,undefined);
  assert.equal(after.status,"STOPPED");assert.equal(after.stop_reason,"CHECK_REPAIR_LIMIT");
  assert.equal(after.model_calls_used,5,"READ与方向修正用完两次额度，不能再免费补一次选择");
  await assert.rejects(resumed.decide(h.runId,command(after)),/RUN_NOT_ACTIVE/);
});

pgTest("能力优先PG：改选已有合格假设会清除旧修正目标，后续草案错误不能重新开放它", async t=>{
  const f=groundingFixture();
  const h=await harness(t,[f.initial,readRule(),select({hypothesis_ref:"H:handoff"}),select(),draft({control_inputs:[]}),groundHandoff()],
    {model_calls:10,reads:3,no_progress:3,plan_repairs:2},f.input);
  await step(h.runtime,h.runId);await step(h.runtime,h.runId);
  const rejected=await step(h.runtime,h.runId),root=(rejected.call.proposal as Json).proposal_id;
  assert.ok(rejected.result.hypothesis_grounding);
  assert.equal((await step(h.runtime,h.runId)).result.status,"CAPABILITY_SELECTED");
  const selected=await h.runtime.projection(h.runId), satisfied=selected.review_repair as Json;
  assert.equal(satisfied.status,"SATISFIED");assert.equal(satisfied.root_proposal_id,root);assert.equal(satisfied.attempts_used,1);
  assert.equal(satisfied.hypothesis_grounding,undefined);
  assert.equal((await step(h.runtime,h.runId)).result.status,"NEEDS_REVISION");
  const pending=await h.runtime.projection(h.runId), repair=pending.review_repair as Json;
  assert.equal(repair.status,"PENDING");assert.equal(repair.root_proposal_id,root);assert.equal(repair.attempts_used,1);
  assert.equal(repair.hypothesis_grounding,undefined);
  assert.ok(!allowedReviewActions(h.input,projectionState(pending),["R4"]).includes("UPDATE_DIRECTION"));
  const refused=await step(h.runtime,h.runId);
  assert.equal(refused.result.error_code,"REVIEW_ACTION_NOT_AVAILABLE");
  const stopped=await h.runtime.projection(h.runId);
  assert.equal(stopped.stop_reason,"CHECK_REPAIR_LIMIT");assert.equal((stopped.review_repair as Json).attempts_used,2);
  assert.equal((stopped.review_repair as Json).root_proposal_id,root);
});
