#!/usr/bin/env python3
"""只读复核脚本修复产生的 C1 实验原件。将证据交给后续审查，保留校准身份。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from uuid import NAMESPACE_URL, UUID, uuid5

from lease_lab_assets import GIT_SHA, digest, git_bytes, read_private, require, upstream_lock, within_assets
from lease_lab_environment import source_bytes
from lease_lab_qa import compare, side_evidence
from lease_result_handoff import completed_qa, read_completed_operations, result_handoff
from registered_lease_trial import SIDES, SUBNETS, load_config


def read_recheck_result(ticket_path, permit_id, runner_sha256):
    """C1 工作台输入 → 新许可原动作与独立 QA → 可信范围内的观察。

    原许可只提供冻结的规则、模型与运行器身份。当前候选必须有独立的实验对象、
    实际观察及 QA 完成记录。已撤销许可仍可读取完整结算，不启动业务或修改覆盖。
    """
    require(re.fullmatch(r"[a-f0-9]{64}", runner_sha256), "ML_RECHECK_RUNNER_DIGEST_REQUIRED")
    ticket_path = within_assets(ticket_path)
    require(ticket_path.name == "recheck-input.private.json", "ML_RECHECK_TICKET_PATH_INVALID")
    ticket = json.loads(read_private(ticket_path, limit=65536))
    keys = {"classification", "subject", "subject_digest", "verified_git_repository",
            "original_phase_file", "original_permit_id"}
    require(isinstance(ticket, dict) and ticket.keys() == keys and
            ticket["classification"] == "LOCAL_SCRIPTED_FIXTURE", "ML_RECHECK_TICKET_INVALID")
    subject, subject_digest = ticket["subject"], ticket["subject_digest"]
    require(subject["schema_version"] == 1 and subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and
            subject["provider_mode"] == "scripted-fake" and digest(subject) == subject_digest and
            subject["current_candidate_coverage"] == [] and
            all(subject[field] is False for field in ("execution_authorized", "final_eligible", "release_authorized")),
            "ML_RECHECK_SUBJECT_INVALID")
    base, repair_input, candidate = (subject["source"][slot] for slot in ("comparison_baseline", "repair_input", "candidate"))
    require(all(set(item) == {"commit", "tree"} and GIT_SHA.fullmatch(item["commit"]) and GIT_SHA.fullmatch(item["tree"])
                for item in (base, repair_input, candidate)) and
            len({base["commit"], repair_input["commit"], candidate["commit"]}) == 3, "ML_RECHECK_COMMIT_IDENTITY_INVALID")
    original_id = UUID(ticket["original_permit_id"])
    require(permit_id != original_id, "ML_RECHECK_CURRENT_PERMIT_REQUIRED")
    config = load_config(Path(ticket["original_phase_file"]))
    old = result_handoff(config, original_id)
    retained, original = subject["retained_obligation"], old["evidence"]
    plan = original["plan"]
    require(original["comparison"]["independent_verdict"] == "SCOPED_RECOVERY_REGRESSION" and
            old["evidence_digest"] == retained["original_evidence_digest"] and
            original["plan_binding_digest"] == retained["original_plan_binding_digest"] and
            retained["requirement_ref"] == plan["requirement_ref"] == "ML.JOB_RECOVERY" and
            all(retained[field] == plan[field] for field in ("observation_field", "expected_value", "main_case", "control_case")) and
            config["baseline_sha"] == base["commit"] and config["candidate_sha"] == repair_input["commit"],
            "ML_RECHECK_ORIGINAL_OBLIGATION_MISMATCH")
    repo = within_assets(ticket["verified_git_repository"])
    require(git_bytes(repo, "rev-list", "--parents", "-n", "1", "HEAD").decode().strip()
            == candidate["commit"] + " " + repair_input["commit"] and
            all(git_bytes(repo, "rev-parse", item["commit"] + "^{tree}").decode().strip() == item["tree"]
                for item in (base, repair_input, candidate)), "ML_RECHECK_IMPORTED_SOURCE_MISMATCH")

    original_snapshot = read_completed_operations(config["permit_dsn_file"], original_id)
    old_binding = original_snapshot["permit"]["binding"]
    snapshot = read_completed_operations(config["permit_dsn_file"], permit_id)
    permit, run = snapshot["permit"], uuid5(NAMESPACE_URL, "egap.invalid/local-ml-recheck/1/" + subject_digest)
    binding = permit["binding"]
    require(permit["status"] in {"ACTIVE", "REVOKED"} and permit["actor_ref"] == "lab:scripted-c1-recheck" and
            permit["binding_digest"] == digest(binding) and binding["run_id"] == str(run) and
            binding["plan_binding_digest"] == subject_digest and binding["qa_profile"] == old_binding["qa_profile"] and
            binding["qa_binding_digest"] == old_binding["qa_binding_digest"] and
            binding["execution_config_digest"] == digest(ticket) and
            binding["executor_digest"] == digest([old_binding["executor_digest"], runner_sha256]),
            "ML_RECHECK_CURRENT_PERMIT_BINDING_MISMATCH")

    build = json.loads(read_private(within_assets(config["runtime_image_receipt"]), limit=16384))
    oracle_scope = original["comparison"]["oracle_basis"]
    qa_publisher = original["qa_follow_up"]["baseline"]["reviewer_ref"]
    require(qa_publisher == original["qa_follow_up"]["candidate"]["reviewer_ref"] and
            qa_publisher != permit["actor_ref"], "ML_RECHECK_QA_AUTHORITY_MISMATCH")
    raw_root = within_assets(ticket_path.parent / "independent-lease-recheck")
    evidence, attestations = {}, {}
    for side, identity in zip(SIDES, (base, candidate), strict=True):
        side_scope = "ml-" + run.hex + "-" + side[0]
        basis = {**identity, "source_hashes": {name: sha256(raw).hexdigest()
                    for name, raw in source_bytes(repo, identity["commit"]).items()},
                 "experiment_id": side_scope, "runtime_image": build["runtime"]["image_id"],
                 "redis_image": build["redis"]["image_id"], "model_sha256": oracle_scope["model_sha256"],
                 "lease_ms": oracle_scope["lease_ms"],
                 "deadline_ms": 1000 * oracle_scope["same_job_recovery_deadline_seconds"], "subnet": SUBNETS[side]}
        actual_binding = {"experiment_id": side_scope, "candidate_sha": identity["commit"],
                          "deployment_binding_digest": digest(basis), "model_call_cap": 2}
        require(binding[side] == actual_binding, "ML_RECHECK_SCOPED_DEPLOYMENT_MISMATCH")
        side_folder = within_assets(raw_root / side / "receipts")
        result = side_evidence(snapshot, side_folder, side_scope, digest(basis), basis["deadline_ms"])
        evidence[side] = result
        _, attestations[side] = completed_qa(snapshot, side_scope, qa_publisher, result)

    basis = {**oracle_scope, "upstream_commit": upstream_lock()["upstream_commit"],
             "baseline_materialization_commit": base["commit"], "candidate_commit": candidate["commit"]}
    verdict = compare(basis, evidence["baseline"], evidence["candidate"])
    payload = {"schema_version": 1, "kind": "ML_LOCAL_REPAIR_RECHECK_OBSERVATIONS",
               "authority": "ORIGINAL_COMPLETIONS_FROM_LOCAL_SCRIPTED_REPAIR_CALIBRATION",
               "recheck_subject_digest": subject_digest, "repair_input": repair_input, "candidate": candidate,
               "comparison_baseline": base, "original_obligation": retained, "qa_binding_digest": binding["qa_binding_digest"],
               "run_id": binding["run_id"], "permit_id": str(permit_id), "permit_binding_digest": permit["binding_digest"],
               "verdict": verdict, "independent_qa": attestations, "current_candidate_coverage": [],
               "business_execution_authorized": False, "final_eligible": False, "release_authorized": False}
    return {"status": "LOCAL_RECHECK_RESULT_ORIGINALS_READY", "evidence": payload, "evidence_digest": digest(payload)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", required=True, type=Path)
    parser.add_argument("--permit-id", required=True, type=UUID)
    parser.add_argument("--runner-sha256", required=True)
    args = parser.parse_args()
    print(json.dumps(read_recheck_result(args.ticket, args.permit_id, args.runner_sha256), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        message = str(error)
        # 私有路径或 DSN 不进入普通进程日志。业务证据经成功输出单独交付。
        print(json.dumps({"status": "LOCAL_RECHECK_RESULT_UNAVAILABLE",
                          "code": message if re.fullmatch(r"ML_[A-Z_]+", message) else "ML_RECHECK_READ_FAILED"}), file=sys.stderr)
        raise SystemExit(1)
