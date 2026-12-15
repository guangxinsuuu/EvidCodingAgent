"""把已完成的长轮询观察登记到原许可，仅从独立账本读取，不再调用产品或模型。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
from uuid import UUID

from github_r6_replay_recheck import ACTOR, GitHubReplayRepairRecheck
from phase_action_settlement import CompletionReader, completed_original
from phase_evidence import digest, require
from phase_review import SIDES, experiment_locks


def observation_receipt(action, original):
    """短回执保持原格式。长观察保存完整有序引用清单的摘要，原清单及文件仍锁在业务账本。"""
    require(re.fullmatch(r"(late_usage|post_claim_usage)\.observe\.j[12]\.[1-3]", action["operation_key"]) and
            action["purpose"] == "EXECUTE" and action["pool"] == "observations" and action["units"] == 1 and
            action["target_id"] is None and action["descriptor"]["kind"] == "OBSERVE_JOB" and
            action["descriptor"]["effect"] == "READ", "REPLAY_SETTLEMENT_ONLY_FOR_JOB_OBSERVATION")
    if len(str(original)) <= 32768:
        return original
    refs = original["evidence_refs"]
    return {"format": "OBSERVATION_EVIDENCE_INDEX_V1", "phase_operation_id": original["phase_operation_id"],
            "result_digest": original["result_digest"], "evidence_count": len(refs), "evidence_index_sha256": digest(refs)}


def settle_observation(config, permit_id, action_id, reader_file):
    """先校验原派发、独立观察与每份原件，再以同一 action ID 结算。幂等重入不消费预算。"""
    controller = GitHubReplayRepairRecheck(config, check_resources=False)
    require(reader_file.is_absolute() and reader_file != Path(controller.phase["experiment_dsn_file"]),
            "REPLAY_SETTLEMENT_DISTINCT_READER_REQUIRED")
    reader = CompletionReader(reader_file)
    with experiment_locks(controller.phase):
        snapshot = reader.snapshot(permit_id)
        permit = controller.scoped_permit(permit_id)
        plan = controller.current_plan()
        require(permit == snapshot["permit"] and permit["actor_ref"] == ACTOR and
                permit["binding"]["plan_binding_digest"] == plan["binding_digest"], "REPLAY_SETTLEMENT_WRONG_PERMIT")
        action = next((row for row in snapshot["actions"] if row["id"] == action_id), None)
        require(action is not None and action["permit_id"] == permit_id and
                action["status"] in {"DISPATCHED", "UNKNOWN", "COMPLETED"}, "REPLAY_SETTLEMENT_WRONG_ACTION")
        matches = [side for side in SIDES if permit["binding"][side]["experiment_id"] == action["experiment_id"]]
        require(len(matches) == 1, "REPLAY_SETTLEMENT_WRONG_SIDE")
        side = matches[0]
        expected = permit["binding"][side]
        directory = Path(controller.phase[side]["directory"])
        require(expected["candidate_sha"] == controller.candidates[side]["commit"] and
                action["descriptor_digest"] == digest(action["descriptor"]) and
                action["descriptor"]["basis_digest"] == expected["deployment_binding_digest"], "REPLAY_SETTLEMENT_WRONG_SUBJECT")
        original = completed_original(reader.experiment_snapshot(directory.name), expected, action, directory)
        require(original is not None, "REPLAY_SETTLEMENT_ORIGINAL_UNCONFIRMED")
        receipt = observation_receipt(action, original)
        require(controller.current_plan()["binding_digest"] == plan["binding_digest"], "REPLAY_SETTLEMENT_PLAN_CHANGED")
        controller.store.record_outcome(permit_id, action_id, status="COMPLETED", receipt=receipt)
        return {"status": "ORIGINAL_JOB_OBSERVATION_SETTLED", "permit_id": str(permit_id), "action_id": str(action_id),
                "receipt_digest": digest(receipt), "evidence_count": len(original["evidence_refs"]),
                "compact": "format" in receipt, "business_reexecuted": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--action-id", type=UUID, required=True)
    parser.add_argument("--permit-reader-dsn-file", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(settle_observation(args.config, args.permit_id, args.action_id, args.permit_reader_dsn_file)))
    except Exception as error:
        print(json.dumps({"status": "REPLAY_OBSERVATION_NOT_SETTLED", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
