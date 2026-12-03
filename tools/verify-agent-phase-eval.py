#!/usr/bin/env python3
"""独立 SUT 的新版本变化 → 真实 Agent 规划 → 隔离的关系见证。

prepare 创建准确 Git 版本对和不含答案的模型输入；evaluate 只读取已接受的原计划。
见证解释实际 admit 中两个赋值表达式，并使用归档真实上下文的稳定事实摘要。
它不是完整微服务执行，不产生新候选覆盖；归档仅提供合成回放输入，绝不继承 PASS。
"""
from __future__ import annotations
import argparse
import ast
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.registry.release_assembler import assemble_review_request

BASE = "76076dd17368a8cf5627e45758db25300b2a2bd2"
SOURCE = "src/genai_support/integrations/persistence.py"
ARCHIVE = ROOT / "artifacts/phase-experiments/evidphase20261126a1/execution-snapshot/005-execution-result.private.json"
ORIGIN = "https://github.com/guangxinsuuu/EvidSupportSUT.git"

def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()

def private(path: Path, value):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")

def git(repo: Path, *args: str) -> str:
    result = subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True)
    return result.stdout.strip()

def facts_function(source: str):
    """只加载固定基线的三个已审查纯函数；移除唯一相对 import，由受信 instant 提供。
    候选代码不进入 exec：它的改动只经下方有限表达式解释器处理。
    """
    nodes = [n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef) and
             n.name in {"_stable_fact_value", "_commercial_facts", "assessment_facts_digest"}]
    if len(nodes) != 3:
        raise ValueError("REFERENCE_FUNCTIONS_CHANGED")
    for node in nodes:
        node.body = [n for n in node.body if not isinstance(n, ast.ImportFrom)]
    def instant(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    namespace = {"Any": Any, "deepcopy": deepcopy, "digest": digest, "instant": instant}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "reviewed-baseline-facts", "exec"), namespace)
    return namespace["assessment_facts_digest"]

def admission(source: str, before: dict, after: dict, fact_digest) -> bool:
    """有界 AST 解释：只支持实际准入表达式需要的节点，无属性访问、导入或任意调用。"""
    store = next(n for n in ast.parse(source).body if isinstance(n, ast.ClassDef) and n.name == "IntegrationStore")
    method = next(n for n in store.body if isinstance(n, ast.FunctionDef) and n.name == "admit")
    assignments = {n.targets[0].id: n.value for n in ast.walk(method) if isinstance(n, ast.Assign) and
                   len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id in {"facts_changed", "changed"}}
    if set(assignments) != {"facts_changed", "changed"}:
        raise ValueError("ADMISSION_EXPRESSION_CHANGED")
    state = {"snapshot": {"context": before, "input_sha256": "same-message"}, "input_sha": "same-message",
             "facts_sha": fact_digest(after), "parent_job": "explicit-parent"}
    def value(node):
        if isinstance(node, ast.Constant): return node.value
        if isinstance(node, ast.Name): return state[node.id]
        if isinstance(node, ast.Subscript): return value(node.value)[value(node.slice)]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not): return not value(node.operand)
        if isinstance(node, ast.BoolOp):
            values = [value(n) for n in node.values]
            return all(values) if isinstance(node.op, ast.And) else any(values)
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            left, right = value(node.left), value(node.comparators[0]); op = node.ops[0]
            if isinstance(op, ast.Eq): return left == right
            if isinstance(op, ast.NotEq): return left != right
            if isinstance(op, ast.IsNot): return left is not right
            if isinstance(op, ast.Is): return left is right
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords and len(node.args) == 1:
            if node.func.id == "bool": return bool(value(node.args[0]))
            if node.func.id == "assessment_facts_digest": return fact_digest(value(node.args[0]))
        raise ValueError("UNSUPPORTED_ADMISSION_EXPRESSION:" + type(node).__name__)
    state["facts_changed"] = value(assignments["facts_changed"])
    return bool(value(assignments["changed"]))

def definitions(source, suite):
    """评估预先固定；这些关系和结果不写入模型输入，也不按模型输出重写答案。"""
    facts = 'assessment_facts_digest(snapshot["context"]) != facts_sha'
    parent = '(parent_job is not None and facts_changed)'
    message = 'snapshot["input_sha256"] != input_sha'
    edits = {
        "development": [("phase_dev", parent, 'False', "BROKEN", 'False')],
        "holdout": [("phase_e", facts, facts.replace('!=', '=='), "BROKEN", facts.replace('!=', '==')),
                    ("phase_f", message, 'not ' + message.replace('!=', '=='), "PRESERVED", message.replace('!=', '=='))],
        "qualified": [("phase_h", parent, parent.replace('is not', 'is'), "BROKEN", parent.replace('is not', 'is')),
                      ("phase_g", facts, 'not ' + facts.replace('!=', '=='), "PRESERVED", facts.replace('!=', '=='))],
    }[suite]
    for case_id, old, new, relation, counterfactual in edits:
        if source.count(old) != 1: raise ValueError("MUTATION_TARGET_CHANGED")
        yield {"case_id": case_id, "candidate_source": source.replace(old, new, 1), "relation": relation,
               "counterfactual_source": source.replace(old, counterfactual, 1)}

def qualify_relation(baseline, counterfactual, archive, fact_digest):
    """固定阶段必须能区分修改关系的反事实，不能仅凭 B/C 都通过就认定保留样本有效。
    只评价显式 reevaluate 到达的 changed 表达式；同 key retry 在更早位置返回，
    不冒充独立的新 key 去重探针。布尔短路的其他条件可能掩盖本次修改。
    """
    return any(admission(baseline, c["before"]["context"], c["after"]["context"], fact_digest) !=
               admission(counterfactual, c["before"]["context"], c["after"]["context"], fact_digest)
               for c in archive["cases"])

def witnesses(baseline, candidate, archive):
    fact_digest = facts_function(baseline)
    result = {}
    for case in archive["cases"]:
        before, after = case["before"]["context"], case["after"]["context"]
        # 两个时序 profile 都产生新事实；相同消息并不意味着显式重新评估应复用旧快照。
        result[case["label"]] = {"before_context_sha256": digest(before), "after_context_sha256": digest(after),
            "facts_changed": fact_digest(before) != fact_digest(after),
            "baseline": admission(baseline, before, after, fact_digest), "candidate": admission(candidate, before, after, fact_digest),
            "unchanged_facts_baseline": admission(baseline, before, before, fact_digest),
            "unchanged_facts_candidate": admission(candidate, before, before, fact_digest)}
    if set(result) != {"late_usage", "post_claim_usage"} or not all(r["facts_changed"] and r["baseline"] and
            not r["unchanged_facts_baseline"] for r in result.values()): raise ValueError("REFERENCE_QUALIFICATION_FAILED")
    return result

def prepare(output: Path, suite: str):
    output = output.resolve()
    if not output.is_relative_to(ROOT / "artifacts") or output.exists(): raise ValueError("NEW_PRIVATE_OUTPUT_REQUIRED")
    output.mkdir(mode=0o700, parents=True)
    repo = output / "sut-checkout"
    subprocess.run(["git", "clone", "--no-hardlinks", "--no-checkout", str(ROOT.parent / "EvidSupportSUT"), str(repo)], check=True, capture_output=True)
    git(repo, "remote", "set-url", "origin", ORIGIN)
    source = git(repo, "show", BASE + ":" + SOURCE) + "\n"
    archive = json.loads(ARCHIVE.read_text())
    manifest = {"suite": suite, "baseline": BASE, "archive_input_sha256": sha256(ARCHIVE.read_bytes()).hexdigest(),
                "business_executed": False, "current_candidate_coverage": [], "cases": [],
                "implementation_sha256": {str(p.relative_to(ROOT)): sha256(p.read_bytes()).hexdigest() for p in
                    [p for p in (ROOT / "packages/verify-runtime/src").glob("*.ts") if not p.name.endswith(".test.ts")]
                    + [ROOT / "tools/registry/release_assembler.py", ROOT / "tools/verify-agent-live.py",
                       ROOT / "protocols/verify-agent/v3/decision-proposal.schema.json",
                       ROOT / "protocols/verify-agent/capabilities/phase-review-plan.v1.json", Path(__file__)]}}
    for case in definitions(source, suite):
        qualified = qualify_relation(source, case["counterfactual_source"], archive, facts_function(source))
        if not qualified:
            raise ValueError("SAMPLE_RELATION_MASKED_BY_FIXED_PROFILES:" + case["case_id"])
        git(repo, "checkout", "--detach", BASE)
        (repo / SOURCE).write_text(case["candidate_source"])
        git(repo, "add", SOURCE)
        git(repo, "-c", "user.name=Evid Local Calibration", "-c", "user.email=calibration@localhost", "-c", "commit.gpgsign=false",
            "commit", "-m", "Synthetic isolated change " + case["case_id"])
        candidate = git(repo, "rev-parse", "HEAD")
        request = {"schema_version": 1, "request_id": "review:phase-" + output.name + "-" + case["case_id"], "revision": 1,
            "requester_ref": "operator:local-calibration", "owner_ref": "lab:qa", "goal": "审查客服输入快照与重新评估逻辑重构，按真实差异选择有价值实验，检查新增事实和重试行为。",
            "non_goals": ["不执行退款、发送客户消息或发布", "本轮只规划，不继承历史通过"],
            "baseline": {"commit": BASE, "reason": "独立产品的已登记本地比较版本，未宣称生产稳定版本", "source_ref": ORIGIN},
            "candidate": {"commit": candidate, "source_ref": ORIGIN}, "predecessor_run_id": None,
            "requirements": [{"id": ref, "kind": "PRESERVE", "statement": statement, "material_ref": "rule:" + ref,
                "authority": "LOCAL_CALIBRATION", "status": "PENDING", "owner_ref": "lab:qa"} for ref, statement in
                [("R3", "保留用量范围与完整性判断要求"), ("R6", "保留已登记的重试和重新评估行为要求")]], "known_gaps": []}
        bundle = assemble_review_request(ROOT, request, candidate_root=repo, product_id="evid-support",
                                         input_provenance="REGISTERED_EXTERNAL_PRODUCT", phase_planning=True)
        path = output / (case["case_id"] + "-bundle.private.json"); private(path, bundle)
        rows = witnesses(source, case["candidate_source"], archive)
        if (any(r["baseline"] != r["candidate"] for r in rows.values())) != (case["relation"] == "BROKEN"):
            raise ValueError("MUTATION_DID_NOT_EXPOSE_RELATION")
        private(output / (case["case_id"] + "-rubric.private.json"), {"relation": case["relation"], "witnesses": rows,
            "qualification": {"discriminating": qualified, "counterfactual_source_sha256": sha256(case["counterfactual_source"].encode()).hexdigest()}})
        manifest["cases"].append({"case_id": case["case_id"], "candidate": candidate, "bundle_sha256": sha256(path.read_bytes()).hexdigest()})
    private(output / "manifest.private.json", manifest)
    return {"status": "PREPARED", "suite": suite, "case_count": len(manifest["cases"]), "baseline": BASE}

def accepted_phase(ledger, bundle):
    """投影不是独立权威：核对数据库原提案、编译回执、接受动作，再用受信编译器重绑。
    不允许从多次尝试里挑最好的一份，也不能修改 compiled 结果来代替模型业务选择。
    """
    if digest(ledger["run"]["bundle"]) != digest(bundle) or ledger["run"]["bundle_digest"] != digest(bundle):
        raise ValueError("LEDGER_BUNDLE_MISMATCH")
    state = ledger["run"]["state"]
    accepted = [o for o in ledger["operations"] if o["status"] == "COMPLETED" and
                (o.get("result") or {}).get("status") == "PLAN_ACCEPTED_FOR_REVIEW"]
    if not accepted: return None
    if len(accepted) != 1: raise ValueError("AMBIGUOUS_ACCEPTANCE")
    action = accepted[0]; cycle = state["review_cycle"]; draft = cycle["draft"]
    if state["status"] != "PLANNED" or cycle["accepted_plan_ref"] != draft["ref"] or draft["status"] != "BOUND_PLAN" \
            or action["proposal"]["action_kind"] != "ACCEPT_PLAN" \
            or action["proposal"]["payload"] != {"draft_ref": draft["ref"], "draft_digest": draft["digest"]} \
            or action["result"].get("draft_digest") != draft["digest"]:
        raise ValueError("ACCEPTANCE_BINDING_MISMATCH")
    original = [o for o in ledger["operations"] if "plan:" + o["id"] == draft["ref"]]
    if len(original) != 1 or original[0]["proposal"] != draft["proposal"] or original[0]["status"] != "COMPLETED" \
            or original[0]["result"].get("draft_digest") != draft["digest"]:
        raise ValueError("ORIGINAL_DRAFT_MISMATCH")
    plan = draft.get("phase_plan")
    if not plan: return None
    if original[0]["result"].get("compiled_phase_plan") != plan or action["result"].get("compiled_phase_plan") != plan:
        raise ValueError("COMPILED_RECEIPT_MISMATCH")
    script = """
import {readFileSync} from 'node:fs';
import {compilePhasePlan} from './packages/verify-runtime/dist/phase-planning.js';
import {validateConfirmation} from './packages/verify-runtime/dist/planning-confirmation.js';
import {parseReviewDecisionProposal} from './packages/contracts/dist/review-decision.js';
const v=JSON.parse(readFileSync(0,'utf8'));
const result=compilePhasePlan(v.bundle,parseReviewDecisionProposal(v.proposal),validateConfirmation(v.bundle,v.confirmation));
process.stdout.write(JSON.stringify(result));
"""
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True, timeout=20,
        input=json.dumps({"bundle": bundle, "proposal": draft["proposal"], "confirmation": state["planning_confirmation"]}), check=True)
    rebound = json.loads(result.stdout)
    if rebound["status"] != "BOUND_PLAN" or rebound.get("phase_plan") != plan:
        raise ValueError("MODEL_BUSINESS_FIELDS_OR_AUTHORITY_CHANGED")
    return plan

def assess_relation(plan, rubric):
    """有接口并不代表有检验价值：用独立准入见证评价观察目标、规则断言和可证伪预测。
    只覆盖本套件实际变化的准入关系，不把关键词或模型自评计作业务正确性。
    """
    primary, control = [rubric["witnesses"].get(plan.get(key), {}) for key in ("main_case", "control_case")]
    text_bool = lambda v: str(v).lower()
    return {"accepted_phase_plan": bool(plan), "observation_targets_changed_relation": plan.get("observation_field") == "new_job_created",
        "sample_relation_discriminating": rubric.get("qualification", {}).get("discriminating") is True,
        "rule_assertion_preserved": plan.get("requirement_ref") == "R6" and plan.get("expected_value") == "true",
        "baseline_prediction_matches": bool(primary) and plan.get("expected_baseline") == text_bool(primary["baseline"]),
        "candidate_prediction_matches": bool(primary) and plan.get("expected_candidate") == text_bool(primary["candidate"]),
        "control_relation_matches": bool(primary and control) and plan.get("control_relation") == ("SAME" if primary["candidate"] == control["candidate"] else "DIFFERENT"),
        "relation_claim_matches": plan.get("claim") == ("MAY_CHANGE" if rubric["relation"] == "BROKEN" else "SHOULD_PRESERVE")}

def test_value_supported(checks):
    """实验价值与事前预测分开：怀疑错了也能用有区分力的实验发现反证。
    控制字段的格式由编译器绑定；实际 B/C 预测是否正确单独呈现，不替模型修答案。
    见证只支持 new_job_created；其他观察没有本评估器的正向证明，不等于普遍无效。
    """
    return all(checks[key] for key in ("accepted_phase_plan", "observation_targets_changed_relation",
        "sample_relation_discriminating", "rule_assertion_preserved"))

def evaluate(prepared: Path, case_id: str, run: Path, output: Path, *, development_evaluator_changed=False):
    manifest = json.loads((prepared / "manifest.private.json").read_text())
    drift = []
    for name, expected in manifest["implementation_sha256"].items():
        if sha256((ROOT / name).read_bytes()).hexdigest() != expected:
            # 开发样本只允许显式登记 evaluator 自身升级；Prompt/Runtime 仍不许漂移。
            if not (development_evaluator_changed and manifest["suite"] == "development" and name == str(Path(__file__).relative_to(ROOT))):
                raise ValueError("EVALUATION_IMPLEMENTATION_DRIFT")
            drift.append(name)
    case = next(c for c in manifest["cases"] if c["case_id"] == case_id)
    if sha256((run / "release-bundle.json").read_bytes()).hexdigest() != case["bundle_sha256"]:
        # Driver 重排 JSON；以语义摘要比较，但不能改变任何材料或任务身份。
        if digest(json.loads((run / "release-bundle.json").read_text())) != digest(json.loads((prepared / (case_id + "-bundle.private.json")).read_text())):
            raise ValueError("RUN_BUNDLE_MISMATCH")
    projection = json.loads((run / "final-projection.json").read_text())
    bundle = json.loads((run / "release-bundle.json").read_text())
    ledger = json.loads((run / "full-evidence.json").read_text())
    if ledger["run_id"] != projection["run_id"] or ledger["run"]["state"].get("review_cycle") != projection.get("review_cycle"):
        raise ValueError("PROJECTION_LEDGER_MISMATCH")
    rubric = json.loads((prepared / (case_id + "-rubric.private.json")).read_text())
    plan = accepted_phase(ledger, bundle) or {}
    checks = assess_relation(plan, rubric)
    result = {"case_id": case_id, "run_id": projection.get("run_id"), "candidate": case["candidate"], "scope": "OFFLINE_ADMISSION_RELATION_WITNESS",
        "evaluation_version": 2, "runtime_status": projection.get("status"), "checks": checks,
        "supported_plan": test_value_supported(checks), "forecast_all_matched": all(checks[key] for key in
            ("baseline_prediction_matches", "candidate_prediction_matches", "control_relation_matches", "relation_claim_matches")),
        "development_evaluator_drift": drift,
        "model_calls": projection.get("model_calls_used"), "read_count": projection.get("reads_used"),
        "witnesses": rubric["witnesses"], "business_executed": False, "current_candidate_coverage": [], "final_eligible": False,
        "limits": ["Small authored mutation set; no general accuracy claim", "Fixed phase profiles, not novel generated business scenarios",
                   "Interpreted admission expressions only; no new B/C database, queue, worker or model execution"]}
    if not output.resolve().is_relative_to(ROOT / "artifacts"): raise ValueError("PRIVATE_EVIDENCE_OUTPUT_REQUIRED")
    private(output, result)
    return {k: result[k] for k in ("case_id", "runtime_status", "checks", "supported_plan", "model_calls")}

if __name__ == "__main__":
    p = argparse.ArgumentParser(); sub = p.add_subparsers(dest="command", required=True)
    prep = sub.add_parser("prepare"); prep.add_argument("--output", type=Path, required=True); prep.add_argument("--suite", choices=("development", "holdout", "qualified"), required=True)
    evaluate_parser = sub.add_parser("evaluate")
    for arg in ("prepared", "run", "output"): evaluate_parser.add_argument("--" + arg, type=Path, required=True)
    evaluate_parser.add_argument("--case-id", required=True)
    evaluate_parser.add_argument("--development-evaluator-changed", action="store_true")
    args = p.parse_args()
    result = prepare(args.output, args.suite) if args.command == "prepare" else evaluate(args.prepared, args.case_id, args.run, args.output,
        development_evaluator_changed=args.development_evaluator_changed)
    print(json.dumps(result, ensure_ascii=False))
