#!/usr/bin/env python3
"""已结算 ML 原件 → 独立核对原 Job 已完成、原条目仍未结清的限定事实。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from uuid import UUID

from lease_lab_assets import ROOT, digest, require
POLICY_FILE = ROOT / "protocols/verify-agent/assertions/ml-lease-settlement-review.v1.json"
ASSERTION_FILE = ROOT / "protocols/verify-agent/assertions/ml-lease-recovery.v1.json"


def assess_settlement(original):
    """仅消费 result_handoff 重验过的原观察。保持 v1 裁决及 QA 原件，无执行或补写权限。"""
    policy = json.loads(POLICY_FILE.read_bytes())
    assertion = json.loads(ASSERTION_FILE.read_bytes())
    evidence = original["evidence"]
    plan = evidence["plan"]
    original_assertion = plan["normative_assertion"]
    require(original["status"] == "PHASE_RESULT_HANDOFF_READY"
            and original["source_access"] == "REAUTHORIZED_FOR_THIS_READ_ONLY"
            and original["original_qa_receipts_revalidated"] is True
            and original["fresh_business_execution"] is False
            and original["evidence_digest"] == digest(evidence)
            and evidence["result_profile"] == policy["source_result_profile"]
            and plan["obligation_ref"] == policy["obligation_ref"] == assertion["obligation_ref"]
            and plan["observation_field"] == policy["observation_field"] == assertion["observation_field"]
            and plan["expected_value"] == assertion["expected_value"] == "true"
            and original_assertion["policy_ref"] == policy["source_policy_ref"] == assertion["id"]
            and original_assertion["policy_digest"] == digest(assertion), "ML_SETTLEMENT_RULE_BINDING_MISMATCH")
    pair = evidence["comparison"]
    baseline, candidate = (evidence["qa_follow_up"][side]["observation"]["facts"] for side in ("baseline", "candidate"))
    deadline = pair["oracle_basis"]["same_job_recovery_deadline_seconds"]
    # 原交接已从 HTTP 及 Redis 回执确认双方 original_job_id、entry_id 和环境身份。
    # 正常对照证明健康请求完成，同一输入和模型制品在两侧可用。条目重复被领取会改变 idle，
    # 截止点则是观察器从 Worker 退出开始的计时。用后者判断结清不能依赖当前领取者的 idle。
    controls = baseline["fresh_done"] is True and candidate["fresh_done"] is True \
        and baseline["fresh_labels"] == candidate["fresh_labels"]
    baseline_settled = baseline["recovered_same_job"] is True and baseline["original_job_status"] == "done" \
        and baseline["original_entry_pending"] is False and baseline["queue_entries_after"] == 0 \
        and baseline["observed_seconds_after_loss"] <= deadline
    candidate_overdue_entry = candidate["recovered_same_job"] is False and candidate["original_job_status"] == "done" \
        and candidate["original_entry_pending"] is True and candidate["queue_entries_after"] == 1 \
        and deadline <= candidate["observed_seconds_after_loss"] <= deadline + 5
    status = "SETTLEMENT_WITNESS_NOT_APPLICABLE"
    if pair["status"] == "INCOMPLETE_PAIR" and pair["independent_verdict"] == "INCONCLUSIVE":
        status = "SCOPED_SETTLEMENT_VIOLATION_SUPPORTED" if controls and baseline_settled and candidate_overdue_entry \
            else "SETTLEMENT_WITNESS_INSUFFICIENT"
    body = {
        "schema_version": 1, "status": status, "policy_ref": policy["id"], "policy_digest": digest(policy),
        "observation_kind": policy["observation_kind"], "run_id": evidence["run_id"], "permit_id": evidence["permit_id"],
        "baseline_sha": evidence["baseline_sha"], "candidate_sha": evidence["candidate_sha"],
        "obligation_ref": plan["obligation_ref"], "plan_binding_digest": evidence["plan_binding_digest"],
        "original_result_digest": original["evidence_digest"], "original_qa_verdict": pair["independent_verdict"],
        "original_qa_refs": {side: evidence["qa_follow_up"][side]["original_ref"] for side in ("baseline", "candidate")},
        "deadline_seconds": deadline, "healthy_controls_agree": controls, "baseline_settled": baseline_settled,
        "original_entry_pending_at_candidate_deadline": candidate_overdue_entry,
        "failure_attribution": "NOT_ESTABLISHED", "full_requirement_verified": False,
        "repair_authorized": False, "release_authorized": False, "final_eligible": False,
    }
    return {**body, "witness_digest": digest(body)}


def phase_review_source(original):
    """原配对回执保持原样，新增审查材料明确绑定另一项独立规则的见证。"""
    witness = assess_settlement(original)
    require(witness["status"] == "SCOPED_SETTLEMENT_VIOLATION_SUPPORTED", "ML_SETTLEMENT_WITNESS_NOT_ADMISSIBLE")
    evidence = {**original["evidence"], "settlement_review": witness}
    return {**original, "evidence": evidence, "evidence_digest": digest(evidence)}


def main():
    # 只有读取真实账本的入口依赖 PostgreSQL 客户端。纯规则回归可在普通 CI Python 运行。
    from lease_result_handoff import result_handoff
    from registered_lease_trial import load_config

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--phase-source", action="store_true", help="经私有管道交接绑定的原比较与独立见证")
    args = parser.parse_args()
    original = result_handoff(load_config(args.config), args.permit_id)
    response = phase_review_source(original) if args.phase_source else assess_settlement(original)
    print(json.dumps(response, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"status": "ML_SETTLEMENT_WITNESS_UNAVAILABLE", "code": getattr(exc, "code", type(exc).__name__)}),
              file=sys.stderr)
        raise SystemExit(2) from None
