"""独立只读角色核对 R6 原生试验、执行许可与接受的父计划。"""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from uuid import UUID

from guarded_phase import executor_digest
from phase_evidence import ROOT, digest, read_private, require
from phase_result_reader import PhasePermitReader
from saas_r6_guarded_replay import POST_ACTIONS
from saas_r6_post_reevaluation_originals import ReplayLedgerReader


def bind_guarded_replay(comparison, approval, trials, admission):
    """对照结果已重算。逐条核对许可中的新写请求与原试验中的确切回执。"""
    require(isinstance(admission, dict) and set(admission) == {"permit_id", "permit_binding_digest", "reader_dsn_file"}
            and Path(admission["reader_dsn_file"]).is_absolute(), "R6_REPLAY_READBACK_PERMIT_CONFIG_INVALID")
    permit_id = UUID(admission["permit_id"])
    snapshot = PhasePermitReader(Path(admission["reader_dsn_file"])).snapshot(permit_id)
    permit, actions = snapshot["permit"], snapshot["actions"]
    binding = permit["binding"]
    require(permit["id"] == permit_id and permit["binding_digest"] == digest(binding) == admission["permit_binding_digest"]
            and binding["run_id"] == comparison["run_id"] and binding["plan_binding_digest"] == approval["binding_digest"]
            and binding["executor_digest"] == executor_digest() and permit["used"]["product_requests"] == 16
            and all(row["status"] == "COMPLETED" for row in actions if row["purpose"] == "EXECUTE"),
            "R6_REPLAY_READBACK_PERMIT_MISMATCH")
    expected_extension = sha256(Path(__file__).with_name("saas_r6_guarded_replay.py").read_bytes()).hexdigest()
    expected_post = 0
    for side in ("baseline", "candidate"):
        original, identity = trials[side], comparison["sides"][side]
        experiment, trial = original["experiment"], original["trial_id"]
        require(binding[side]["experiment_id"] == experiment and binding[side]["candidate_sha"] == identity["commit"]
                and identity["recorded_executor_sha256"] == expected_extension, "R6_REPLAY_READBACK_SIDE_MISMATCH")
        directory = ROOT / "artifacts/phase-experiments" / experiment
        role = read_private(Path(original["reader_dsn_file"]), limit=16384).decode().strip()
        ledger = ReplayLedgerReader(role, experiment, trial, directory)
        require(ledger.experiments[experiment]["configuration_sha256"] == binding[side]["deployment_binding_digest"],
                "R6_REPLAY_READBACK_DEPLOYMENT_MISMATCH")
        completed = {row["operation_key"]: row for row in actions if row["experiment_id"] == experiment}

        def check(permit_key, operation, pool, receipt):
            action = completed.get(permit_key)
            require(action and action["status"] == "COMPLETED" and action["purpose"] == "EXECUTE" and action["pool"] == pool
                    and action["receipt"] == receipt and action["descriptor"]["request_digest"] == digest(operation["request"]),
                    "R6_REPLAY_READBACK_ACTION_MISMATCH")

        for case in ("late_usage", "post_claim_usage"):
            for stage in ("submit", "retry", "reevaluate"):
                key = case+"."+stage
                op = ledger.completed(experiment, key, "PRODUCT_REQUEST", "WRITE")
                check(key, op, "product_requests", {"phase_operation_id": op["operation_id"], "result_digest": digest(op["result"]),
                                                   "evidence_refs": op["evidence_refs"]})
            for stage, (kind, effect, pool) in POST_ACTIONS.items():
                key = case+"."+stage
                op = ledger.completed(trial, key, kind, effect)
                check("post-replay."+key, op, pool, {"trial_id": trial, "phase_operation_id": op["operation_id"],
                                                    "result_digest": digest(op["result"]), "evidence_refs": op["evidence_refs"]})
                expected_post += 1
    require(sum(row["operation_key"].startswith("post-replay.") for row in actions) == expected_post,
            "R6_REPLAY_READBACK_POST_ACTION_SET_MISMATCH")
    return {**comparison, "scope": "GUARDED_NATIVE_TRIALS_FOR_ACCEPTED_PLAN", "executed_by_this_plan": True,
            "execution_permit_id": str(permit_id), "execution_permit_binding_sha256": permit["binding_digest"]}
