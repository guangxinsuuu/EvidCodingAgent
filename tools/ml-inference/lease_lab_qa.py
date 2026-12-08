"""独立重读许可回执，重建旧 Job 与健康对照的测量关系。"""
from __future__ import annotations

import re

from lease_lab_assets import digest, require
from lease_lab_receipts import STAGES, read_step
from lease_oracle import assess


def side_evidence(snapshot, folder, scope, basis, deadline_ms):
    """只用逐个封存的原始 HTTP 与 Redis 回执计算单侧事实。"""
    actions = {row["operation_key"]: row for row in snapshot["actions"] if row["experiment_id"] == scope
               and row["operation_key"] in STAGES}
    require(set(actions) == set(STAGES), "ML_QA_REQUIRED_ACTIONS_MISSING")
    raw = {}
    for key, (pool, method) in STAGES.items():
        action = actions[key]
        require(action["purpose"] == "EXECUTE" and action["pool"] == pool and
                action["descriptor"].get("method") == method and action["descriptor"].get("basis_digest") == basis and
                digest(action["descriptor"]) == action["descriptor_digest"], "ML_QA_STAGE_BINDING_MISMATCH")
        raw[key] = read_step(folder, action)
    results = {key: row["result"] for key, row in raw.items()}
    initial = results["ml.prepare"]["initial"]
    require(initial == {"gateway": "READY", "redis": "READY", "queue_entries": 0}, "ML_QA_FRESH_QUEUE_REQUIRED")
    original, control = (results["ml.submit." + name] for name in ("original", "control"))
    require(all(item["http_status"] == 202 and item["status"] == "queued" and
                re.fullmatch(r"[a-f0-9]{32}", item["job_id"]) for item in (original, control)) and
            original["job_id"] != control["job_id"], "ML_QA_ACCEPTED_JOB_IDENTITY_INVALID")
    claim, before = results["ml.abandon"], results["ml.witness"]
    require(before["boot_id"] == claim["boot_id"] and
            before["job"] == {"http_status": 200, "job_id": original["job_id"], "status": "processing", "labels": []} and
            before["entry"]["job_id"] == claim["job_id"] == original["job_id"] and
            before["entry"]["entry_id"] == claim["entry_id"] and before["entry"]["consumer"] == claim["owner"] and
            before["entry"]["present"] is True and before["entry"]["pending"] is True and
            type(claim["held_at_ns"]) is int and claim["held_at_ns"] > 0, "ML_QA_ORIGINAL_LEASE_UNWITNESSED")
    observed = results["ml.observe.pair"]
    require(observed["boot_id"] == claim["boot_id"] and observed["original"]["job_id"] == original["job_id"] and
            observed["control"]["job_id"] == control["job_id"] and observed["entry"]["entry_id"] == claim["entry_id"] and
            observed["original"]["http_status"] == observed["control"]["http_status"] == 200,
            "ML_QA_FINAL_OBSERVATION_MISMATCH")
    entry = observed["entry"]
    require(type(entry["present"]) is bool and type(entry["pending"]) is bool and
            (not entry["pending"] or entry["present"]) and
            (entry["job_id"] == original["job_id"] if entry["present"] else entry["job_id"] is None) and
            type(observed["control_entry_present"]) is bool and
            type(observed["observed_ms"]) is int and 0 <= observed["observed_ms"] <= deadline_ms + 5000,
            "ML_QA_QUEUE_OBSERVATION_INVALID")
    healthy = observed["control"]["status"] == "done" and not observed["control_entry_present"]
    recovered = observed["original"]["status"] == "done" and not entry["present"] and not entry["pending"]
    facts = {"fresh_done": healthy, "fresh_labels": observed["control"]["labels"],
             "recovered_same_job": recovered, "original_entry_pending": entry["pending"],
             "pending_idle_ms": entry["pending_idle_ms"], "original_job_status": observed["original"]["status"],
             "observed_seconds_after_loss": observed["observed_ms"] / 1000, "queue_entries_after": observed["queue_entries_after"]}
    proof = {name: {"action_id": raw[name]["action_id"], "source_digest": digest(raw[name])} for name in STAGES}
    return {"facts": facts, "references": proof, "original_job_id": original["job_id"], "control_job_id": control["job_id"],
            "original_entry_id": claim["entry_id"]}


def record_qa(store, permit, scope, actor, evidence):
    """读取阶段已结算后，使用独立的 QA 池。重复读取返回同一裁决输入。"""
    source_digest = digest(evidence)
    descriptor = {"kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER",
                  "input_digest": source_digest, "qa_binding_digest": permit["binding"]["qa_binding_digest"],
                  "attempt_id": digest([str(permit["id"]), scope, source_digest])[:32]}
    row = store.reserve(permit["id"], scope, "verify.qa", pool="qa_checks", descriptor=descriptor)
    if row["status"] == "RESERVED":
        store.begin_dispatch(permit["id"], row["id"])
    result = {"reviewer_ref": actor, "input_digest": source_digest, "facts_digest": digest(evidence["facts"])}
    store.record_outcome(permit["id"], row["id"], status="COMPLETED", receipt=result)
    return {**result, "action_id": str(row["id"]), "source_operations": evidence["references"]}


def compare(basis, baseline, candidate):
    """由独立已登记 Oracle 比较两侧证据，模型预测不进入判定。"""
    ids = [evidence[key] for evidence in (baseline, candidate) for key in ("original_job_id", "control_job_id")]
    require(len(set(ids)) == 4, "ML_QA_SIDE_JOB_SCOPE_COLLISION")
    verdict = assess(basis, {"side": "baseline", **baseline["facts"]}, {"side": "candidate", **candidate["facts"]})
    return verdict
