"""实时实验账本 → 独立 QA 输入。只读取原操作及原件，不读取执行器写出的 PASS。

phase_qa.main → load_live → 一致性快照 → assemble_request → 固定 QA 容器。
数据库仍是本机受信控制器的权威边界；实时读取不等于证明部署现在仍新鲜，
也不授予执行、候选覆盖或发布权限。历史实验可以重审，但保持其原候选身份。
"""
from __future__ import annotations

from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = "qa.commercial-phase-review.v1"
MAX_OPERATIONS = 500
MAX_EVIDENCE_BYTES = 64 * 1024 * 1024


class EvidenceError(ValueError):
    """稳定错误码；CLI 不输出 SQL、连接串、原始业务内容。"""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def require(condition, code):
    if not condition:
        raise EvidenceError(code)


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def read_private(path, *, limit=16 * 1024 * 1024):
    """同一描述符检查普通文件/权限/大小，拒绝路径任一层软链接与 FIFO。"""
    path = Path(path).absolute()
    require(path.resolve() == path and not any(p.is_symlink() for p in (path, *path.parents)), "QA_LIVE_PATH_INVALID")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077 and info.st_size <= limit,
                "QA_LIVE_PRIVATE_FILE_REQUIRED")
        raw = stream.read(limit + 1)
    require(len(raw) <= limit, "QA_LIVE_FILE_TOO_LARGE")
    return raw


def _json_time(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, dict):
        return {key: _json_time(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_json_time(item) for item in value]
    return value


def read_snapshot(dsn, experiment_id):
    """只读 REPEATABLE READ；不实例化会迁移表的 ExperimentLedger，不写状态。

    操作仍在变化时，各表来自同一 MVCC 快照；未完成操作阻止装配，不能将更晚
    的状态与更早的原件拼成“完整”。调用方只能指定实验 ID，不能指定 SQL/schema。
    """
    import psycopg
    from psycopg.rows import dict_row

    require(re.fullmatch(r"[a-z0-9_-]{3,40}", experiment_id or ""), "QA_LIVE_EXPERIMENT_INVALID")
    with psycopg.connect(dsn, row_factory=dict_row, connect_timeout=5,
                         application_name="egap_phase_qa_readonly") as connection:
        connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        connection.execute("SET LOCAL statement_timeout = '10s'")
        experiment = connection.execute("SELECT * FROM independent_phase_ledger.experiments WHERE experiment_id=%s",
                                        (experiment_id,)).fetchone()
        require(experiment is not None, "QA_LIVE_EXPERIMENT_NOT_FOUND")
        operations = connection.execute("SELECT * FROM independent_phase_ledger.operations WHERE experiment_id=%s "
                                        "ORDER BY operation_key LIMIT %s", (experiment_id, MAX_OPERATIONS + 1)).fetchall()
        cut = connection.execute("SELECT count(*) AS event_count, max(event_id) AS last_event_id "
                                 "FROM independent_phase_ledger.operation_events WHERE experiment_id=%s", (experiment_id,)).fetchone()
        observed_at = connection.execute("SELECT transaction_timestamp() AS observed_at").fetchone()["observed_at"]
    require(len(operations) <= MAX_OPERATIONS, "QA_LIVE_OPERATION_LIMIT")
    return _json_time({"experiment": experiment, "operations": operations, "ledger_cut": cut, "observed_at": observed_at})


def assemble_request(snapshot, seed, seed_sha256, binding, directory, expected_candidate, *, first_submit_policy=None):
    """从已读的权威快照装配业务原件；函数不接受 execution-result 或 verdict。

    每个原件重验摘要及完整操作身份，结果还必须有 result/reconciliation 原件见证。
    装配只保证来源关联与阶段完整性；业务断言由独立 QA 发布代码重新计算。
    """
    directory = Path(directory).absolute()
    experiment = snapshot["experiment"]
    basis = experiment["configuration"]
    operations = snapshot["operations"]
    require(re.fullmatch(r"[a-f0-9]{40}", expected_candidate or ""), "QA_LIVE_CANDIDATE_REQUIRED")
    require(directory.parent == ROOT / "artifacts/phase-experiments" and directory.resolve() == directory,
            "QA_LIVE_DIRECTORY_INVALID")
    require(experiment["experiment_id"] == directory.name == basis["experiment_id"]
            and basis == binding["basis"] and experiment["candidate"] == basis["candidate"]
            and basis["candidate"]["sut_commit"] == expected_candidate
            and basis["native_seed_sha256"] == seed_sha256
            and experiment["inputs"] == {"scenario_specs": seed["scenario_specs"], "plan_version": "KNOWN_PHASE_SEQUENCE_V1"},
            "QA_LIVE_BINDING_MISMATCH")
    for key in ("candidate", "configuration", "inputs"):
        require(digest(experiment[key]) == experiment[key + "_sha256"], "QA_LIVE_IDENTITY_DIGEST_MISMATCH")
    require(0 < len(operations) <= MAX_OPERATIONS, "QA_LIVE_OPERATION_LIMIT")
    by_id = {op["operation_id"]: op for op in operations}
    by_key = {op["operation_key"]: op for op in operations}
    require(len(by_id) == len(by_key) == len(operations), "QA_LIVE_OPERATION_AMBIGUOUS")
    envelopes = {}
    evidence_bytes = 0
    for op in operations:
        require(op["experiment_id"] == directory.name and all(op[key] == experiment[key] for key in
                ("candidate_sha256", "configuration_sha256", "inputs_sha256"))
                and digest(op["request"]) == op["request_sha256"], "QA_LIVE_OPERATION_BINDING_MISMATCH")
        require(op["status"] == "COMPLETED" and isinstance(op["result"], dict), "QA_LIVE_UNRESOLVED_OPERATION")
        require(isinstance(op["evidence_refs"], list) and op["evidence_refs"], "QA_LIVE_OPERATION_EVIDENCE_REQUIRED")
        for ref in op["evidence_refs"]:
            path = Path(ref["path"]).absolute()
            require(path.parent == directory / "execution-evidence", "QA_LIVE_EVIDENCE_SCOPE_MISMATCH")
            key = str(path)
            if key not in envelopes:
                raw = read_private(path)
                evidence_bytes += len(raw)
                require(evidence_bytes <= MAX_EVIDENCE_BYTES, "QA_LIVE_EVIDENCE_LIMIT")
                envelopes[key] = (raw, json.loads(raw))
            raw, envelope = envelopes[key]
            require(len(raw) == ref["bytes"] and hashlib.sha256(raw).hexdigest() == ref["sha256"]
                    and envelope["label"] == ref["label"], "QA_LIVE_EVIDENCE_DIGEST_MISMATCH")
            owner = by_id.get(envelope["operation_id"])
            require(owner is not None and all(envelope[field] == owner[field] for field in
                    ("operation_id", "operation_key", "experiment_id", "candidate_sha256", "configuration_sha256", "inputs_sha256", "request_sha256")),
                    "QA_LIVE_EVIDENCE_BINDING_MISMATCH")
            # 对账会链接只读子操作的原件；必须在子操作自己的引用中存在，不能任意引用其他实验。
            require(ref in owner["evidence_refs"], "QA_LIVE_EVIDENCE_OWNER_MISMATCH")
    for op in operations:
        own = [envelopes[str(Path(ref["path"]).absolute())][1] for ref in op["evidence_refs"]]
        own = [item for item in own if item["operation_id"] == op["operation_id"]]
        witnessed = any(item["label"] == "result" and item["payload"] == op["result"] for item in own)
        for item in (item for item in own if item["label"] == "reconciliation"):
            payload = item["payload"]
            observer = by_id.get(payload.get("observation_operation"))
            observed = payload.get("observed", {})
            if observer and observer["kind"] == "reconcile" and observer["effect"] == "READ" \
                    and observer["request"].get("operation_id") == op["operation_id"] \
                    and observer["result"] == observed and observed.get("outcome") == "COMPLETED" \
                    and observed.get("result") == op["result"] and payload.get("observation_evidence") == observer["evidence_refs"]:
                witnessed = True
        require(witnessed, "QA_LIVE_RESULT_NOT_WITNESSED")

    def operation(key, kind, effect):
        op = by_key.get(key)
        require(op is not None and op["kind"] == kind and op["effect"] == effect, "QA_LIVE_STAGE_MISSING")
        return op

    def observation(label, stage, job_id):
        rows = [op for key, op in by_key.items() if key.startswith(label + ".observe." + stage + ".")
                and op["result"].get("terminal") is True and op["result"].get("protocol_status") == "VALID"
                and not op["result"].get("gaps")]
        require(len(rows) == 1 and rows[0]["kind"] == "OBSERVE_JOB" and rows[0]["effect"] == "READ"
                and rows[0]["request"] == {"job_id": job_id}, "QA_LIVE_OBSERVATION_AMBIGUOUS")
        return rows[0]["result"]

    native_cases = seed["bindings"]["cases"]
    require(len(native_cases) == 2 and {row["label"] for row in native_cases} == {"late_usage", "post_claim_usage"},
            "QA_LIVE_CASE_SET_INVALID")
    cases = []
    if first_submit_policy is not None:
        from pristine_submit import POLICY_DIGEST, validate_empty_observation
        require(first_submit_policy == POLICY_DIGEST, "QA_LIVE_FIRST_SUBMIT_POLICY_MISMATCH")
    for native in native_cases:
        label = native["label"]
        initial = operation(label + ".initial", "OBSERVE_INITIAL", "READ")
        require(initial["result"].get("status") == "READY", "QA_LIVE_INITIAL_NOT_READY")
        for suffix, kind in (("dispatch", "SEND_USAGE"), ("receive", "RECEIVE_USAGE"),
                             ("reconcile", "RECONCILE_USAGE"), ("seal", "SEAL_COVERAGE")):
            operation(label + "." + suffix, kind, "WRITE")
        require(any(key.startswith(label + ".aggregate.") and op["kind"] == "OBSERVE_AGGREGATE"
                    and op["effect"] == "READ" and op["result"].get("status") == "AGGREGATE_VISIBLE"
                    for key, op in by_key.items()), "QA_LIVE_AGGREGATE_UNOBSERVED")
        submitted = operation(label + ".submit", "PRODUCT_REQUEST", "WRITE")
        if first_submit_policy is not None:
            own = [envelopes[str(Path(ref["path"]).absolute())][1] for ref in submitted["evidence_refs"]]
            proofs = [(index, item) for index, item in enumerate(own) if item["label"] == "first_submit_prerequisite"]
            require(len(proofs) == 1 and proofs[0][1]["operation_id"] == submitted["operation_id"],
                    "QA_LIVE_FIRST_SUBMIT_ORIGINAL_MISSING")
            index, proof = proofs[0]
            require(not any(item["label"] in {"http_receipt", "result", "reconciliation"} for item in own[:index]),
                    "QA_LIVE_FIRST_SUBMIT_PROOF_ORDER")
            validate_empty_observation(proof["payload"], basis, native)
        retry = operation(label + ".retry", "PRODUCT_REQUEST", "WRITE")
        refreshed = operation(label + ".reevaluate", "PRODUCT_REQUEST", "WRITE")
        require(submitted["result"].get("status") == refreshed["result"].get("status") == 202
                and retry["request"] == submitted["request"], "QA_LIVE_PRODUCT_RECEIPT_INVALID")
        j1 = submitted["result"]["response"].get("job_id")
        j2 = refreshed["result"]["response"].get("job_id")
        require(isinstance(j1, str) and isinstance(j2, str) and j1 and j2, "QA_LIVE_JOB_IDENTITY_MISSING")
        old = operation(label + ".observe.old", "READ_OLD_SNAPSHOT", "READ")
        require(old["request"] == {"job_id": j1}, "QA_LIVE_OLD_JOB_MISMATCH")
        cases.append({"case": {**native, "experiment_id": directory.name, "candidate_sha": expected_candidate},
                      "before": observation(label, "j1", j1), "after": observation(label, "j2", j2),
                      "old_after": old["result"], "retry": retry["result"], "reevaluation": refreshed["result"]})
    request = {"schema_version": 1, "contract_id": CONTRACT, "basis": basis, "cases": cases}
    provenance = {"source": "LIVE_POSTGRESQL_READ_ONLY_SNAPSHOT", "experiment_id": directory.name,
                  "candidate_sha": expected_candidate, "observed_at": snapshot["observed_at"], "ledger_cut": snapshot["ledger_cut"],
                  "snapshot_sha256": digest(snapshot), "qa_input_sha256": digest(request),
                  "verified_operations": len(operations), "verified_evidence_files": len(envelopes),
                  "current_deployment_freshness_established": False, "release_authorized": False}
    return request, provenance


def load_live(directory, dsn_file, expected_candidate, *, first_submit_policy=None):
    """操作员只传本地私有连接文件；DSN 不进快照、QA 输入、模型上下文或报告。"""
    directory = Path(directory).absolute()
    require(directory.parent == ROOT / "artifacts/phase-experiments" and directory.resolve() == directory,
            "QA_LIVE_DIRECTORY_INVALID")
    seed_raw = read_private(directory / "native/seed.json")
    binding = json.loads(read_private(directory / "candidate-binding.json"))
    snapshot = read_snapshot(read_private(dsn_file, limit=16384).decode().strip(), directory.name)
    request, provenance = assemble_request(snapshot, json.loads(seed_raw), hashlib.sha256(seed_raw).hexdigest(),
                                           binding, directory, expected_candidate, first_submit_policy=first_submit_policy)
    return request, provenance, snapshot
