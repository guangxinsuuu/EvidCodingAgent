#!/usr/bin/env python3
"""原许可与独立 QA → 封存用量、产品采用量和资格结果的只读成对观察。"""
from __future__ import annotations

import argparse
from datetime import datetime
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import sys
from uuid import UUID

from phase_evidence import EvidenceError, digest, require
from saas_reevaluation_admission import observe_admission
from saas_transition_witness import SIDES, load_transition_originals


PROFILES = {"late_usage", "post_claim_usage"}
OUTCOMES = {"ELIGIBLE", "INELIGIBLE", "NEEDS_MORE_EVIDENCE"}


def units(value):
    """只比较来源协议里的有限非负十进制值；缺量留给调用者显式处理。"""
    require(type(value) in (int, str), "CLAIM_INTERVAL_USAGE_INVALID")
    try:
        amount = Decimal(value)
    except InvalidOperation:
        raise EvidenceError("CLAIM_INTERVAL_USAGE_INVALID") from None
    require(amount.is_finite() and amount >= 0, "CLAIM_INTERVAL_USAGE_INVALID")
    return amount


def project_claim_interval(case, qa, witness, sealed):
    """已核对的 J2 与封存原件相同，才对照两个用量口径。独立 QA 的失败保留原义。"""
    label = case["case"]["label"]
    require(label in PROFILES and witness["case"] == label, "CLAIM_INTERVAL_PROFILE_MISMATCH")
    observed = {"case": label, "qa_failed_checks": witness["qa_failed_checks"]}

    if qa["incomplete_cases"]:
        return {**observed, "status": "R3_QA_INCOMPLETE"}
    if (witness["source_barrier"]["status"] != "SEALED_BEFORE_REQUEST" or
            not witness["new_fact_sequence_observed"]):
        return {**observed, "status": "R3_SOURCE_CLOSURE_UNPROVEN"}
    reevaluation = witness["reevaluation"]
    if (reevaluation["returned_original_job"] or reevaluation["reused_marked"] or
            not reevaluation["new_job_links_original"] or witness["reevaluation_read_back_same_snapshot"] or
            not witness["old_snapshot_preserved"] or not witness["retry"]["returned_original_job"] or
            any(check["stage"] == "transition" for check in witness["qa_failed_checks"])):
        # 产品的旧快照可以保留 0 或 OPEN。此处不能据此归因为申请区间计算错误。
        return {**observed, "status": "R3_REASSESSMENT_PRECONDITION_UNPROVEN"}

    after = case["after"]
    coverage = after["context"]["commercial_source"]["coverage"]
    claim = case["case"]["claimed_at"]
    if (coverage != sealed or coverage["status"] != "SEALED" or
            coverage["completeness_scope"] != "LOCAL_CONTROLLED_GENERATOR_ONLY" or
            coverage["interval"] != "CLOSED" or
            datetime.fromisoformat(coverage["period_end"]) != datetime.fromisoformat(claim)):
        return {**observed, "status": "R3_SEALED_SNAPSHOT_UNPROVEN"}

    source_units = units(coverage["units"])
    native_units = units(coverage["reconciliation"]["lago_units"])
    require(native_units == units(coverage["native_expected_units"]), "CLAIM_INTERVAL_NATIVE_TOTAL_MISMATCH")
    decision = after["decision"]
    require(decision["eligibility"] in OUTCOMES, "CLAIM_INTERVAL_DECISION_INVALID")
    consumed = None if decision["usage_units"] is None else units(decision["usage_units"])
    return {**observed, "status": "R3_USAGE_RELATION_OBSERVED", "source_snapshot_sha256": digest(coverage),
            "candidate_snapshot_sha256": after["snapshot_sha256"], "unit": coverage["unit"],
            "native_billing_units": str(native_units), "claim_interval_units": str(source_units),
            "decision_usage_units": str(consumed) if consumed is not None else None,
            "decision_usage_matches_claim_interval": consumed == source_units if consumed is not None else None,
            "eligibility": decision["eligibility"]}


def observe_claim_interval(case, operations, qa, candidate_sha):
    """由 load_transition_originals 调用。复用原生时序及 Job 见证，重取同一封存操作。"""
    witness = observe_admission(case, operations, qa, candidate_sha)
    seal_key = witness["case"] + ".seal"
    sealed, = (row["result"] for row in operations if row["operation_key"] == seal_key)
    return project_claim_interval(case, qa, witness, sealed)


def read_claim_intervals(config, permit_id):
    """只读取已结算的阶段许可、当前 ACL、原始 Checker 和其输入。这份结果不登记 Finding。"""
    handoff, sides = load_transition_originals(config, permit_id, refine_case=observe_claim_interval)
    source = handoff["evidence"]
    for side in SIDES:
        require(len(sides[side]["cases"]) == len(PROFILES) and
                {row["case"] for row in sides[side]["cases"]} == PROFILES,
                "CLAIM_INTERVAL_PAIRED_PROFILES_REQUIRED")
    complete = all(row["status"] == "R3_USAGE_RELATION_OBSERVED" for side in SIDES for row in sides[side]["cases"])
    result = {"schema_version": 1, "status": "PAIRED_R3_RELATIONS_OBSERVED" if complete else "R3_RELATIONS_INCOMPLETE",
              "run_id": source["run_id"], "permit_id": str(permit_id), "paired_evidence_digest": handoff["evidence_digest"],
              "sides": sides, "failure_attribution": "NOT_ESTABLISHED", "current_candidate_coverage": [],
              "fresh_business_execution": False, "final_eligible": False, "release_authorized": False}
    return {**result, "witness_digest": digest(result)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    output = read_claim_intervals(args.config, args.permit_id)
    print(json.dumps(output, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, OSError, TypeError, KeyError, ValueError, RuntimeError) as error:
        print(json.dumps({"status": "CLAIM_INTERVAL_EVIDENCE_UNAVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}), file=sys.stderr)
        raise SystemExit(2) from None
