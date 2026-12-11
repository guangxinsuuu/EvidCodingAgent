#!/usr/bin/env python3
"""从已结算的原生重放回执补登记同一许可动作，不再发送业务请求。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from uuid import UUID

from execution_permits import require
from github_r6_guarded_replay import GitHubGuardedReplayInstallation, read_historical_github_replay
from phase_evidence import digest, read_private
from phase_result_reader import PhasePermitReader
from phase_review import SIDES, experiment_locks
from saas_r6_guarded_replay import GuardedReplayInstallation, replay_step_pool
from saas_r6_post_reevaluation_originals import ReplayLedgerReader
from saas_r6_post_reevaluation_replay import PROFILE


def replay_original(ledger, expected, action, extension_digest):
    """只接收原交易账本的完整回执。现时 Job 状态不能替代过去那次 HTTP 回执。"""
    directory = ledger.directory
    original_id = expected["experiment_id"]
    descriptor = action["descriptor"]
    trial = descriptor["replay_trial_id"]
    original, replay = (ledger.experiments[key] for key in (original_id, trial))
    basis = original["configuration"]
    require(directory.name == original_id == basis["experiment_id"] == action["experiment_id"] and
            trial == "r6-replay-" + digest([original_id, basis])[:24] and
            basis["candidate"] == original["candidate"] == replay["candidate"] and
            basis["candidate"]["sut_commit"] == expected["candidate_sha"] and
            basis == replay["configuration"] and
            original["configuration_sha256"] == replay["configuration_sha256"] ==
            descriptor["basis_digest"] == expected["deployment_binding_digest"] and
            all(digest(row[key]) == row[key + "_sha256"] for row in (original, replay)
                for key in ("candidate", "configuration", "inputs")) and
            replay["inputs"] == {"profile": PROFILE, "executor_sha256": extension_digest, "original_experiment_id": original_id},
            "R6_REPLAY_SETTLEMENT_EXPERIMENT_CHANGED")
    operation_key = action["operation_key"].removeprefix("post-replay.")
    operation = ledger.get_operation(trial, operation_key)
    if operation is None or operation["status"] != "COMPLETED":
        return None
    op = ledger.completed(trial, operation_key, descriptor["kind"], descriptor["effect"])
    require(op["operation_id"] == digest([trial, operation_key]) and
            op["request_sha256"] == descriptor["request_digest"], "R6_REPLAY_SETTLEMENT_ORIGINAL_REQUEST_CHANGED")
    return {"trial_id": trial, "phase_operation_id": op["operation_id"], "result_digest": digest(op["result"]),
            "evidence_refs": op["evidence_refs"]}


def settle_replay_action(controller, permit_id, action_id, reader_file):
    """阶段锁 → 已安装许可 → 独立只读原件 → 同一 action_id 结算。撤销继续约束新派发。"""
    require(reader_file.is_absolute() and reader_file != controller.experiment_file, "R6_REPLAY_SETTLEMENT_READER_REQUIRED")
    reader = PhasePermitReader(reader_file)
    with experiment_locks(controller.phase):
        permit = controller.scoped_permit(permit_id)
        binding = permit["binding"]
        require(binding["run_id"] == controller.phase["run_id"] and permit["actor_ref"] == controller.phase["actor_ref"],
                "R6_REPLAY_SETTLEMENT_PERMIT_CHANGED")
        snapshot = reader.snapshot(permit_id)
        require(snapshot["permit"] == permit, "R6_REPLAY_SETTLEMENT_READER_SCOPE_CHANGED")
        action = next((row for row in snapshot["actions"] if row["id"] == action_id), None)
        require(action and action["permit_id"] == permit_id and action["purpose"] == "EXECUTE" and
                action["target_id"] is None and action["units"] == 1 and action["operation_key"].startswith("post-replay.") and
                action["status"] in {"DISPATCHED", "UNKNOWN", "COMPLETED"}, "R6_REPLAY_SETTLEMENT_ACTION_CHANGED")
        side = next((side for side in SIDES if binding[side]["experiment_id"] == action["experiment_id"]), None)
        require(side and binding[side]["candidate_sha"] == controller.phase[side + "_sha"], "R6_REPLAY_SETTLEMENT_SIDE_CHANGED")
        descriptor = action["descriptor"]
        key = action["operation_key"].removeprefix("post-replay.")
        require(action["descriptor_digest"] == digest(descriptor) and
                action["pool"] == replay_step_pool(key, descriptor["kind"], descriptor["effect"]),
                "R6_REPLAY_SETTLEMENT_DESCRIPTOR_CHANGED")

        def check_authority():
            if isinstance(controller, GitHubGuardedReplayInstallation) and permit["status"] == "REVOKED":
                # 撤销后只验证封存批准与现有来源读取权，仍不具备实际派发资格。
                expected = {key: controller.phase[key] for key in ("run_id", "baseline_sha", "candidate_sha")}
                approved = read_historical_github_replay(controller.github_replay_file,
                    {**expected, "bundle_digest": controller.config["bundle_digest"]},
                    {"reader_dsn_file": str(reader_file), "permit_id": str(permit_id), "permit_binding_digest": permit["binding_digest"]})
            else:
                approved = controller.current_plan()
            require(approved["binding_digest"] == binding["plan_binding_digest"], "R6_REPLAY_SETTLEMENT_AUTHORITY_CHANGED")

        check_authority()
        ledger = ReplayLedgerReader(read_private(reader_file, limit=16384).decode().strip(), action["experiment_id"],
                                    descriptor["replay_trial_id"], Path(controller.phase[side]["directory"]))
        receipt = replay_original(ledger, binding[side], action, controller.extension_digest)
        if receipt is not None:
            # 读取期间可能改变来源权限。原动作允许结算，证据来源仍须在落账前有效。
            check_authority()
            controller.store.record_outcome(permit_id, action_id, status="COMPLETED", receipt=receipt)
        return {"status": "ORIGINAL_R6_REPLAY_ACTION_SETTLED" if receipt else "ORIGINAL_R6_REPLAY_RESULT_UNCONFIRMED",
                "permit_id": str(permit_id), "action_id": str(action_id), "operation": action["operation_key"],
                "side": side, "business_reexecuted": False, "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", choices=("local", "github"), required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-reader-dsn-file", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--action-id", type=UUID, required=True)
    args = parser.parse_args()
    family = GitHubGuardedReplayInstallation if args.origin == "github" else GuardedReplayInstallation
    result = settle_replay_action(family(args.config, check_resources=False), args.permit_id, args.action_id, args.permit_reader_dsn_file)
    print(json.dumps(result))
    return 0 if result["status"] == "ORIGINAL_R6_REPLAY_ACTION_SETTLED" else 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"status": "R6_REPLAY_SETTLEMENT_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
