#!/usr/bin/env python3
"""已完成 ML 许可 → 原始业务回执 → 配对观察 → 共用 ReAct 证据入口。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys
from uuid import UUID

from lease_lab_assets import ARTIFACTS, ROOT, digest, read_private, require, upstream_lock, within_assets
from lease_lab_qa import compare, side_evidence
from registered_lease_trial import ASSERTIONS, CAPABILITY, SIDES, files_digest, load_config
from phase_evidence import EvidenceError
from phase_result_handoff import compare_observations
from review_handoff import load_handoff


def read_completed_operations(dsn_file, permit_id):
    """在同一个只读数据库快照读取许可和原动作，避免执行器初始化或新预算消费。"""
    import psycopg
    from psycopg.rows import dict_row

    dsn = read_private(Path(dsn_file), limit=16384).decode().strip()
    with psycopg.connect(dsn, row_factory=dict_row, connect_timeout=5,
                         application_name="egap_ml_lease_results_readonly") as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        conn.execute("SET LOCAL statement_timeout = '5s'")
        permit = conn.execute("SELECT id,binding,binding_digest,actor_ref,status FROM phase_review_permits.permits "
                              "WHERE id=%s", (permit_id,)).fetchone()
        require(permit is not None, "ML_RESULT_PERMIT_NOT_FOUND")
        actions = conn.execute("SELECT * FROM phase_review_permits.actions WHERE permit_id=%s LIMIT 65",
                               (permit_id,)).fetchall()
    require(len(actions) <= 64, "ML_RESULT_ACTION_HISTORY_LIMIT")
    return {"permit": permit, "actions": actions}


def completed_qa(snapshot, scope, actor, original):
    """复核独立 QA 原件身份及其原始输入；阶段输出和裁决不能相互替代。"""
    permit = snapshot["permit"]
    rows = [row for row in snapshot["actions"] if row["experiment_id"] == scope and
            row["operation_key"] == "verify.qa"]
    require(len(rows) == 1, "ML_RESULT_ORIGINAL_QA_REQUIRED")
    action = rows[0]
    input_digest = digest(original)
    descriptor = {
        "kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER",
        "input_digest": input_digest, "qa_binding_digest": permit["binding"]["qa_binding_digest"],
        "attempt_id": digest([str(permit["id"]), scope, input_digest])[:32],
    }
    output = {"reviewer_ref": actor, "input_digest": input_digest, "facts_digest": digest(original["facts"])}
    require(action["permit_id"] == permit["id"] and action["status"] == "COMPLETED" and
            action["pool"] == "qa_checks" and action["purpose"] == "VERIFY" and action["units"] == 1 and
            action["target_id"] is None and action["descriptor"] == descriptor and
            action["descriptor_digest"] == digest(descriptor) and action["receipt"] == output,
            "ML_RESULT_QA_COMPLETION_MISMATCH")
    return {"attempt_id": descriptor["attempt_id"], "output_sha256": digest(output)}, {
        **output, "action_id": str(action["id"]), "source_operations": original["references"],
        "observation": {key: value for key, value in original.items() if key != "references"},
    }


def result_handoff(config, permit_id):
    """恢复已结算的证据，包括已撤销许可下可读的历史动作。

    本入口复核配置、计划、执行器、规则和每一条原完成记录，再运行已登记的纯
    Oracle。它不读另存的总结，不触发容器或产品请求，也不新增任何账本动作。
    """
    project = json.loads(read_private(within_assets(config["registered_project_file"]), limit=32768))
    handoff = load_handoff(Path(config["runtime_dsn_file"]), config["run_id"], config["baseline_sha"],
                           config["candidate_sha"], registered_local_project=project)
    snapshot = read_completed_operations(config["permit_dsn_file"], permit_id)
    permit = snapshot["permit"]
    binding, review = permit["binding"], handoff["binding"]
    pack, plan = review["registered_task"]["business_pack"], review["plan"]
    qa_digest = files_digest(("tools/ml-inference/lease_oracle.py", "tools/ml-inference/lease_lab_qa.py",
                              "tools/ml-inference/lease_lab_receipts.py", ASSERTIONS))
    # 与原执行准入使用的字节集合一致。旧许可不会被当前版本的新 Runner 重新解释。
    executor_digest = files_digest((
        "tools/ml-inference/registered_lease_trial.py", "tools/ml-inference/lease_lab_assets.py",
        "tools/ml-inference/lease_lab_environment.py", "tools/ml-inference/lease_lab_probe.py",
        "tools/ml-inference/lease_lab_receipts.py", "tools/platform-boundary/execution_permits.py",
        "tools/platform-boundary/phase_evidence.py", "tools/platform-boundary/review_handoff.py", CAPABILITY))
    contract = json.loads((ROOT / CAPABILITY).read_bytes())
    rule = json.loads((ROOT / ASSERTIONS).read_bytes())
    fixture = contract["fixture"]
    qa_actor = pack["acceptance"]["publisher_ref"]
    require(handoff["scope"] == "REGISTERED_LOCAL_LEDGER_HANDOFF" and handoff["execution_authorized"] is False and
            handoff["binding_digest"] == config["plan_binding_digest"] == digest(review) == binding["plan_binding_digest"] and
            permit["id"] == permit_id and permit["binding_digest"] == digest(binding) and
            permit["actor_ref"] == config["actor_ref"] and qa_actor != permit["actor_ref"] and
            binding["run_id"] == review["run_id"] == config["run_id"] and pack["pack_id"] == "ml-inference" and
            binding["qa_profile"] == "ml-lease-v1" and binding["qa_binding_digest"] == qa_digest and
            binding["executor_digest"] == executor_digest and binding["execution_config_digest"] == digest(config) and
            review["contract_digest"] == plan["contract_digest"] == digest(contract) and
            plan["fixture_digest"] == digest(fixture) and plan["normative_assertion"]["policy_digest"] == digest(rule),
            "ML_RESULT_AUTHORITY_BINDING_MISMATCH")
    scope = "ml-" + UUID(config["run_id"]).hex
    folder = within_assets(ARTIFACTS / "registered-lease-runs" / scope)
    originals, qa_receipts, follow_up = {}, {}, {}
    for side in SIDES:
        original_scope = scope + "-" + side[0]
        deployment = binding[side]
        require(deployment["experiment_id"] == original_scope and
                deployment["candidate_sha"] == config[side + "_sha"] == review[side + "_sha"],
                "ML_RESULT_DEPLOYMENT_BINDING_MISMATCH")
        originals[side] = side_evidence(snapshot, within_assets(folder / side / "receipts"), original_scope,
                                        deployment["deployment_binding_digest"], 1000 * fixture["observation_seconds"])
        qa_receipts[side], follow_up[side] = completed_qa(snapshot, original_scope, qa_actor, originals[side])
    oracle_basis = {
        "authority": "LOCAL_SYNTHETIC_RELEASE_EXPERIMENT", "upstream_commit": upstream_lock()["upstream_commit"],
        "baseline_materialization_commit": config["baseline_sha"], "candidate_commit": config["candidate_sha"],
        "model_sha256": fixture["model_sha256"], "lease_ms": fixture["worker_lease_ms"],
        "same_job_recovery_deadline_seconds": fixture["observation_seconds"],
    }
    verdict = compare(oracle_basis, originals["baseline"], originals["candidate"])
    sides = {}
    for side in SIDES:
        receipt = qa_receipts[side]
        # 仅在对照成立时 Oracle 才能把候选的未完成解释为违约。其余保留 null。
        incomplete = verdict == "INCONCLUSIVE"
        failed = verdict == "SCOPED_RECOVERY_REGRESSION" and side == "candidate"
        observed = None if incomplete else not failed
        gap = [{"check": "same_job_recovery_deadline", "reason": "INDEPENDENT_COMPARISON_INCONCLUSIVE"}] if incomplete else []
        sides[side] = {
            "schema_version": 1, "status": "INDEPENDENT_PHASE_RESULT", "side": side,
            "run_id": binding["run_id"], "permit_id": str(permit_id), "candidate_sha": binding[side]["candidate_sha"],
            "plan_binding_digest": binding["plan_binding_digest"], "qa_binding_digest": qa_digest,
            "qa_receipt": receipt, "scoped_result": "INCOMPLETE" if incomplete else
            ("FAIL" if failed else "PASS_SCOPED_DETERMINISTIC_CHECKS"),
            "gaps": gap,
            "semantic_quality_status": "NOT_FULLY_EVALUATED", "business_reexecuted": False,
            "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False,
            "plan_observations": {
                "status": "INCOMPLETE" if incomplete else "OBSERVED", "observation_field": rule["observation_field"],
                "actual": {"main": observed, "control": None if incomplete else True},
                "assertion": {"authority": "VERSION_BOUND_RULE_ASSERTION", "obligation_ref": rule["obligation_ref"],
                              "expected": rule["expected_value"], "satisfied": observed,
                              "complete_requirement_coverage": False},
            },
        }
        follow_up[side].update(original_ref="qa:" + receipt["attempt_id"], output_sha256=receipt["output_sha256"],
                               findings=[], failed_checks=[{"name": "same_job_recovery_deadline", "stage": "transition",
                                                            "status": "FAIL", "label": plan["main_case"]}] if failed else [],
                               incomplete_cases=gap)
    comparison = compare_observations(plan, sides)
    comparison.update(independent_verdict=verdict, oracle_basis=oracle_basis)
    evidence = {
        "schema_version": 1, "kind": "PAIRED_PHASE_OBSERVATIONS", "result_profile": "ml-lease-v1", "run_id": binding["run_id"],
        "parent_bundle_digest": review["bundle_digest"], "permit_id": str(permit_id),
        "permit_binding_digest": permit["binding_digest"], "plan_binding_digest": binding["plan_binding_digest"],
        "qa_binding_digest": qa_digest, "baseline_sha": config["baseline_sha"], "candidate_sha": config["candidate_sha"],
        "plan": plan, "sides": sides, "comparison": comparison, "qa_follow_up": follow_up,
        "authority": "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS", "business_reexecuted": False,
        "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False,
    }
    return {"status": "PHASE_RESULT_HANDOFF_READY", "evidence": evidence, "evidence_digest": digest(evidence),
            "execution_permission_current_status": permit["status"], "source_access": "REAUTHORIZED_FOR_THIS_READ_ONLY",
            "original_qa_receipts_revalidated": True, "fresh_business_execution": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    result = result_handoff(load_config(args.config), args.permit_id)
    sys.stdout.write(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, OSError, ValueError, TypeError, KeyError, RuntimeError, subprocess.TimeoutExpired) as error:
        code = error.code if isinstance(error, EvidenceError) else type(error).__name__
        print(json.dumps({"status": "NOT_COMPLETED", "error_code": code}))
        sys.exit(2)
