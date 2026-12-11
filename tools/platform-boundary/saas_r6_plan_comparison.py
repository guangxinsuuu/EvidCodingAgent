#!/usr/bin/env python3
"""将已接受的 R6 计划与同一 B/C 的原生回执对照，仅做只读评价。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess

from phase_evidence import EvidenceError, ROOT, digest, read_private, require
from review_handoff import read_review_snapshot
from saas_r6_post_reevaluation_originals import ReplayLedgerReader, read_results


VALIDATOR = """
import {readFileSync} from 'node:fs';
import {buildPostReplayPlanReview} from './packages/verify-runtime/dist/post-replay-plan-handoff.js';
try {
  const {snapshot, expected} = JSON.parse(readFileSync(0,'utf8'));
  process.stdout.write(JSON.stringify(buildPostReplayPlanReview(snapshot,expected)));
} catch(error) {
  const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(error?.message ?? '') ? error.message : 'POST_REPLAY_PLAN_REVIEW_UNAVAILABLE';
  process.stdout.write(JSON.stringify({error_code:code}));
  process.exitCode=2;
}
"""


def accepted_plan(ledger_file, expected):
    """用账本而非报告重建计划，Node 复验原模型只读提案和已安装的 R6 契约。"""
    snapshot = read_review_snapshot(read_private(ledger_file, limit=16_384).decode().strip(), expected["run_id"])
    parsed = subprocess.run(["node", "--input-type=module", "-e", VALIDATOR], cwd=ROOT,
                            input=json.dumps({"snapshot": snapshot, "expected": expected}, allow_nan=False),
                            text=True, capture_output=True, timeout=20)
    require(0 < len(parsed.stdout.encode()) <= 262_144, "POST_REPLAY_PLAN_REVIEW_RESPONSE_INVALID")
    output = json.loads(parsed.stdout)
    require(parsed.returncode == 0 and output.get("status") == "POST_REPLAY_PLAN_REVALIDATED_FOR_OBSERVATION",
            output.get("error_code", "POST_REPLAY_PLAN_REVIEW_UNAVAILABLE"))
    return output


def compare_side(subject, expected_source):
    """重建后置回执后，在原实验账本内寻找同一键的前置对照。无同键或无可靠时序时停止。"""
    directory = ROOT / "artifacts/phase-experiments" / subject["experiment"]
    trial = subject["trial_id"]
    reader_file = Path(subject["reader_dsn_file"])
    after = read_results(directory, expected_source["commit"], trial, reader_file, candidate_tree=expected_source["tree"])
    after_digest = digest(after)
    require(after_digest == subject["evidence_sha256"] and after["result"] in {"SCOPED_PRESERVED", "SCOPED_COUNTEREXAMPLE"},
            "POST_REPLAY_COMPARISON_ORIGINAL_CHANGED")
    # 试验已结算。后置重建复核了原件主体，前置读取再用同一配置摘要与温存回执核对时间。
    ledger = ReplayLedgerReader(read_private(reader_file, limit=16_384).decode().strip(), directory.name, trial, directory)
    original = ledger.experiments[directory.name]
    require(original["configuration_sha256"] == after["deployment_binding_sha256"] == digest(original["configuration"]),
            "POST_REPLAY_COMPARISON_ORIGINAL_CHANGED")
    case_identity = digest(original["inputs"]["scenario_specs"])
    rows = []
    for row in after["cases"]:
        label = row["case"]

        def completed(stage):
            return ledger.completed(directory.name, label + "." + stage, "PRODUCT_REQUEST", "WRITE")

        submit, early, reevaluation = completed("submit"), completed("retry"), completed("reevaluate")
        late = ledger.completed(trial, label + ".retry_after_reevaluation", "REPLAY_ORIGINAL_REQUEST", "WRITE")
        require(submit["request"] == early["request"] == late["request"]["request"] and
                submit["updated_at"] <= early["created_at"] <= early["updated_at"] <= reevaluation["created_at"] and
                late["operation_id"] == row["operation_ref"] and digest(late["result"]) == row["replay_receipt_sha256"],
                "POST_REPLAY_COMPARISON_TIMING_OR_KEY_MISMATCH")
        value, first = early["result"], submit["result"]
        reply = value.get("response") or {}
        require(value["status"] == 202 and type(reply.get("reused")) is bool and isinstance(reply.get("job_id"), str) and
                row["observed_job_role"] in {"J1", "J2"} and type(row["checks"].get("ordinary_retries_reuse_original_job")) is bool,
                "POST_REPLAY_COMPARISON_OBSERVATION_INCOMPLETE")
        rows.append({"case": label, "before_reevaluation": reply["reused"] and reply["job_id"] == first["response"]["job_id"],
                     "after_reevaluation": row["checks"]["ordinary_retries_reuse_original_job"],
                     "early_operation_ref": early["operation_id"], "early_receipt_sha256": digest(value),
                     "late_operation_ref": row["operation_ref"], "late_receipt_sha256": row["replay_receipt_sha256"]})
    return {"commit": expected_source["commit"], "tree": expected_source["tree"], "trial_id": trial,
            "originals_sha256": after_digest, "scenario_specs_sha256": case_identity,
            "recorded_executor_sha256": after["recorded_executor_sha256"], "observations": rows}


def compare_plan(approval, trials):
    """原执行可检验该计划的价值。调用者保留原试验与当前规划各自的身份。"""
    binding = approval["binding"]
    product = binding["product_binding"]
    plan = binding["plan"]
    require(plan["observation_field"] == "original_job_reused" and plan["required_predecessor_stage"] == "observe.j2"
            and plan["main_case"] == "after_reevaluation" and plan["control_case"] == "before_reevaluation"
            and plan["normative_assertion"]["expected_value"] == "true", "POST_REPLAY_COMPARISON_PLAN_SCOPE_MISMATCH")
    sides = {side: compare_side(trials[side], product[side]) for side in ("baseline", "candidate")}
    old, new = sides["baseline"], sides["candidate"]
    require(old["trial_id"] != new["trial_id"] and old["scenario_specs_sha256"] == new["scenario_specs_sha256"] and
            old["recorded_executor_sha256"] == new["recorded_executor_sha256"] and
            [row["case"] for row in old["observations"]] == [row["case"] for row in new["observations"]],
            "POST_REPLAY_COMPARISON_INCOMPARABLE_TRIALS")
    observations = {"baseline": old["observations"], "candidate": new["observations"]}
    stable_control = all(row["before_reevaluation"] for values in observations.values() for row in values)
    prediction = {side: all(row["after_reevaluation"] == (plan["expected_" + side] == "true") for row in values)
                  for side, values in observations.items()}
    candidate_control_matches = all(("SAME" if row["before_reevaluation"] == row["after_reevaluation"] else "DIFFERENT")
                                    == plan["control_relation"] for row in observations["candidate"])
    counterexample = stable_control and all(row["after_reevaluation"] for row in observations["baseline"]) and \
        any(not row["after_reevaluation"] for row in observations["candidate"])
    return {"schema_version": 1, "status": "POST_REPLAY_PLAN_COMPARED_WITH_ORIGINALS",
            "accepted_plan_binding_sha256": approval["binding_digest"], "run_id": binding["run_id"],
            "candidate_sha": binding["candidate_sha"], "baseline_sha": binding["baseline_sha"],
            "scope": "PREEXISTING_NATIVE_TRIALS_FOR_KNOWN_CASE_EVALUATION", "sides": sides,
            "before_reevaluation_control_preserved": stable_control, "forecast_matched": prediction,
            "candidate_control_forecast_matched": candidate_control_matches,
            "scoped_counterexample": counterexample, "executed_by_this_plan": False, "release_authorized": False,
            "current_candidate_coverage": [], "final_eligible": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    settings = json.loads(read_private(parser.parse_args().config, limit=16_384))
    fields = {"schema_version", "ledger_dsn_file", "plan", "trials"}
    require(set(settings) in (fields, fields | {"guarded_execution"}) and settings["schema_version"] == 1,
            "POST_REPLAY_COMPARISON_CONFIG_INVALID")
    approval = accepted_plan(Path(settings["ledger_dsn_file"]), settings["plan"])
    result = compare_plan(approval, settings["trials"])
    if "guarded_execution" in settings:
        # 同一读取端口可以解释历史回执或本计划派发的原件。后者还须重建保护许可。
        from saas_r6_guarded_replay_readback import bind_guarded_replay
        result = bind_guarded_replay(result, approval, settings["trials"], settings["guarded_execution"])
    print(json.dumps({**result, "readback_sha256": digest(result)}))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "POST_REPLAY_COMPARISON_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
