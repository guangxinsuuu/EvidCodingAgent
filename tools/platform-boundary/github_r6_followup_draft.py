#!/usr/bin/env python3
"""从同一次 C1 独立复验生成后续源码审查材料。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

from github_r6_recheck_readback import open_readback, read_closed_recheck
from phase_evidence import ROOT, digest, load_live, read_private, require
from saas_r6_recheck_originals import bounded_diff
from saas_r6_repair_recheck import SCOPE_PATH, SIDES
from saas_reevaluation_admission import POLICY, POLICY_DIGEST, observe_admission


def observe_completed_cases(controller, result, side):
    """把 Checker 的原输入与原动作账本逐项重配，分清上游未封存和产品受理失败。"""
    observed, qa = result["sides"][side], result["independent_qa"][side]
    receipt = observed["qa_receipt"]
    request, _, snapshot = load_live(Path(controller.result_phase[side]["directory"]),
        Path(controller.result_phase["experiment_dsn_file"]), observed["candidate_sha"],
        first_submit_policy=result["plan"].get("first_submit_policy_digest"))
    archived = read_private(ROOT / "artifacts/phase-review-executions" / receipt["attempt_id"] / "input.private.json")
    require(sha256(archived).hexdigest() == receipt["input_sha256"] and json.loads(archived) == request and
            not observed["gaps"] and not qa["incomplete_cases"], "GITHUB_R6_FOLLOWUP_QA_NOT_COMPLETE")
    cases = [observe_admission(case, snapshot["operations"], qa, observed["candidate_sha"]) for case in request["cases"]]
    require(len(cases) == 2 and {case["case"] for case in cases} == set(POLICY["required_profiles"]),
            "GITHUB_R6_FOLLOWUP_CASE_SCOPE_MISMATCH")
    return {case["case"]: case for case in cases}


def project_differential(case, created):
    """允许真实对照组出现回归。每一组都必须独立证明新事实已封存且普通重试有效。"""
    reevaluation = case["reevaluation"]
    require(case["source_barrier"]["status"] == "SEALED_BEFORE_REQUEST" and
            case["new_fact_sequence_observed"] is True and case["retry"]["returned_original_job"] is True and
            case["old_snapshot_preserved"] is True and
            reevaluation["returned_original_job"] is (not created) and reevaluation["reused_marked"] is (not created) and
            reevaluation["new_job_links_original"] is created and case["reevaluation_read_back_same_snapshot"] is (not created),
            "GITHUB_R6_FOLLOWUP_TRANSITION_UNPROVEN")
    checks = case["qa_failed_checks"]
    transitions = {row["name"] for row in checks if row["stage"] == "transition"}
    require((created and not checks) or (not created and transitions == set(POLICY["required_transition_failures"]) and
            all(row["stage"] == "transition" or row["stage"] == "after_seal" and
                row["name"] in POLICY["retained_after_seal_failures"] for row in checks)),
            "GITHUB_R6_FOLLOWUP_UNRELATED_QA_FAILURE")
    return {"case": case["case"], "source_coverage_before_reevaluation": "SEALED",
            "ordinary_retry_returned_original": True, "explicit_reevaluation_created_new": created,
            "product_reused_old_snapshot": case["reevaluation_read_back_same_snapshot"],
            "failed_checks": [{"stage": row["stage"], "name": row["name"]} for row in checks],
            "operation_sequence_sha256": digest(case["sequence_receipts"])}


def candidate_material(repo, source):
    """只读取封存 C1 的获准文件及 B/C0 到它的两份差异。模型不会获得对象库路径。"""
    b, c0, c1 = (source[key]["commit"] for key in ("comparison_baseline", "repair_input", "candidate"))
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_NO_REPLACE_OBJECTS": "1"}
    proc = subprocess.run(("git", "-C", repo, "cat-file", "blob", f"{c1}:{SCOPE_PATH}"),
                          capture_output=True, timeout=10, env=env, check=False)
    require(proc.returncode == 0 and 0 < len(proc.stdout) <= 131072, "GITHUB_R6_FOLLOWUP_C1_FILE_UNAVAILABLE")
    deltas = {"baseline_to_c1": bounded_diff(repo, b, c1), "c0_to_c1": bounded_diff(repo, c0, c1)}
    require(all(deltas.values()), "GITHUB_R6_FOLLOWUP_DIFF_MISSING")
    return {"path": SCOPE_PATH, "candidate_file_sha256": sha256(proc.stdout).hexdigest(),
            "diff_sha256": {key: sha256(text.encode()).hexdigest() for key, text in deltas.items()}}


def build_draft(controller, permit_id):
    """需要当前 C1 复验的完整行为反例。原批准及历史反例仅用于追溯。"""
    result = read_closed_recheck(controller, permit_id)
    subject, plan = controller.subject, result["plan"]
    actual = result["comparison"]["actual"]
    require(result["verdict"] == "SCOPED_R6_RECHECK_REQUIRES_REVIEW" and
            result["comparison"]["status"] == "OBSERVED_PAIR" and plan["obligation_ref"] == POLICY["obligation_ref"] and
            plan["observation_field"] == POLICY["observation_field"] and plan["expected_value"] == "true" and
            actual["baseline"] == {"main": True, "control": True} and actual["candidate"]["main"] is False and
            type(actual["candidate"]["control"]) is bool, "GITHUB_R6_FOLLOWUP_DIFFERENTIAL_REQUIRED")
    observations = {}
    for side in SIDES:
        cases = observe_completed_cases(controller, result, side)
        observations[side] = {role: project_differential(cases[plan[role + "_case"]], actual[side][role])
                              for role in ("main", "control")}
    source = subject["source"]
    ticket = json.loads(controller.ticket_bytes)
    body = {"schema_version": 1, "kind": "PROPOSED_GITHUB_R6_FOLLOWUP", "status": "PENDING_SOURCE_OWNER_REVIEW",
            "github_origin": subject["github_origin"], "original_finding_ref": subject["retained_obligation"]["finding_ref"],
            "original_repair_approval_id": subject["reviewed_object_digest"],
            "subject_digest": controller.subject_digest, "recheck_run_id": result["run_id"],
            "recheck_permit_id": result["permit_id"], "recheck_evidence_digest": digest(result),
            "baseline": source["comparison_baseline"], "c0": source["repair_input"], "c1": source["candidate"],
            "source": candidate_material(ticket["verified_git_repository"], source),
            "observations": observations, "rule_policy_sha256": POLICY_DIGEST,
            "obligation_ref": plan["obligation_ref"], "behavior_requirement": subject["retained_obligation"]["acceptance_assertion"],
            "independent_qa": {side: {key: result["independent_qa"][side][key] for key in ("original_ref", "output_sha256")}
                               for side in SIDES},
            "repair_authorized": False, "final_eligible": False, "release_authorized": False}
    return {**body, "brief_digest": digest(body)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    draft = build_draft(*open_readback(args.config))
    print(json.dumps(draft, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "GITHUB_R6_FOLLOWUP_UNAVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}), file=sys.stderr)
        raise SystemExit(2) from None
