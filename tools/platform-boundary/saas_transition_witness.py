#!/usr/bin/env python3
"""对已结算的客服 B/C 实验核对新事实封存、重新评估和快照之间的顺序。"""
from __future__ import annotations

import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import sys
from uuid import UUID

from phase_evidence import EvidenceError, ROOT, digest, load_live, read_private, require
from phase_approval_history import verify_phase_approval_binding


SIDES = ("baseline", "candidate")
# 许可绑定的组件先增加 GitHub 来源，再增加 Gitless 装配的安装版本。
# 以下完整摘要只适用已结算原件重验。原计划、许可、源 ACL 与独立 QA 仍逐项校验。
_READ_COMPATIBILITY = {
    "d57b84e6fe7d2af57f937fd41a2f2f751b2fe22596e12eb60a38d772ade3f23e": (
        "2175f3071f7a252329e8e3ec5e09d41461b2f80c7af466ef10ce89a2b5420508",),
    "440c6dd1cf2ddea2ec27c03bef353b6b6f98772f9db3dc10d4cbea1f4f8e2800": (
        "2175f3071f7a252329e8e3ec5e09d41461b2f80c7af466ef10ce89a2b5420508",
        "d57b84e6fe7d2af57f937fd41a2f2f751b2fe22596e12eb60a38d772ade3f23e"),
}


def _verify_recorded_plan(binding, handoff, current):
    """匹配当前或准确已登记的历史组合。其他执行器变更须单独审核。"""
    previous = _READ_COMPATIBILITY.get(current, ())
    expected = binding["executor_digest"]
    require(expected == current or expected in previous,
            "QA_PHASE_EXECUTION_BASIS_CHANGED")
    return verify_phase_approval_binding(binding["plan_binding_digest"], handoff, historical=True)


def read_paired_originals(config_path, permit_id, *, permit_reader_dsn_file=None):
    """只读已结算结果，并给可信调查方返回对应的私有安装参数。"""
    from guarded_phase import executor_digest
    from qa_approved_phase import ApprovedPhaseInstallation

    class RecordedPhaseOriginals(ApprovedPhaseInstallation):
        def verified_plan(self, binding, *, historical=False):
            require(historical is True, "TRANSITION_WITNESS_HISTORICAL_READ_ONLY")
            return _verify_recorded_plan(binding, self.current_plan(historical=True), executor_digest())

    installation = RecordedPhaseOriginals(config_path.absolute(), check_resources=False,
                                          permit_reader_dsn_file=permit_reader_dsn_file)
    return installation.results(permit_id), installation.result_phase


def transition_witness(case, operations, qa, candidate_sha):
    """可信账本投影 → 阶段见证。源头 SEALED 和产品返回的 Job 是不同观测。"""
    label = case["case"]["label"]
    by_key = {row["operation_key"]: row for row in operations}
    require(len(by_key) == len(operations), "TRANSITION_WITNESS_OPERATIONS_AMBIGUOUS")

    def action(suffix, kind):
        row = by_key.get(label + "." + suffix)
        require(row and row["kind"] == kind and row["status"] == "COMPLETED",
                "TRANSITION_WITNESS_STAGE_UNAVAILABLE")
        return row

    sealed = action("seal", "SEAL_COVERAGE")
    retry = action("retry", "PRODUCT_REQUEST")
    reevaluate = action("reevaluate", "PRODUCT_REQUEST")
    source = sealed["result"]
    sent, received = source["sent_event_ids"], source["received_event_ids"]
    expected = [event["event_id"] for event in source["expected_events"]]
    seal_precedes_request = datetime.fromisoformat(sealed["updated_at"]) <= datetime.fromisoformat(reevaluate["created_at"])
    source_established = (source["status"] == "SEALED" and source["pending_count"] == 0 and bool(expected)
                          and len(set(expected)) == len(expected)
                          and len(sent) == len(received) == len(expected)
                          and set(sent) == set(received) == set(expected)
                          and source["reconciliation"]["matched"] is True and seal_precedes_request)
    before, after, old = (case[key] for key in ("before", "after", "old_after"))
    require(all(row["candidate_sha"] == candidate_sha for row in (before, after, old)) and
            retry["result"] == case["retry"] and reevaluate["result"] == case["reevaluation"],
            "TRANSITION_WITNESS_PRODUCT_SCOPE_MISMATCH")
    original_job = before["requested_job_id"]
    reply = reevaluate["result"]["response"]
    require(reevaluate["result"]["status"] == 202 and reply["job_id"] == after["requested_job_id"] and
            old["requested_job_id"] == original_job and type(reply["reused"]) is bool,
            "TRANSITION_WITNESS_JOB_IDENTITY_MISMATCH")

    def original_ref(row):
        return {"operation_id": row["operation_id"], "operation_key": row["operation_key"],
                "receipt_sha256": [ref["sha256"] for ref in row["evidence_refs"]]}

    return {"case": label, "source_barrier": {"status": "SEALED_BEFORE_REQUEST" if source_established else "NOT_ESTABLISHED",
            "expected_events": len(expected), "sent_events": len(sent), "received_events": len(received),
            "seal_precedes_request": seal_precedes_request, "original": original_ref(sealed)},
            "retry": {"returned_original_job": retry["result"]["response"]["job_id"] == original_job,
                      "original": original_ref(retry)},
            "reevaluation": {"returned_original_job": reply["job_id"] == original_job, "reused_marked": reply["reused"],
                             "new_job_links_original": reply["job_id"] != original_job and reply["parent_job_id"] == original_job,
                             "original": original_ref(reevaluate)},
            "old_snapshot_preserved": before["snapshot_sha256"] == old["snapshot_sha256"],
            "reevaluation_read_back_same_snapshot": before["snapshot_sha256"] == after["snapshot_sha256"],
            "qa_failed_checks": [{"stage": check["stage"], "name": check["name"]}
                                 for check in qa["failed_checks"] if check["label"] == label]}


def load_transition_originals(config_path, permit_id, *, refine_case=transition_witness, permit_reader_dsn_file=None):
    """重授权原许可及 QA → 读取当前原操作 → 复核 QA 使用过同一份输入 → 有界调查事实。"""
    descriptor, phase = read_paired_originals(config_path, permit_id, permit_reader_dsn_file=permit_reader_dsn_file)
    raw = read_private(ROOT / descriptor["output"], limit=2 * 1024 * 1024)
    handed = json.loads(raw)
    evidence = handed["evidence"]
    require(sha256(raw).hexdigest() == descriptor["output_sha256"] and
            digest(evidence) == handed["evidence_digest"] == descriptor["evidence_digest"] and
            evidence["permit_id"] == str(permit_id) and handed["original_qa_receipts_revalidated"],
            "TRANSITION_WITNESS_RESULT_SCOPE_CHANGED")
    require(evidence["comparison"]["status"] == "OBSERVED_PAIR", "TRANSITION_WITNESS_PAIR_REQUIRED")
    sides = {}
    for side in SIDES:
        result = evidence["sides"][side]
        receipt = result["qa_receipt"]
        qa = evidence["qa_follow_up"][side]
        request, _, snapshot = load_live(Path(phase[side]["directory"]), Path(phase["experiment_dsn_file"]),
                                         result["candidate_sha"],
                                         first_submit_policy=evidence["plan"].get("first_submit_policy_digest"))
        qa_raw = read_private(ROOT / "artifacts/phase-review-executions" / receipt["attempt_id"] / "input.private.json")
        require(sha256(qa_raw).hexdigest() == receipt["input_sha256"] and json.loads(qa_raw) == request,
                "TRANSITION_WITNESS_QA_INPUT_CHANGED")
        sides[side] = {"candidate_sha": result["candidate_sha"], "independent_qa": qa["original_ref"],
                       "cases": [refine_case(case, snapshot["operations"], qa, result["candidate_sha"])
                                 for case in request["cases"]]}
    return handed, sides


def load_transition_witnesses(config_path, permit_id, *, permit_reader_dsn_file=None):
    handed, sides = load_transition_originals(config_path, permit_id, permit_reader_dsn_file=permit_reader_dsn_file)
    evidence = handed["evidence"]
    witness = {"schema_version": 1, "status": "PAIRED_TRANSITION_EVIDENCE_REVALIDATED", "run_id": evidence["run_id"],
               "permit_id": str(permit_id), "paired_evidence_digest": handed["evidence_digest"],
               "sides": sides, "failure_attribution": "NOT_ESTABLISHED", "current_candidate_coverage": [],
               "final_eligible": False, "release_authorized": False}
    return {**witness, "witness_digest": digest(witness)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    parser.add_argument("--paired-originals", action="store_true", help="读取原 QA 审查交接，保持原材料身份")
    args = parser.parse_args()
    if args.paired_originals:
        result, _ = read_paired_originals(args.config, args.permit_id, permit_reader_dsn_file=args.permit_reader_dsn_file)
    else:
        result = load_transition_witnesses(args.config, args.permit_id, permit_reader_dsn_file=args.permit_reader_dsn_file)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        print(json.dumps({"status": "TRANSITION_WITNESS_NOT_AVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}), file=sys.stderr)
        raise SystemExit(2) from None
