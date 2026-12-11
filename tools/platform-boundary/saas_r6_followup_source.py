#!/usr/bin/env python3
"""为客服 R6 后续修复提案复核已关闭的 B/C1 复验及实际 C1 文件。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
from uuid import UUID

from phase_evidence import canonical, read_private, require
from saas_r6_recheck_originals import FIELDS, project_originals
from saas_r6_repair_recheck import SCOPE_PATH


def read_source_sha(repo, candidate):
    """读取封存 Git 对象，不执行工作树、替换对象或 Git 扩展。"""
    command = ("git", "--no-replace-objects", "-C", repo)
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_NO_LAZY_FETCH": "1"}

    def read(*args):
        result = subprocess.run((*command, *args), capture_output=True, timeout=8, env=env, check=False)
        require(result.returncode == 0, "SAAS_R6_FOLLOWUP_GIT_SOURCE_UNAVAILABLE")
        return result.stdout

    commit = candidate["commit"]
    require(read("rev-parse", commit + "^{tree}").decode().strip() == candidate["tree"],
            "SAAS_R6_FOLLOWUP_GIT_TREE_CHANGED")
    blob = commit + ":" + SCOPE_PATH
    size = int(read("cat-file", "-s", blob).decode().strip())
    require(0 < size <= 256 * 1024, "SAAS_R6_FOLLOWUP_GIT_SOURCE_LIMIT")
    content = read("cat-file", "blob", blob)
    require(len(content) == size and b"\0" not in content, "SAAS_R6_FOLLOWUP_GIT_SOURCE_CHANGED")
    return sha256(content).hexdigest()


def open_prior_recheck(filename, lineage=()):
    """读取同一修复链的上一次已登记复验，使用其独立只读身份。"""
    from saas_r6_followup_recheck import open_r6_recheck

    config = json.loads(read_private(filename, limit=16384))
    require(isinstance(config, dict) and set(config) == FIELDS and config["schema_version"] == 1 and
            all(isinstance(config[key], str) and Path(config[key]).is_absolute() for key in FIELDS - {"schema_version"}),
            "SAAS_R6_FOLLOWUP_CONFIG_INVALID")
    return open_r6_recheck(Path(config["recheck_config_file"]), check_resources=False, lineage=lineage,
                           permit_reader_dsn_file=Path(config["permit_reader_dsn_file"]),
                           original_permit_reader_dsn_file=Path(config["original_permit_reader_dsn_file"]))


def prove_closed_counterexample(trial, permit_id):
    """同一独立 QA 摘要、已关闭许可和当前 Git 文件共同限定下一次修复。"""
    snapshot = trial.store.snapshot(permit_id)
    # 回流读取允许观察在途操作。第二次修复只允许从已收尾、原 QA 可完整重建的实验发起。
    require(snapshot["permit"]["status"] == "REVOKED" and snapshot["actions"] and
            all(row["status"] == "COMPLETED" for row in snapshot["actions"]),
            "SAAS_R6_FOLLOWUP_CLOSED_PERMIT_REQUIRED")
    result = trial.read_original_results(permit_id)
    require(result["verdict"] == "SCOPED_R6_RECHECK_REQUIRES_REVIEW" and
            result["comparison"].get("actual") == {"baseline": {"main": True, "control": True},
                                                   "candidate": {"main": False, "control": True}},
            "SAAS_R6_FOLLOWUP_COUNTEREXAMPLE_REQUIRED")
    repository = json.loads(trial.ticket_bytes)["verified_git_repository"]
    evidence = project_originals(result, trial.subject, repository)
    return {"status": "LOCAL_FOLLOWUP_SOURCE_REVALIDATED", "schema_version": 1,
            "experiment_run_id": trial.run_id, "permit_id": str(permit_id),
            "evidence_digest": sha256(canonical(evidence)).hexdigest(), "subject_digest": trial.subject_digest,
            "candidate": evidence["candidate"], "source_path": SCOPE_PATH,
            "source_sha256": read_source_sha(repository, evidence["candidate"]),
            "repair_authorized": False, "release_authorized": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(prove_closed_counterexample(open_prior_recheck(args.config), args.permit_id), allow_nan=False))
    except Exception:
        print('{"status":"SAAS_R6_FOLLOWUP_SOURCE_UNAVAILABLE"}')
        raise SystemExit(2) from None
