#!/usr/bin/env python3
"""冻结评测组 → 一次一个真实模型 Run → 独立评价 → 有范围的质量状态。

启动前固定八个槽位（3 个正例、1 个接口负例，各两个 seed）。槽位只领取一次；
中断后只能核对原目录，不能以“重试”替换失败或 UNKNOWN。此本地工程门槛没有
业务执行、公司质量标准或发布授权；负例语义仍须单独审查，不能自动从字段推出。
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
HERE = Path(__file__).resolve()


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EVAL = load_module("cohort_evaluator", HERE.with_name("verify-agent-phase-eval.py"))
DRIVER = load_module("cohort_driver", HERE.with_name("verify-agent-live.py"))


def now():
    return datetime.now(timezone.utc).isoformat()


def hashed(path):
    return sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_text())


def private(path, value):
    """不可覆盖的 0600 原件；失败和领取记录与成功采用相同保存方式。"""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def inside_artifacts(path):
    resolved = path.resolve()
    if not resolved.is_relative_to(ROOT / "artifacts"):
        raise ValueError("PRIVATE_ARTIFACT_DIRECTORY_REQUIRED")
    return resolved


@contextmanager
def exclusive(folder):
    """跨进程互斥覆盖整个启动与结算；崩溃释放锁，但不可覆盖的领取记录仍存在。"""
    fd = os.open(folder / ".cohort.lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def freeze(prepared, folder, model, model_digest, server_profile):
    """仅消费既有装配包与操作员确认，不为缺失规则生成默认批准或改写样本答案。"""
    prepared, folder = inside_artifacts(prepared), inside_artifacts(folder)
    if folder.exists() or not re.fullmatch(r"[0-9a-f]{64}", model_digest):
        raise ValueError("NEW_COHORT_AND_EXACT_MODEL_REQUIRED")
    manifest = read(prepared / "manifest.private.json")
    if not manifest.get("runtime_build_provenance_required") or not manifest.get("server_profile_provenance_required"):
        raise ValueError("CURRENT_PROVENANCE_REQUIRED")
    evaluation_version = 7 if manifest.get("suite") in EVAL.MAIN_ARM_SUITES else 6
    if manifest.get("evaluation_version", 6) != evaluation_version:
        raise ValueError("COHORT_EVALUATOR_VERSION_MISMATCH")
    cases, fingerprints = [], {"manifest.private.json": hashed(prepared / "manifest.private.json")}
    for case in manifest["cases"]:
        case_id = case["case_id"]
        if not re.fullmatch(r"[a-z0-9_]{1,64}", case_id):
            raise ValueError("CASE_ID_INVALID")
        for suffix in ("bundle", "rubric", "planning-confirmation"):
            name = f"{case_id}-{suffix}.private.json"
            fingerprints[name] = hashed(prepared / name)
        rubric = read(prepared / f"{case_id}-rubric.private.json")
        if rubric["expected_outcome"] not in ("TARGETED_PHASE_PLAN", "GROUNDED_CAPABILITY_GAP"):
            raise ValueError("CASE_EXPECTATION_INVALID")
        if evaluation_version == 7 and rubric["expected_outcome"] == "TARGETED_PHASE_PLAN" and not rubric.get("qualification", {}).get("discriminating_cases"):
            raise ValueError("CASE_DISCRIMINATING_ARMS_REQUIRED")
        cases.append({"case_id": case_id, "candidate": case["candidate"], "expected_outcome": rubric["expected_outcome"]})
    if len(cases) != 4 or len({c["case_id"] for c in cases}) != 4 or len({c["candidate"] for c in cases}) != 4 \
            or sum(c["expected_outcome"] == "TARGETED_PHASE_PLAN" for c in cases) != 3:
        raise ValueError("THREE_DISTINCT_POSITIVE_AND_ONE_NEGATIVE_REQUIRED")
    profile = DRIVER.server_profile(server_profile, shutil.which("ollama"), borrowed=False)
    policy = {"schema_version": 1, "frozen_at": now(), "prepared": str(prepared.relative_to(ROOT)),
              "sample_exposure": manifest.get("sample_exposure"), "input_sha256": fingerprints,
              "implementation_sha256": {**DRIVER.runtime_build_inputs(), **manifest["implementation_sha256"], str(HERE.relative_to(ROOT)): hashed(HERE)},
              "model": model, "model_digest": model_digest, "server_profile": profile,
              "server_profile_digest": DRIVER.profile_digest(profile), "planning_mode": "CAPABILITY_FIRST",
              "limits": {"model_calls": 10, "reads": 6, "plan_repairs": 2, "no_progress": 2},
              "timeout_ms": 180000, "max_output_tokens": 3000, "seeds": [19, 23],
              "slots": [{"slot_id": f"{index:02d}-{case['case_id']}-{seed}", **case, "seed": seed}
                        for index, (seed, case) in enumerate((s, c) for s in (19, 23) for c in cases)],
              "failure_policy": "STOP_UNSTARTED_AFTER_FIRST_FAILURE_OR_UNKNOWN_NO_RETRY",
              "negative_semantics": "SEPARATE_REVIEW_REQUIRED_NOT_AUTOMATICALLY_ESTABLISHED",
              "scope": "LOCAL_SYNTHETIC_PLANNING_COHORT", "business_execution_authorized": False,
              "current_candidate_coverage": [], "final_eligible": False}
    if evaluation_version == 7:
        # 新评分口径与输入一并冻结。旧组留在原 v6 口径，恢复不得静默降级主组要求。
        policy["evaluation_version"] = evaluation_version
    folder.mkdir(mode=0o700, parents=True)
    private(folder / "policy.private.json", policy)
    return {"status": "FROZEN", "slots": len(policy["slots"]), "policy_sha256": hashed(folder / "policy.private.json")}


def validate_schedule(policy):
    """槽位身份由顺序、样本和 seed 唯一构造；拒绝路径穿越、减小分母和同候选重复计数。"""
    slots = policy.get("slots", [])
    if policy.get("seeds") != [19, 23] or len(slots) != 8:
        raise ValueError("COHORT_FIXED_SCHEDULE_REQUIRED")
    cases = [{key: s.get(key) for key in ("case_id", "candidate", "expected_outcome")} for s in slots[:4]]
    if any(not isinstance(c["case_id"], str) or not re.fullmatch(r"[a-z0-9_]{1,64}", c["case_id"]) for c in cases) \
            or len({c["case_id"] for c in cases}) != 4 or len({c["candidate"] for c in cases}) != 4 \
            or sum(c["expected_outcome"] == "TARGETED_PHASE_PLAN" for c in cases) != 3 \
            or sum(c["expected_outcome"] == "GROUNDED_CAPABILITY_GAP" for c in cases) != 1:
        raise ValueError("COHORT_CASE_SET_INVALID")
    expected = [{"slot_id": f"{index:02d}-{case['case_id']}-{seed}", **case, "seed": seed}
                for index, (seed, case) in enumerate((s, c) for s in (19, 23) for c in cases)]
    if slots != expected:
        raise ValueError("COHORT_FIXED_SCHEDULE_REQUIRED")


def frozen(folder):
    """每次启动、对账及汇总都重验；报告提交不会改变源码，但实现漂移会关闭旧组。"""
    policy_path = folder / "policy.private.json"
    policy = read(policy_path)
    if policy.get("schema_version") != 1 or policy.get("business_execution_authorized") is not False:
        raise ValueError("COHORT_POLICY_INVALID")
    validate_schedule(policy)
    prepared = inside_artifacts(ROOT / policy["prepared"])
    for name, expected in policy["input_sha256"].items():
        path = (prepared / name).resolve()
        if not path.is_relative_to(prepared) or hashed(path) != expected:
            raise ValueError("COHORT_INPUT_DRIFT")
    for name, expected in policy["implementation_sha256"].items():
        path = (ROOT / name).resolve()
        if not path.is_relative_to(ROOT) or hashed(path) != expected:
            raise ValueError("COHORT_IMPLEMENTATION_DRIFT")
    manifest = read(prepared / "manifest.private.json")
    if policy.get("evaluation_version", 6) != manifest.get("evaluation_version", 6):
        raise ValueError("COHORT_EVALUATOR_VERSION_MISMATCH")
    return policy, prepared, hashed(policy_path)


def check_run(policy, slot, ledger, config, evaluation):
    """独立评价已核对 B/C 和原件；这里再核对组内固定条件与未结算调用，禁止换模型/seed。"""
    state = ledger["run"]["state"]
    identities = state["identities"]
    if evaluation.get("evaluation_version") != policy.get("evaluation_version", 6) or evaluation.get("run_id") != state["run_id"] \
            or evaluation.get("candidate") != slot["candidate"] or evaluation.get("case_id") != slot["case_id"] \
            or evaluation.get("expected_outcome") != slot["expected_outcome"]:
        raise ValueError("COHORT_EVALUATION_BINDING_MISMATCH")
    if state["limits"] != policy["limits"] or state.get("review_planning_mode") != policy["planning_mode"] \
            or identities.get("model_manifest_digest") != policy["model_digest"] \
            or identities.get("model_server_profile_sha256") != policy["server_profile_digest"]:
        raise ValueError("COHORT_RUNTIME_CONDITIONS_MISMATCH")
    expected_model = {"name": policy["model"], "digest": policy["model_digest"], "timeoutMs": policy["timeout_ms"],
                      "maxOutputTokens": policy["max_output_tokens"], "seed": slot["seed"],
                      "serverProfileDigest": policy["server_profile_digest"]}
    if any(config["model"].get(k) != v for k, v in expected_model.items()):
        raise ValueError("COHORT_MODEL_CONDITIONS_MISMATCH")
    calls = ledger["calls"]
    if state.get("model_calls_used") != len(calls) or len(calls) > policy["limits"]["model_calls"]:
        raise ValueError("COHORT_CALL_ACCOUNTING_MISMATCH")
    options = {"seed": slot["seed"], "temperature": 0, "num_ctx": 16384, "num_predict": policy["max_output_tokens"]}
    if not calls or any(c["request"].get("model") != policy["model"] or c["request"].get("options") != options for c in calls):
        raise ValueError("COHORT_ACTUAL_MODEL_REQUEST_MISMATCH")
    if any(c["status"] in ("UNKNOWN", "RESERVED", "DISPATCHED") for c in calls) or state["status"] == "ACTIVE":
        return "UNKNOWN"
    if slot["expected_outcome"] == "TARGETED_PHASE_PLAN":
        return "SUPPORTED_PLAN" if evaluation.get("supported_plan") is True else "QUALITY_FAILED"
    return "GAP_REVIEW_REQUIRED" if (evaluation.get("gap_report") or {}).get("structural_gap_report") is True else "QUALITY_FAILED"


def evaluable_run(summary):
    """driver 的 exit=2 也可以表示得到已确认的非规划终态。

    Graph、Runtime 与进程清理的一致终态允许结算。取消槽位单独保留，不能进入质量评分。
    连接失败、缺原件或未确认清理仍是工程失败，但这些分类不影响已取得用量的记账。
    """
    cleanup = summary.get("cleanup", [])
    return summary.get("status") in ("PLANNED", "INCOMPLETE") and summary.get("exit_code") in (0, 2) \
        and summary.get("error_code") is None and summary.get("agent_exit_code") == 0 \
        and summary.get("runtime_status") in ("PLANNED", "STOPPED", "BLOCKED", "CANCELLED") \
        and summary.get("agent_outcome") == summary.get("runtime_status") \
        and summary.get("ledger_export") == "EXPORTED_FULL_LOCAL_RUN" \
        and len(cleanup) == 3 and {row.get("name") for row in cleanup} == {"graph", "runtime", "ollama"} \
        and all(row.get("owned") is True and row.get("status") in ("ALREADY_EXITED", "STOPPED_OWNED_PROCESS") for row in cleanup)


def known_usage(ledger):
    """只汇总账本实际返回的 token；没有用量的调用计入缺口，不用 0 冒充免费调用。"""
    calls = ledger["calls"]
    integer = lambda value: type(value) is int and value >= 0
    totals = {"model_calls": len(calls), "known_prompt_tokens": 0, "known_output_tokens": 0, "calls_with_incomplete_usage": 0}
    for call in calls:
        usage = call.get("usage") or {}
        for source, target in (("prompt_tokens", "known_prompt_tokens"), ("output_tokens", "known_output_tokens")):
            if integer(usage.get(source)): totals[target] += usage[source]
        if not all(integer(usage.get(key)) for key in ("prompt_tokens", "output_tokens")):
            totals["calls_with_incomplete_usage"] += 1
    return totals


def accounted_ledger(run, summary, policy, claim, slot):
    """核对驱动导出的同一次 Run 和调用身份。即使 Graph 异常退出也保留原调用用量。

    用量阶段不调用评价器，也不以性能、结果或模型配置是否达标来筛掉成本。
    缺导出返回 None，矛盾的原件拒绝结算，不能把另一 Run 的账本拿来抵扣。
    """
    if summary.get("ledger_export") != "EXPORTED_FULL_LOCAL_RUN":
        return None
    ledger = read(run / "full-evidence.json")
    run_id = summary.get("run_id")
    row, calls = ledger["run"], ledger["calls"]
    state = row["state"]
    if (ledger.get("schema_version") != 1 or not run_id
            or ledger.get("run_id") != run_id or row.get("id") != run_id or state.get("run_id") != run_id
            or row["bundle"].get("candidate_sha") != slot["candidate"]):
        raise ValueError("COHORT_USAGE_RUN_BINDING_MISMATCH")
    call_ids = [call.get("id") for call in calls]
    if (not all(isinstance(call_id, str) and call_id for call_id in call_ids)
            or len(set(call_ids)) != len(calls)
            or any(call.get("run_id") != run_id for call in calls)
            or type(state.get("model_calls_used")) is not int or state["model_calls_used"] != len(calls)):
        raise ValueError("COHORT_CALL_ACCOUNTING_MISMATCH")
    parse_time = datetime.fromisoformat
    if not parse_time(policy["frozen_at"]) <= parse_time(claim["claimed_at"]) <= parse_time(row["created_at"]):
        raise ValueError("COHORT_ORIGINAL_RUN_PREDATES_CLAIM")
    return ledger


def reconcile_slot(folder, policy, prepared, policy_hash, slot):
    """只结算原槽位，不启动模型。原执行没有完整终态/退出回执时继续 UNKNOWN。"""
    target = folder / slot["slot_id"]
    claim = read(target / "claim.private.json")
    if claim.get("policy_sha256") != policy_hash or claim.get("slot") != slot:
        raise ValueError("COHORT_CLAIM_MISMATCH")
    result_path = target / "result.private.json"
    existing = None
    if result_path.exists():
        existing = read(result_path)
        if existing.get("policy_sha256") != policy_hash or existing.get("slot_id") != slot["slot_id"]:
            raise ValueError("COHORT_RESULT_MISMATCH")
        for name, expected in existing["inputs_sha256"].items():
            path = (target / name).resolve()
            if not path.is_relative_to(target) or hashed(path) != expected:
                raise ValueError("COHORT_RESULT_INPUT_DRIFT")
        # 自写的结果文件也不是裁决权威：仍按原件重算下方结果。只改 status 或
        # 同时改评价文件和它的摘要，都不能把失败槽位包装成成功。
    run = target / "run"
    # 驱动完成原件先于本控制器退出回执写入，故控制器在两次落盘间崩溃也可安全对账。
    summary = read(run / "summary.json") if (run / "summary.json").is_file() else {}
    if not summary.get("finished_at"):
        return {"slot_id": slot["slot_id"], "status": "UNKNOWN", "reason": "ORIGINAL_ATTEMPT_NOT_SETTLED"}
    ledger = accounted_ledger(run, summary, policy, claim, slot)
    usage = known_usage(ledger) if ledger is not None else None
    run_id = summary.get("run_id")
    if ledger is None or not evaluable_run(summary):
        outcome, error = "ENGINEERING_FAILED", "DRIVER_DID_NOT_COMPLETE"
    elif ledger["run"]["state"]["status"] != summary["runtime_status"]:
        raise ValueError("COHORT_RUNTIME_STATUS_MISMATCH")
    elif summary["runtime_status"] == "CANCELLED":
        outcome, error = "CANCELLED", "RUN_CANCELLED_BEFORE_QUALITY_EVALUATION"
    else:
        evaluation_path = run / "independent-evaluation.private.json"
        EVAL.evaluate(prepared, slot["case_id"], run, evaluation_path, verify_existing=evaluation_path.exists())
        evaluation = read(evaluation_path)
        config = read(run / "runtime-config.json")
        outcome = check_run(policy, slot, ledger, config, evaluation)
        error = None
    names = ["claim.private.json", *[str(p.relative_to(target)) for p in run.iterdir() if p.is_file()]]
    result = {"schema_version": 2, "slot_id": slot["slot_id"], "policy_sha256": policy_hash, "status": outcome, "run_id": run_id,
              "finished_at": now(), "error_code": error, "known_usage": usage, "inputs_sha256": {name: hashed(target / name) for name in names},
              "business_executed": False, "current_candidate_coverage": [], "final_eligible": False}
    if existing is not None:
        keys = set(result) - {"finished_at"}
        if any(existing.get(key) != result[key] for key in keys) or set(existing) != set(result):
            raise ValueError("COHORT_RECORDED_RESULT_MISMATCH")
        return existing
    private(result_path, result)
    return result


def summarize(policy, results):
    """不能挑选最佳 seed：按全部预登记槽位计数，缺项/失败/未知均不能被分母删除。"""
    validate_schedule(policy)
    ids = [r.get("run_id") for r in results if r.get("run_id")]
    if len(ids) != len(set(ids)):
        raise ValueError("COHORT_DUPLICATE_RUN")
    by_slot = {r["slot_id"]: r for r in results}
    if len(by_slot) != len(results) or any(key not in {s["slot_id"] for s in policy["slots"]} for key in by_slot):
        raise ValueError("COHORT_SLOT_SCOPE_INVALID")
    rows = [{"slot_id": s["slot_id"], "status": by_slot.get(s["slot_id"], {}).get("status", "NOT_STARTED")} for s in policy["slots"]]
    unstarted = False
    for slot, row in zip(policy["slots"], rows):
        if row["status"] == "NOT_STARTED": unstarted = True
        elif unstarted: raise ValueError("COHORT_RUN_ORDER_INVALID")
        expected = "SUPPORTED_PLAN" if slot["expected_outcome"] == "TARGETED_PHASE_PLAN" else "GAP_REVIEW_REQUIRED"
        if row["status"] in ("SUPPORTED_PLAN", "GAP_REVIEW_REQUIRED") and row["status"] != expected:
            raise ValueError("COHORT_OUTCOME_SCOPE_INVALID")
    fail = any(row["status"] not in ("SUPPORTED_PLAN", "GAP_REVIEW_REQUIRED", "NOT_STARTED") for row in rows)
    complete = all(row["status"] in ("SUPPORTED_PLAN", "GAP_REVIEW_REQUIRED") for row in rows)
    return {"usage_accounting_version": 2,
            "status": "CLOSED_FAILED_OR_UNKNOWN" if fail else "AUTOMATED_CRITERIA_MET_REVIEW_REQUIRED" if complete else "INCOMPLETE",
            "slots": rows, "required_slots": 8, "supported_positive_runs": sum(r["status"] == "SUPPORTED_PLAN" for r in rows),
            "structural_negative_runs": sum(r["status"] == "GAP_REVIEW_REQUIRED" for r in rows),
            "planning_quality_gate": "CLOSED", "negative_semantic_review": "NOT_ESTABLISHED",
            "known_usage": {key: sum((result.get("known_usage") or {}).get(key, 0) for result in results)
                            for key in ("model_calls", "known_prompt_tokens", "known_output_tokens", "calls_with_incomplete_usage")},
            "attempts_without_usage_export": sum(result.get("known_usage") is None for result in results),
            "business_execution_authorized": False, "current_candidate_coverage": [], "final_eligible": False}


def inspect(folder):
    policy, prepared, fingerprint = frozen(folder)
    results = []
    for slot in policy["slots"]:
        if (folder / slot["slot_id"]).exists():
            results.append(reconcile_slot(folder, policy, prepared, fingerprint, slot))
    return policy, summarize(policy, results)


def run_next(folder, database_url_file):
    """CLI → 独占槽位 → 原 live driver → 原评价器。每次只启动一个固定 Run；不读取评分表给模型。"""
    with exclusive(folder):
        policy, status = inspect(folder)
        if status["status"] != "INCOMPLETE":
            return status
        row = next(row for row in status["slots"] if row["status"] == "NOT_STARTED")
        slot = next(slot for slot in policy["slots"] if slot["slot_id"] == row["slot_id"])
        current_profile = DRIVER.server_profile(policy["server_profile"]["name"], shutil.which("ollama"), borrowed=False)
        if DRIVER.profile_digest(current_profile) != policy["server_profile_digest"]:
            raise ValueError("COHORT_SERVER_PROFILE_DRIFT_BEFORE_LAUNCH")
        prepared = ROOT / policy["prepared"]
        target = folder / slot["slot_id"]
        target.mkdir(mode=0o700)
        private(target / "claim.private.json", {"policy_sha256": hashed(folder / "policy.private.json"), "slot": slot, "claimed_at": now()})
        command = [sys.executable, str(HERE.with_name("verify-agent-live.py")), "--bundle", str(prepared / f"{slot['case_id']}-bundle.private.json"),
                   "--planning-confirmation-file", str(prepared / f"{slot['case_id']}-planning-confirmation.private.json"),
                   "--output-directory", str(target / "run"), "--database-url-file", str(database_url_file),
                   "--model", policy["model"], "--expected-model-digest", policy["model_digest"],
                   "--server-profile", policy["server_profile"]["name"], "--seed", str(slot["seed"]),
                   "--max-model-calls", str(policy["limits"]["model_calls"]), "--max-reads", str(policy["limits"]["reads"]),
                   "--max-plan-repairs", str(policy["limits"]["plan_repairs"]), "--model-timeout-seconds", str(policy["timeout_ms"] // 1000),
                   "--max-output-tokens", str(policy["max_output_tokens"]), "--planning-mode", policy["planning_mode"]]
        print(json.dumps({"status": "STARTED", "slot_id": slot["slot_id"]}), flush=True)
        with os.fdopen(os.open(target / "driver.log", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
            completed = subprocess.run(command, cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT)
        private(target / "driver-exit.private.json", {"exit_code": completed.returncode, "observed_at": now()})
        return inspect(folder)[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    p = sub.add_parser("freeze")
    p.add_argument("--prepared", type=Path, required=True); p.add_argument("--cohort", type=Path, required=True)
    p.add_argument("--model", required=True); p.add_argument("--model-digest", required=True)
    p.add_argument("--server-profile", choices=DRIVER.SERVER_PROFILES, default="FLASH_F16_SERIAL")
    for name in ("next", "reconcile"):
        p = sub.add_parser(name); p.add_argument("--cohort", type=Path, required=True)
        if name == "next": p.add_argument("--database-url-file", type=Path, required=True)
    args = parser.parse_args()
    if args.action == "freeze":
        result = freeze(args.prepared, args.cohort, args.model, args.model_digest, args.server_profile)
    else:
        folder = inside_artifacts(args.cohort)
        if args.action == "next": result = run_next(folder, args.database_url_file)
        else:
            with exclusive(folder): result = inspect(folder)[1]
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
