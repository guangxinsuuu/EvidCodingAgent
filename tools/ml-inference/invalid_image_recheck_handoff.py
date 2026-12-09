#!/usr/bin/env python3
"""已关闭的坏图片 C1 复验 → 两侧 QA 原件与确切 Git 差异。此入口只读。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from uuid import UUID

from invalid_image_codex_recheck import InvalidImageRecheck, REPAIR_PATH
from lease_lab_assets import digest, git_bytes, require
from lease_result_handoff import completed_qa, read_completed_operations
from registered_invalid_image_trial import side_evidence


def read_originals(trial, permit_id):
    """可信 Runner 负责结算；此处从新许可、C1 Git 对象和原 QA 回执重建读入。"""
    closed = trial.completed(permit_id)
    snapshot = read_completed_operations(trial.config["permit_dsn_file"], permit_id)
    observations, qa = {}, {}
    for side, basis in trial.bases.items():
        observations[side] = side_evidence(snapshot, trial.folder / side / "receipts", basis["experiment_id"],
                                           digest(basis), trial.fixture)
        receipt, qa[side] = completed_qa(snapshot, basis["experiment_id"], trial.qa_actor, observations[side])
        require(receipt == closed["result"]["qa"][side], "ML_INVALID_RECHECK_QA_CUSTODY_CHANGED")
    require(digest(observations) == closed["result"]["observation_digest"], "ML_INVALID_RECHECK_OBSERVATIONS_CHANGED")
    candidate = trial.candidate["commit"]
    deltas = {}
    for label, before in (("baseline", trial.baseline["commit"]), ("repair_input", trial.repair_input["commit"])):
        paths = git_bytes(trial.repo, "diff", "--name-only", "-z", "--no-renames", before, candidate)
        require(paths in (b"", (REPAIR_PATH + "\0").encode()) and (label != "repair_input" or paths),
                "ML_INVALID_RECHECK_DIFF_OUTSIDE_SCOPE")
        patch = git_bytes(trial.repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", before, candidate, "--", REPAIR_PATH)
        require(len(patch) <= 16_384 and b"\0" not in patch, "ML_INVALID_RECHECK_DIFF_LIMIT")
        deltas[label] = patch.decode("utf-8")
    evidence = {"schema_version": 2, "kind": "ML_INVALID_IMAGE_RECHECK_OBSERVATIONS",
                "authority": "ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_INVALID_IMAGE_RECHECK",
                "recheck_subject_digest": trial.subject_digest, "run_id": trial.run_id, "permit_id": str(permit_id),
                "comparison_baseline": trial.baseline, "repair_input": trial.repair_input, "candidate": trial.candidate,
                "original_obligation": trial.retained, "file": REPAIR_PATH, "deltas": deltas,
                "verdict": closed["result"]["status"], "independent_qa": qa, "current_candidate_coverage": [],
                "business_execution_authorized": False, "final_eligible": False, "release_authorized": False}
    return {"status": "LOCAL_RECHECK_RESULT_ORIGINALS_READY", "evidence": evidence, "evidence_digest": digest(evidence)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(read_originals(InvalidImageRecheck(args.ticket, read_only=True), args.permit_id), allow_nan=False))
    except Exception:
        print('{"status":"ML_INVALID_RECHECK_ORIGINALS_UNAVAILABLE"}')
        raise SystemExit(2) from None
