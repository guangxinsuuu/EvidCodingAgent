"""首次提交的空快照前提与只读证据。"""
from __future__ import annotations

from datetime import datetime
import json
from pathlib import Path

from phase_evidence import digest, require

PATH = "protocols/verify-agent/capabilities/phase-fresh-submit.v1.json"
POLICY = json.loads((Path(__file__).resolve().parents[2] / PATH).read_text(encoding="utf-8"))
POLICY_DIGEST = digest(POLICY)


def _identity(basis, case):
    """受信 seed 的租户、账号与会话共同确定首次提交实际查询的工单。"""
    tenant = case["tenant_id"]
    account, conversation = case["account_id"], case["conversation_id"]
    require(isinstance(tenant, str) and tenant and type(account) is int and account > 0
            and type(conversation) is int and conversation > 0, "PHASE_FIRST_SUBMIT_CASE_INVALID")
    ticket_id = f"cw:{account}:{conversation}"
    return ({"policy_digest": POLICY_DIGEST, "experiment_id": basis["experiment_id"],
             "deployment_id": basis["candidate"]["deployment_id"], "candidate_sha": basis["candidate"]["sut_commit"],
             "case": case["label"], "ticket_scope_sha256": digest([tenant, ticket_id]),
             "source": "PRODUCT_DATABASE_READ_ONLY"},
            (tenant, ticket_id))


def observe_snapshot(observer, case):
    """只查询原候选。任一修订有快照时都不能使用首次空态证明。"""
    from observe_native import connect

    identity, scope = _identity(observer.basis, case)
    with connect(observer.receipt, observer.database, "support") as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM egap_support.external_inputs WHERE tenant_id=%s AND ticket_id=%s) AS present, "
            "transaction_timestamp() AS observed_at", scope
        ).fetchone()
    require(row is not None and type(row["present"]) is bool and isinstance(row["observed_at"], datetime)
            and row["observed_at"].utcoffset() is not None, "PHASE_FIRST_SUBMIT_OBSERVATION_MISSING")
    return {**identity, "snapshot_present": row["present"], "observed_at": row["observed_at"].isoformat()}


def validate_empty_observation(receipt, basis, case):
    """QA 核对原操作携带的空态回执；事后查询当前库不能替换前置证据。"""
    expected, _ = _identity(basis, case)
    require(isinstance(receipt, dict) and all(receipt.get(key) == value for key, value in expected.items())
            and receipt.get("snapshot_present") is False and isinstance(receipt.get("observed_at"), str),
            "PHASE_FIRST_SUBMIT_EVIDENCE_MISMATCH")
    try:
        valid_time = datetime.fromisoformat(receipt["observed_at"]).utcoffset() is not None
    except ValueError:
        valid_time = False
    require(valid_time, "PHASE_FIRST_SUBMIT_EVIDENCE_MISMATCH")
