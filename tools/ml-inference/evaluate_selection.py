#!/usr/bin/env python3
"""只读评价 ML 版本选测。分开检查计划范围、原生见证和模型预测。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
from uuid import UUID

from lease_lab_assets import GIT_SHA, digest, read_private, require, within_assets
from review_handoff import read_review_snapshot, validate_snapshot

PROFILES = {
    "experiment.ml_invalid_image_settlement": ("ML.INVALID_IMAGE", "SCOPED_INVALID_IMAGE_BEHAVIOR_"),
    "experiment.ml_lease_recovery": ("ML.JOB_RECOVERY", "SCOPED_RECOVERY_"),
    "experiment.ml_queue_capacity": ("ML.QUEUE_CAPACITY", "SCOPED_QUEUE_CAPACITY_"),
}


def count_permits(dsn_file, run_id):
    """持久化许可按原 Run 查询。没有通过选测的任务也能证明未登记实验许可。"""
    import psycopg

    dsn = read_private(dsn_file, limit=16384).decode().strip()
    with psycopg.connect(dsn, connect_timeout=5, application_name="egap_ml_selection_audit") as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        conn.execute("SET LOCAL statement_timeout = '5s'")
        return conn.execute("SELECT count(*) FROM phase_review_permits.permits WHERE binding->>'run_id'=%s", (run_id,)).fetchone()[0]


def observed_test_value(comparison, expected):
    """原 QA 与评估见证一致才计入本样本。猜对输出不能补齐原生主组或健康对照。"""
    actual = comparison.get("actual")
    if comparison.get("status") != "OBSERVED_PAIR" or not isinstance(actual, dict):
        return "INCONCLUSIVE"
    base, candidate = actual.get("baseline"), actual.get("candidate")
    if (not isinstance(base, dict) or base.get("main") is not True or base.get("control") is not True
            or not isinstance(candidate, dict) or candidate.get("control") is not True or type(candidate.get("main")) is not bool):
        return "INCONCLUSIVE"
    if comparison.get("independent_verdict") != expected or candidate["main"] is not expected.endswith("_PRESERVED"):
        return "REFERENCE_WITNESS_MISMATCH"
    return "SCOPED_TEST_VALUE_OBSERVED"


def recorded_planning_progress(snapshot, target, requirement):
    """区分方向选中、草案编译和实际接受。状态与已应用模型提案、原动作回执须相互印证。"""
    state = snapshot["run"]["state"]
    cycle = state.get("review_cycle") or {}
    applied = [call["proposal"] for call in snapshot["calls"] if call["status"] == "COMPLETED" and call["applied"]]
    operations = snapshot["operations"]

    def operation(record, action, status):
        proposal = record.get("proposal")
        if not isinstance(proposal, dict) or proposal.get("action_kind") != action or proposal not in applied:
            return None
        matches = [row["result"] for row in operations if row["proposal_id"] == proposal.get("proposal_id")
                   and row["proposal"] == proposal and row["status"] == status]
        return matches[0] if len(matches) == 1 and isinstance(matches[0], dict) else None

    selection = cycle.get("selection") or {}
    chose = operation(selection, "SELECT_CAPABILITY", "COMPLETED")
    selected = bool(selection.get("status") == "BOUND_CAPABILITY" and chose and chose.get("status") == "CAPABILITY_SELECTED"
                    and chose.get("selection") == selection)
    draft = cycle.get("draft") or {}
    draft_status = draft.get("status")
    drafted = operation(draft, "PLAN_DRAFT", "REJECTED" if draft_status == "NEEDS_REVISION" else "COMPLETED")
    bound = bool(draft_status in {"NEEDS_REVISION", "BOUND_PLAN"} and drafted and drafted.get("status") == draft_status
                 and drafted.get("draft_ref") == draft.get("ref") and drafted.get("draft_digest") == draft.get("digest"))
    capability = selection.get("capability_ref") if selected else None
    return {"recorded_selection": capability, "target_match_at_selection": (
        capability == target and selection.get("requirement_ref") == requirement if selected else None),
        "recorded_draft_status": draft_status if bound else None, "stop_reason": state.get("stop_reason")}


def native_observation(args, requirement, handoff):
    """评估器复用业务包的只读原件出口，使用和许可计数同一登记库。"""
    if requirement == "ML.QUEUE_CAPACITY":
        from queue_capacity_result_handoff import result_handoff
        # 容量结果走单独的只读连接，无需读取或取得派发库的写凭据。
        return result_handoff(args.native_config, args.permit_id, expected_reader=args.permit_dsn_file)
    from registered_lease_trial import load_config
    if requirement == "ML.INVALID_IMAGE":
        from invalid_image_result_handoff import result_handoff
    else:
        from lease_result_handoff import result_handoff
    config = load_config(args.native_config)
    require(config["run_id"] == args.run_id and config["plan_binding_digest"] == handoff["binding_digest"] and
            Path(config["permit_dsn_file"]).resolve() == args.permit_dsn_file.resolve(), "ML_EVAL_NATIVE_CONFIG_CHANGED")
    return result_handoff(config, args.permit_id)


def evaluate(args):
    """私有评估标准 → 已冻结的原 Run 与已接受计划 → 可选原许可 QA。无产品或模型调用。"""
    rubric = json.loads(read_private(within_assets(args.rubric), limit=8192))
    require(set(rubric) == {"classification", "baseline_sha", "candidate_sha", "target_capability",
                            "expected_bounded_outcome", "root_cause_or_release_claim"} and
            rubric["classification"] in {"FRESH_TWO_OBLIGATION_LOCAL_PRODUCT_CHANGE", "FRESH_REGISTERED_SCOPE_CHANGE",
                                        "DIRECTED_LOCAL_CONTROL", "KNOWN_REGRESSION"} and
            rubric["root_cause_or_release_claim"] is False and
            all(GIT_SHA.fullmatch(rubric[key]) for key in ("baseline_sha", "candidate_sha")) and
            rubric["baseline_sha"] != rubric["candidate_sha"] and rubric["target_capability"] in PROFILES,
            "ML_EVAL_RUBRIC_INVALID")
    requirement, prefix = PROFILES[rubric["target_capability"]]
    require(rubric["expected_bounded_outcome"] in {prefix+"PRESERVED", prefix+"REGRESSION"}, "ML_EVAL_EXPECTED_SCOPE_INVALID")
    project = json.loads(read_private(within_assets(args.project), limit=32768))
    dsn = read_private(args.runtime_dsn_file, limit=16384).decode().strip()
    snapshot = read_review_snapshot(dsn, args.run_id)
    run = snapshot["run"]
    state, bundle = run["state"], run["bundle"]
    require(bundle["baseline_sha"] == rubric["baseline_sha"] and bundle["candidate_sha"] == rubric["candidate_sha"] and
            requirement in bundle["requirement_refs"] and state["run_id"] == args.run_id,
            "ML_EVAL_RUBRIC_SCOPE_MISMATCH")
    permits = count_permits(args.permit_dsn_file, args.run_id)
    report = {"schema_version": 1, "scope": "ONE_LOCAL_REGISTERED_VERSION_CHANGE", "sample_classification": rubric["classification"],
              "run_id": args.run_id, "baseline_sha": rubric["baseline_sha"], "candidate_sha": rubric["candidate_sha"],
              "rubric_digest": digest(rubric), "required_capability": rubric["target_capability"], "requirement_ref": requirement,
              "model_call_statuses": [row["status"] for row in snapshot["calls"]], "permits_observed": permits,
              "planning_progress": recorded_planning_progress(snapshot, rubric["target_capability"], requirement),
              "native_observation": "NOT_EVALUATED", "forecast_matches": None, "current_candidate_coverage": [],
              "business_execution_authorized": False, "final_eligible": False, "release_authorized": False}
    if state["status"] != "PLANNED":
        require(args.permit_id is None, "ML_EVAL_ACCEPTED_PLAN_REQUIRED")
        return {**report, "planning_status": state["status"], "selection": "NO_ACCEPTED_PLAN"}
    handoff = validate_snapshot(snapshot, {"run_id": args.run_id, "baseline_sha": rubric["baseline_sha"],
                                          "candidate_sha": rubric["candidate_sha"]}, registered_local_project=project)
    plan = handoff["binding"]["plan"]
    # 编译后的计划绑定合同 ID，能力名称从同一已重验任务的登记合同恢复。
    matches = [contract["capability_ref"] for contract in bundle["planning_contracts"] if contract["id"] == plan["contract_ref"]]
    require(len(matches) == 1, "ML_EVAL_PLAN_CONTRACT_MISSING")
    chosen, = matches
    matched = chosen == rubric["target_capability"] and plan["requirement_ref"] == requirement
    report.update(planning_status=state["status"], selected_capability=chosen,
                  selection="TARGET_MATCHED" if matched else "TARGET_MISSED", plan_binding_digest=handoff["binding_digest"])
    if args.permit_id is None:
        return report
    require(matched and permits > 0, "ML_EVAL_NATIVE_PAIR_WRONG_TARGET")
    observed = native_observation(args, requirement, handoff)
    evidence = observed["evidence"]
    require(evidence["permit_id"] == str(args.permit_id) and evidence["plan_binding_digest"] == handoff["binding_digest"] and
            evidence["run_id"] == args.run_id, "ML_EVAL_NATIVE_EVIDENCE_CHANGED")
    comparison = evidence["comparison"]
    return {**report, "source_permit_id": str(args.permit_id), "evidence_digest": observed["evidence_digest"],
            "native_observation": observed_test_value(comparison, rubric["expected_bounded_outcome"]),
            "independent_verdict": comparison["independent_verdict"], "forecast_matches": comparison.get("forecast_matches")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("runtime-dsn-file", "permit-dsn-file", "project", "rubric"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--native-config", type=Path)
    parser.add_argument("--permit-id", type=UUID)
    args = parser.parse_args()
    require(bool(args.native_config) == bool(args.permit_id), "ML_EVAL_NATIVE_PAIR_REQUIRED")
    print(json.dumps(evaluate(args), allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", str(error))
        print(json.dumps({"status": "ML_SELECTION_AUDIT_BLOCKED",
                          "code": code if re.fullmatch(r"[A-Z_0-9]{1,100}", code) else type(error).__name__}))
        raise SystemExit(2) from None
