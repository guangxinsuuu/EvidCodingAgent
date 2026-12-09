#!/usr/bin/env python3
"""为后续修复草案重读前一次独立复验原件。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys
from uuid import UUID

from lease_codex_recheck import CodexC1Scope, REPAIR_PATH
from lease_codex_recheck_status import completed_originals
from lease_lab_assets import git_bytes, read_private, require, within_assets
from lease_result_handoff import read_completed_operations


def source_for_followup(scope, permit_id):
    """原生动作已结算并清理后，返回同一失败义务的准确 Git 输入证明。"""
    original = scope.results(permit_id)
    permit = read_completed_operations(scope.original_config["permit_dsn_file"], permit_id)["permit"]
    require(permit["status"] == "REVOKED" and scope.read_binding_current(permit),
            "ML_FOLLOWUP_CLOSED_PERMIT_REQUIRED")
    # close_completed 查看准确标签下的清理情况，再原子封存完成记录。
    # 单独看到 QA 回执、许可撤销或工作区文件都不等于完成独立复验。
    sealed = json.loads(read_private(within_assets(scope.folder / "result-originals.private.json"), limit=256_000))
    require(sealed == original and original["evidence"]["verdict"] == "SCOPED_RECOVERY_REGRESSION",
            "ML_FOLLOWUP_SEALED_REGRESSION_REQUIRED")
    current = completed_originals(scope, permit_id)
    source = git_bytes(scope.repo, "show", scope.candidate["commit"] + ":" + REPAIR_PATH)
    source_sha = sha256(source).hexdigest()
    require(current["evidence"]["verdict"] == "SCOPED_RECOVERY_REGRESSION" and
            source_sha == scope.bases["candidate"]["source_hashes"][REPAIR_PATH],
            "ML_FOLLOWUP_CANDIDATE_SOURCE_CHANGED")
    return {"status": "LOCAL_FOLLOWUP_SOURCE_REVALIDATED", "schema_version": 1,
            "experiment_run_id": str(scope.run_id), "permit_id": str(permit_id),
            "evidence_digest": current["evidence_digest"], "subject_digest": scope.subject_digest,
            "candidate": scope.candidate, "source_path": REPAIR_PATH, "source_sha256": source_sha,
            "repair_authorized": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    print(json.dumps(source_for_followup(CodexC1Scope(args.ticket), args.permit_id), allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print('{"status":"LOCAL_FOLLOWUP_SOURCE_UNAVAILABLE"}', file=sys.stderr)
        raise SystemExit(2) from None
