#!/usr/bin/env python3
"""已结算的坏图片 B/C 原件 → 当前候选配对材料。此入口只读。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
from uuid import UUID

from lease_lab_assets import digest, require
from lease_result_handoff import completed_qa, read_completed_operations
from phase_result_handoff import compare_observations
from registered_invalid_image_trial import RegisteredInvalidImageTrial, SIDES, load_config, side_evidence

RESULT_PROFILE = "ml-invalid-image-v1"
CHECK = "malformed_image_terminal_and_queue_settlement"


def result_handoff(config, permit_id):
    """通过原计划、容器身份和两个独立 QA 回执重建配对。执行器摘要与原许可精确相符。"""
    trial = RegisteredInvalidImageTrial(config, read_only=True)
    audited = trial.settlement("audit", trial.qa_actor, permit_id=permit_id)
    snapshot = read_completed_operations(config["permit_dsn_file"], permit_id)
    permit = snapshot["permit"]
    require(permit["binding_digest"] == digest(trial.binding) and permit["binding"] == trial.binding,
            "ML_INVALID_IMAGE_RESULT_SCOPE_CHANGED")
    originals = {side: side_evidence(snapshot, trial.folder / side / "receipts", basis["experiment_id"],
                                     digest(basis), trial.fixture) for side, basis in trial.bases.items()}
    require(digest(originals) == audited["observation_digest"], "ML_INVALID_IMAGE_RESULT_ORIGINAL_CHANGED")
    plan = trial.handoff["binding"]["plan"]
    incomplete = audited["status"] == "INCONCLUSIVE"
    sides, follow_up = {}, {}
    for side in SIDES:
        receipt, follow = completed_qa(snapshot, trial.bases[side]["experiment_id"], trial.qa_actor, originals[side])
        require(receipt == audited["qa"][side], "ML_INVALID_IMAGE_RESULT_QA_CHANGED")
        actual = {"main": None, "control": None} if incomplete else audited["actual"][side]
        failed = not incomplete and actual["main"] is False
        gaps = [{"check": CHECK, "reason": "INDEPENDENT_COMPARISON_INCONCLUSIVE"}] if incomplete else []
        sides[side] = {
            "schema_version": 1, "status": "INDEPENDENT_PHASE_RESULT", "side": side,
            "run_id": config["run_id"], "permit_id": str(permit_id), "candidate_sha": config[side + "_sha"],
            "plan_binding_digest": trial.binding["plan_binding_digest"], "qa_binding_digest": trial.binding["qa_binding_digest"],
            "qa_receipt": receipt, "scoped_result": "INCOMPLETE" if incomplete else "FAIL" if failed else "PASS_SCOPED_DETERMINISTIC_CHECKS",
            "gaps": gaps, "semantic_quality_status": "NOT_FULLY_EVALUATED", "business_reexecuted": False,
            "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False,
            "plan_observations": {
                "status": "INCOMPLETE" if incomplete else "OBSERVED", "observation_field": plan["observation_field"], "actual": actual,
                "assertion": {"authority": "VERSION_BOUND_RULE_ASSERTION", "obligation_ref": plan["obligation_ref"],
                              "expected": plan["expected_value"], "satisfied": actual["main"], "complete_requirement_coverage": False},
            },
        }
        follow_up[side] = {**follow, "original_ref": "qa:" + receipt["attempt_id"], "output_sha256": receipt["output_sha256"],
                           "findings": [], "incomplete_cases": gaps,
                           "failed_checks": [{"name": CHECK, "stage": "transition", "status": "FAIL",
                                              "label": plan["main_case"]}] if failed else []}
    comparison = compare_observations(plan, sides)
    comparison.update(independent_verdict=audited["status"], observation_digest=audited["observation_digest"])
    evidence = {
        "schema_version": 1, "kind": "PAIRED_PHASE_OBSERVATIONS", "result_profile": RESULT_PROFILE, "run_id": config["run_id"],
        "parent_bundle_digest": trial.handoff["binding"]["bundle_digest"], "permit_id": str(permit_id),
        "permit_binding_digest": permit["binding_digest"], "plan_binding_digest": trial.binding["plan_binding_digest"],
        "qa_binding_digest": trial.binding["qa_binding_digest"], "baseline_sha": config["baseline_sha"],
        "candidate_sha": config["candidate_sha"], "plan": plan, "sides": sides, "comparison": comparison, "qa_follow_up": follow_up,
        "authority": "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS", "business_reexecuted": False,
        "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False,
    }
    return {"status": "PHASE_RESULT_HANDOFF_READY", "evidence": evidence, "evidence_digest": digest(evidence),
            "execution_permission_current_status": permit["status"], "source_access": "REAUTHORIZED_FOR_THIS_READ_ONLY",
            "original_qa_receipts_revalidated": True, "fresh_business_execution": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(result_handoff(load_config(args.config), args.permit_id), ensure_ascii=False, allow_nan=False))
    except Exception as error:
        code = getattr(error, "code", str(error))
        print(json.dumps({"status": "NOT_COMPLETED",
                          "error_code": code if re.fullmatch(r"[A-Z_0-9]{1,100}", code) else "ML_INVALID_IMAGE_RESULT_UNAVAILABLE"}))
        raise SystemExit(2) from None
