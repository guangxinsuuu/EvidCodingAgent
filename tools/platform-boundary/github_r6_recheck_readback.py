#!/usr/bin/env python3
"""把已关闭的 GitHub C1 复验从原 QA 回执投影为工作台只读材料。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from uuid import UUID

from execution_permits import require
from github_r6_repair_recheck import GitHubR6RepairRecheck
from phase_evidence import digest, read_private
from phase_review import SIDES


def audit_recheck(controller, permit_id):
    """复核原许可与实际 QA 输入/输出。读取不执行工具，也不替 Agent 或人签发 Final。"""
    snapshot = controller.store.snapshot(permit_id)
    permit = snapshot["permit"]
    require(permit["status"] == "REVOKED" and all(row["status"] not in {"RESERVED", "DISPATCHED", "UNKNOWN"}
            for row in snapshot["actions"]), "GITHUB_R6_RECHECK_STILL_OPEN")
    result = controller.read_original_results(permit_id)
    require(result["permit_binding_digest"] == permit["binding_digest"] and
            result["subject_digest"] == controller.subject_digest, "GITHUB_R6_RECHECK_READBACK_IDENTITY_CHANGED")
    source, subject = controller.subject["source"], controller.subject
    obligation = subject["retained_obligation"]
    fingerprint = digest(result)
    materials, rows = [], []
    for side in SIDES:
        observed, independent = result["sides"][side], result["independent_qa"][side]
        material = {"observation": observed["plan_observations"], "candidate_sha": observed["candidate_sha"],
                    "scoped_result": observed["scoped_result"], "qa": independent}
        actual = material["observation"].get("actual") or {}
        reference = {"material_ref": f"repair-recheck:{fingerprint}:{side}-qa", "sha256": digest(material)}
        materials.append(reference)
        rows.append({"side": side, "candidate_sha": material["candidate_sha"], "qa_status": material["scoped_result"],
                     "main_new_job": actual.get("main"), "control_new_job": actual.get("control"),
                     "qa_ref": independent["original_ref"], "qa_output_sha256": independent["output_sha256"],
                     "material_ref": reference["material_ref"], "material_sha256": reference["sha256"]})
    # 只带回当前批准和两侧 QA 的索引。原工单、身份、观察输入和模型记录留在各自证据域。
    scope = {"status": result["verdict"], "verdict": result["verdict"], "read_status": "NATIVE_RECHECK_ORIGINALS_VERIFIED",
             "review_run_id": result["run_id"], "permit_id": result["permit_id"], "evidence_digest": fingerprint,
             "source_finding_ref": obligation["finding_ref"], "requirement_ref": obligation["requirement_ref"],
             "obligation_ref": obligation["obligation_ref"], "github_origin_digest": digest(subject["github_origin"]),
             "baseline": source["comparison_baseline"], "previous_repair_input": source["repair_input"],
             "current_candidate": source["candidate"], "materials": materials,
             "closure": {"business_verdict": result["verdict"], "candidate_sha": result["candidate_sha"],
                         "permit_id": result["permit_id"], "evidence_digest": fingerprint, "release_authorized": False},
             "full_coverage": False, "final_eligible": False, "release_authorized": False}
    return {"status": "GITHUB_NATIVE_REPAIR_RECHECK_AUDITED", "execution_permission_now": "REVOKED",
            "pending_reconciliation": False, "scope": scope,
            "repair_dispatch": {key: subject[key] for key in ("reviewed_object_digest", "attempt_id", "dispatch_id")},
            "qa_observations": {"main_case": obligation["main_case"], "control_case": obligation["control_case"], "rows": rows},
            "business_executed": False, "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    config = json.loads(read_private(args.config.absolute(), limit=16384))
    require(isinstance(config, dict) and set(config) == {"schema_version", "phase_recheck_config_file",
            "permit_reader_dsn_file", "permit_id"} and config["schema_version"] == 1 and all(
            isinstance(config[key], str) and Path(config[key]).is_absolute() for key in (
                "phase_recheck_config_file", "permit_reader_dsn_file")), "GITHUB_R6_RECHECK_READ_CONFIG_INVALID")
    controller = GitHubR6RepairRecheck(Path(config["phase_recheck_config_file"]), check_resources=False,
                                       permit_reader_dsn_file=Path(config["permit_reader_dsn_file"]))
    print(json.dumps(audit_recheck(controller, UUID(config["permit_id"])), ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print(json.dumps({"status": "GITHUB_R6_RECHECK_ORIGINALS_UNAVAILABLE"}), file=sys.stderr)
        raise SystemExit(2) from None
