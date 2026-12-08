#!/usr/bin/env python3
"""重建一次已登记 C1 复验的动作状态，供复验调查及人工对账。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from uuid import UUID

from lease_codex_recheck import ACTOR, CodexC1Scope
from lease_lab_assets import digest, require, within_assets
from lease_lab_qa import side_evidence
from lease_lab_receipts import STAGES, read_step
from lease_result_handoff import completed_qa, read_completed_operations

STATES = {"RESERVED", "CANCELLED", "DISPATCHED", "COMPLETED", "UNKNOWN"}
UNCERTAIN = {"DISPATCHED", "UNKNOWN"}


def action_status(action, original):
    """对账按原 action ID 继续。历史未知标记和当前状态分别保留。"""
    return {"operation": action["operation_key"], "action_id": str(action["id"]), "status": action["status"],
            "original": original, "descriptor_digest": action["descriptor_digest"],
            "was_unknown": action["unknown_receipt"] is not None}


def side_status(scope, snapshot, basis, side, actions):
    """按运行器顺序读取精确文件和 QA，所缺阶段显式登记为 NOT_STARTED。"""
    folder = within_assets(scope.folder / side / "receipts")
    basis_digest = digest(basis)
    stages = []
    for name, (pool, method) in STAGES.items():
        row = actions.get(name)
        if row is None:
            stages.append({"operation": name, "status": "NOT_STARTED", "original": "UNAVAILABLE"})
            continue
        require(row["purpose"] == "EXECUTE" and row["pool"] == pool and row["target_id"] is None and
                row["descriptor"]["basis_digest"] == basis_digest and row["descriptor"]["method"] == method,
                "ML_CODEX_RECHECK_STATUS_STAGE_MISMATCH")
        original = "UNAVAILABLE"
        if row["status"] == "COMPLETED":
            read_step(folder, row)
            original = "REVALIDATED"
        elif row["status"] in UNCERTAIN and (folder / (name + ".private.json")).exists():
            read_step(folder, row, verify_settlement=False)
            original = "PRESENT_NOT_SETTLED"
        stages.append(action_status(row, original))

    qa = actions.get("verify.qa")
    qa_status = {"status": "NOT_STARTED", "original": "UNAVAILABLE"}
    if qa is not None:
        require(qa["purpose"] == "VERIFY" and qa["pool"] == "qa_checks" and qa["target_id"] is None and
                qa["descriptor"]["qa_binding_digest"] == scope.binding["qa_binding_digest"],
                "ML_CODEX_RECHECK_STATUS_QA_MISMATCH")
        qa_status = action_status(qa, "UNAVAILABLE")
        if qa["status"] == "COMPLETED":
            observation = side_evidence(snapshot, folder, basis["experiment_id"], basis_digest, basis["deadline_ms"])
            receipt, _ = completed_qa(snapshot, basis["experiment_id"], scope.qa_actor, observation)
            qa_status.update(original="REVALIDATED", receipt=receipt)

    reconciliations = []
    for key, row in actions.items():
        if key in STAGES or key == "verify.qa":
            continue
        target = actions.get(key.removeprefix("ml.reconcile."))
        require(key.startswith("ml.reconcile.") and target and target["operation_key"] in STAGES and
                row["purpose"] == "RECONCILE" and row["pool"] == "reconciliation" and row["target_id"] == target["id"] and
                row["descriptor"]["method"] == "GET", "ML_CODEX_RECHECK_STATUS_RECONCILIATION_MISMATCH")
        reconciliations.append({**action_status(row, "EXECUTION_TARGET"), "target_action_id": str(target["id"])})
    return {"candidate_sha": basis["commit"], "experiment_id": basis["experiment_id"], "stages": stages,
            "qa": qa_status, "reconciliations": reconciliations}


def recheck_status(scope, permit_id):
    """封存 ticket → 原许可与动作 → 只读状态；未结算动作仍使用原 action ID。"""
    scope.check_current_source()
    snapshot = read_completed_operations(scope.original_config["permit_dsn_file"], permit_id)
    permit = snapshot["permit"]
    require(permit["id"] == permit_id and permit["actor_ref"] == ACTOR and
            permit["status"] in {"ACTIVE", "REVOKED"} and permit["binding"] == scope.binding and
            permit["binding_digest"] == digest(scope.binding), "ML_CODEX_RECHECK_STATUS_SCOPE_MISMATCH")
    by_experiment = {basis["experiment_id"]: {} for basis in scope.bases.values()}
    for row in snapshot["actions"]:
        experiment, key = row["experiment_id"], row["operation_key"]
        require(row["permit_id"] == permit_id and experiment in by_experiment and key not in by_experiment[experiment] and
                row["units"] == 1 and row["status"] in STATES and row["descriptor_digest"] == digest(row["descriptor"]),
                "ML_CODEX_RECHECK_STATUS_ACTION_MISMATCH")
        by_experiment[experiment][key] = row
    sides = {side: side_status(scope, snapshot, basis, side, by_experiment[basis["experiment_id"]])
             for side, basis in scope.bases.items()}
    body = {"schema_version": 1, "status": "RECHECK_EXECUTION_SNAPSHOT", "recheck_subject_digest": scope.subject_digest,
            "run_id": str(scope.run_id), "permit_id": str(permit_id), "permit_state": permit["status"],
            "sides": sides, "unsettled_actions": [str(row["id"]) for row in snapshot["actions"] if row["status"] in UNCERTAIN],
            "independent_pair_qa_available": all(row["qa"]["original"] == "REVALIDATED" for row in sides.values()),
            "business_verdict": "NOT_EVALUATED_IN_STATUS", "current_candidate_coverage": [],
            "final_eligible": False, "release_authorized": False}
    return {**body, "snapshot_digest": digest(body)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    print(json.dumps(recheck_status(CodexC1Scope(args.ticket), args.permit_id), ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error)
        known = code.startswith("ML_") and code.isascii() and all(c.isupper() or c in "_0123456789" for c in code)
        print(json.dumps({"status": "RECHECK_STATUS_UNAVAILABLE",
                          "code": code if known else "ML_CODEX_RECHECK_STATUS_FAILED"}), file=sys.stderr)
        raise SystemExit(2) from None
