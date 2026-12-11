"""客服 C1 的原许可快照 → 有界动作状态。数据库保持只读，不派发业务或 QA。"""
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from guarded_phase import step_pool
from phase_evidence import digest, require
from phase_result_handoff import completed_side
from phase_review import SIDES, qa_identity
from saas_r6_repair_recheck import ACTOR


STAGES = ("initial", "submit", "observe.j1", "dispatch", "aggregate", "receive", "reconcile",
          "seal", "retry", "reevaluate", "observe.j2", "observe.old")
ACTION_STATES = {"RESERVED", "DISPATCHED", "UNKNOWN", "COMPLETED", "CANCELLED"}
UNSETTLED = {"DISPATCHED", "UNKNOWN"}


def action_ref(row):
    """只输出动作身份及账本状态。账本 COMPLETED 只说明该步已结算。"""
    return {"action_id": str(row["id"]), "operation": row["operation_key"], "status": row["status"],
            "pool": row["pool"], "was_unknown": row["unknown_receipt"] is not None}


def phase_stage(key, descriptor, row, expected, groups):
    """复用执行器对阶段类型和预算池的定义，按真实尝试号保留阶段进展。"""
    scenario, _, suffix = key.partition(".")
    match = re.fullmatch(r"(observe\.j[12]|aggregate)\.(\d+)", suffix)
    stage, attempt = (match[1], int(match[2])) if match else (suffix, 1)
    require(scenario in groups and stage in STAGES and row["purpose"] == "EXECUTE" and row["target_id"] is None and
            descriptor["basis_digest"] == expected["deployment_binding_digest"] and
            row["pool"] == step_pool(key, descriptor["kind"], descriptor["effect"]),
            "SAAS_R6_RECHECK_DIAGNOSTIC_PHASE_MISMATCH")
    groups[scenario][stage].append((attempt, row))


def side_status(trial, snapshot, permit_id, side, rows, qa_identity_value):
    binding = snapshot["permit"]["binding"]
    expected = binding[side]
    groups = {trial.plan[key]: {stage: [] for stage in STAGES} for key in ("main_case", "control_case")}
    by_id = {row["id"]: row for row in rows.values()}
    qa = {"status": "NOT_STARTED", "original": "UNAVAILABLE"}
    reconciliations = []
    for key, row in rows.items():
        descriptor = row["descriptor"]
        if key == "verify.qa":
            require(row["purpose"] == "VERIFY" and row["pool"] == "qa_checks" and row["target_id"] is None and
                    descriptor["kind"] == "INDEPENDENT_PHASE_QA" and descriptor["method"] == "READ_ONLY_CHECKER" and
                    descriptor["qa_binding_digest"] == binding["qa_binding_digest"], "SAAS_R6_RECHECK_DIAGNOSTIC_QA_MISMATCH")
            qa = {**action_ref(row), "original": "UNAVAILABLE"}
            if row["status"] == "COMPLETED":
                result, original = completed_side(trial.result_phase, snapshot, permit_id, side, trial.plan, qa_identity_value)
                qa.update(original="REVALIDATED", original_ref=original["original_ref"],
                          output_sha256=original["output_sha256"], scoped_result=result["scoped_result"])
        elif row["purpose"] == "RECONCILE":
            target = by_id.get(row["target_id"])
            require(target and target["purpose"] == "EXECUTE" and row["pool"] == "reconciliation" and
                    descriptor.get("method") in {"GET", "HEAD", "SELECT"}, "SAAS_R6_RECHECK_DIAGNOSTIC_RECONCILIATION_MISMATCH")
            reconciliations.append({**action_ref(row), "target_action_id": str(target["id"])})
        else:
            phase_stage(key, descriptor, row, expected, groups)

    scenarios = {}
    for scenario, stages in groups.items():
        # 对多次聚合/Job 查询保留次数及最新动作。旧的未结算动作另列，避免把较新观察当成对账。
        scenarios[scenario] = [
            {"stage": stage, "attempts": len(attempts), **action_ref(max(attempts, key=lambda item: item[0])[1])}
            if attempts else {"stage": stage, "status": "NOT_STARTED"}
            for stage, attempts in stages.items()
        ]
    return {"candidate_sha": expected["candidate_sha"], "experiment_id": expected["experiment_id"],
            "scenarios": scenarios, "qa": qa, "reconciliations": reconciliations,
            "unsettled": [action_ref(row) for row in rows.values() if row["status"] in UNSETTLED]}


def execution_status(trial, permit_id):
    """受信 C1 封存与许可 → 单次只读 PG 快照。仅当 QA 已结算时读该侧原 QA。"""
    snapshot = trial.store.snapshot(permit_id)
    permit = snapshot["permit"]
    binding = permit["binding"]
    require(permit["id"] == permit_id and permit["actor_ref"] == ACTOR and permit["status"] in {"ACTIVE", "REVOKED"} and
            binding["execution_config_digest"] == trial.config_digest and binding["run_id"] == trial.run_id and
            binding.get("qa_profile", "saas-phase-v1") == "saas-phase-v1" and permit["binding_digest"] == digest(binding) and
            all(binding[side]["candidate_sha"] == trial.phase[side + "_sha"] and
                binding[side]["experiment_id"] == Path(trial.phase[side]["directory"]).name for side in SIDES),
            "SAAS_R6_RECHECK_DIAGNOSTIC_PERMIT_MISMATCH")
    trial.verified_plan(binding, historical=True)
    actions = {binding[side]["experiment_id"]: {} for side in SIDES}
    for row in snapshot["actions"]:
        experiment, key = row["experiment_id"], row["operation_key"]
        require(row["permit_id"] == permit_id and experiment in actions and key not in actions[experiment] and
                row["units"] == 1 and row["status"] in ACTION_STATES and row["descriptor_digest"] == digest(row["descriptor"]),
                "SAAS_R6_RECHECK_DIAGNOSTIC_ACTION_MISMATCH")
        actions[experiment][key] = row
    if any(rows.get("verify.qa", {}).get("status") == "COMPLETED" for rows in actions.values()):
        with TemporaryDirectory(prefix="egap-r6-diagnostic-qa-") as directory:
            qa = qa_identity(trial.phase, Path(directory).resolve())
        require(digest(qa) == binding["qa_binding_digest"], "SAAS_R6_RECHECK_QA_CHANGED")
    else:
        qa = None
    sides = {side: side_status(trial, snapshot, permit_id, side, actions[binding[side]["experiment_id"]], qa) for side in SIDES}
    paired = all(row["qa"]["original"] == "REVALIDATED" for row in sides.values())
    require(not paired, "SAAS_R6_RECHECK_DIAGNOSTIC_REQUIRES_OPEN_EVIDENCE")
    return {"status": "RECHECK_EXECUTION_SNAPSHOT", "recheck_subject_digest": trial.subject_digest,
            "run_id": trial.run_id, "permit_id": str(permit_id), "permit_state": permit["status"], "sides": sides,
            "unsettled_actions": [item["action_id"] for side in SIDES for item in sides[side]["unsettled"]],
            "independent_pair_qa_available": False, "business_verdict": "NOT_EVALUATED_IN_STATUS",
            "current_candidate_coverage": [], "final_eligible": False, "release_authorized": False}
