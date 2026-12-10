"""从已完成的客服原件重验显式重评受理，保留完整 QA 与其他义务。"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import sys
from uuid import UUID

from phase_evidence import EvidenceError, digest, require
from saas_transition_witness import SIDES, load_transition_originals, transition_witness


POLICY_PATH = Path(__file__).resolve().parents[2] / "protocols/verify-agent/assertions/saas-reevaluation-admission.v1.json"
POLICY = json.loads(POLICY_PATH.read_bytes())
POLICY_DIGEST = digest(POLICY)


def _completed_before(before, after):
    return datetime.fromisoformat(before["updated_at"]) <= datetime.fromisoformat(after["created_at"])


def observe_admission(case, operations, qa, candidate_sha):
    """账本中 J1 完成 → 新事件投递/封存 → 普通重试 → 显式重评 → 产品回读。"""
    witness = transition_witness(case, operations, qa, candidate_sha)
    label = witness["case"]
    by_key = {row["operation_key"]: row for row in operations}
    ready = [row for key, row in by_key.items() if key.startswith(label + ".observe.j1.")
             and row["kind"] == "OBSERVE_JOB" and row["status"] == "COMPLETED"
             and row["result"] == case["before"]]
    require(len(ready) == 1, "REEVALUATION_ADMISSION_J1_UNPROVEN")
    sequence = [ready[0], *(by_key[label + "." + suffix] for suffix in ("dispatch", "seal", "retry", "reevaluate"))]
    require(sequence[1]["status"] == "COMPLETED" and sequence[1]["kind"] == "SEND_USAGE" and
            all(_completed_before(before, after) for before, after in zip(sequence, sequence[1:])),
            "REEVALUATION_ADMISSION_ORDER_UNPROVEN")
    # 旧 Job 应被普通重试复用。若这一控制先失败，显式重评的异常需要独立调查。
    require(case["retry"]["status"] == 202 and case["retry"]["response"]["reused"] is True,
            "REEVALUATION_ADMISSION_RETRY_UNPROVEN")
    # 原账本按 operation_id 可重取每张原件。交接中同一组摘要只登记一次，避免重复传入模型。
    compact = {**witness, **{key: {k: v for k, v in witness[key].items() if k != "original"}
                            for key in ("source_barrier", "retry", "reevaluation")}}
    return {**compact, "new_fact_sequence_observed": True,
            "sequence_receipts": [{"operation_id": row["operation_id"], "operation_key": row["operation_key"],
                                   "evidence_refs_digest": digest(row["evidence_refs"])} for row in sequence]}


def scope_admission_failure(handed, sides):
    """原 QA 和计划 → 仅判定 R6 受理义务。下游失败仍保留在原 Checker 的清单。"""
    evidence = handed["evidence"]
    plan = evidence["plan"]
    main, control = plan["main_case"], plan["control_case"]
    normative = plan["normative_assertion"]
    require(evidence["comparison"]["status"] == "OBSERVED_PAIR" and
            set((main, control)) == set(POLICY["required_profiles"]) and
            plan["obligation_ref"] == normative["id"] == POLICY["obligation_ref"] and
            plan["observation_field"] == POLICY["observation_field"] and
            plan["expected_value"] == "true" and normative["policy_ref"] == POLICY["assertion_policy_ref"] and
            plan["operator"] == "EQUALS", "REEVALUATION_ADMISSION_UNSUPPORTED_PLAN")
    actual = {"baseline": {"main": True, "control": True}, "candidate": {"main": False, "control": True}}
    require(evidence["comparison"]["actual"] == actual, "REEVALUATION_ADMISSION_DIFFERENTIAL_REQUIRED")
    side_output = {}
    for side in SIDES:
        observed = sides[side]
        qa = evidence["qa_follow_up"][side]
        side_result = evidence["sides"][side]
        require(observed["candidate_sha"] == evidence[side + "_sha"] and observed["independent_qa"] == qa["original_ref"] and
                not qa["incomplete_cases"] and not side_result["gaps"] and
                side_result["scoped_result"] == ("PASS_SCOPED_DETERMINISTIC_CHECKS" if side == "baseline" else "FAIL"),
                "REEVALUATION_ADMISSION_INCOMPLETE_ORIGINAL")
        cases = {row["case"]: row for row in observed["cases"]}
        require(len(cases) == len(observed["cases"]) == 2 and set(cases) == {main, control},
                "REEVALUATION_ADMISSION_CASE_IDENTITY_INVALID")
        for label, case in cases.items():
            failed = side == "candidate" and label == main
            reevaluation = case["reevaluation"]
            require(case["source_barrier"]["status"] == "SEALED_BEFORE_REQUEST" and
                    case["new_fact_sequence_observed"] is True and case["retry"]["returned_original_job"] is True and
                    case["old_snapshot_preserved"] is True and
                    reevaluation["returned_original_job"] is failed and reevaluation["reused_marked"] is failed and
                    reevaluation["new_job_links_original"] is not failed and
                    case["reevaluation_read_back_same_snapshot"] is failed,
                    "REEVALUATION_ADMISSION_ORIGINAL_NOT_CONCLUSIVE")
            checks = case["qa_failed_checks"]
            transitions = {row["name"] for row in checks if row["stage"] == "transition"}
            require((not failed and not checks) or (failed and transitions == set(POLICY["required_transition_failures"]) and
                    all(row["stage"] == "transition" or row["stage"] == "after_seal" and
                        row["name"] in POLICY["retained_after_seal_failures"] for row in checks)),
                    "REEVALUATION_ADMISSION_UNCLASSIFIED_QA_FAILURE")
        side_output[side] = {"candidate_sha": observed["candidate_sha"], "qa_original_ref": qa["original_ref"],
                             "qa_output_sha256": qa["output_sha256"], "main": cases[main], "control": cases[control]}
    scoped = {"schema_version": 1, "status": "SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED",
              "policy_ref": POLICY["id"], "policy_digest": POLICY_DIGEST, "obligation_ref": plan["obligation_ref"],
              "observation_field": plan["observation_field"], "original_result_digest": handed["evidence_digest"],
              **{key: evidence[key] for key in ("run_id", "permit_id", "baseline_sha", "candidate_sha", "plan_binding_digest")},
              "actual": actual, "sides": side_output, "failure_attribution": "NOT_ESTABLISHED",
              "full_requirement_verified": False, "repair_authorized": False, "final_eligible": False, "release_authorized": False}
    return {**scoped, "witness_digest": digest(scoped)}


def phase_source(config, permit, *, permit_reader_dsn_file=None):
    handed, sides = load_transition_originals(config, permit, refine_case=observe_admission,
                                             permit_reader_dsn_file=permit_reader_dsn_file)
    witness = scope_admission_failure(handed, sides)
    # 原始摘要和两份 QA 保留。新增交接独立绑定原件与判断，并不改写任何源账本。
    evidence = {**handed["evidence"], "transition_review": witness}
    return {**handed, "evidence": evidence, "evidence_digest": digest(evidence)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", required=True, type=UUID)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    parser.add_argument("--phase-source", action="store_true")
    args = parser.parse_args()
    result = phase_source(args.config, args.permit_id, permit_reader_dsn_file=args.permit_reader_dsn_file)
    print(json.dumps(result if args.phase_source else result["evidence"]["transition_review"], ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, KeyError, OSError, RuntimeError, TypeError, ValueError) as error:
        print(json.dumps({"status": "REEVALUATION_ADMISSION_NOT_AVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}), file=sys.stderr)
        raise SystemExit(2) from None
