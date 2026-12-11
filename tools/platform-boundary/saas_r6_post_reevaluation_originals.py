#!/usr/bin/env python3
"""用独立只读角色重建 R6 原键回执。不依赖已回收的产品服务。"""
from __future__ import annotations

import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
from types import SimpleNamespace

import psycopg
from psycopg.rows import dict_row

from phase_evidence import canonical, digest, read_private, require
from phase_experiment import ROOT
from saas_r6_post_reevaluation_replay import PROFILE, classify, completed_job, completed_original


class ReplayLedgerReader:
    """从单一只读事务获取试验和操作；哈希指向的磁盘原件仍单独核验。"""

    def __init__(self, dsn, experiment, trial, directory):
        self.directory = directory
        with psycopg.connect(dsn, row_factory=dict_row, connect_timeout=5,
                             application_name="egap_r6_post_replay_readonly") as conn:
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            conn.execute("SET LOCAL statement_timeout = '5s'")
            role = conn.execute("""
                SELECT NOT (
                    has_schema_privilege('independent_phase_ledger','CREATE') OR EXISTS (
                        SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
                        WHERE n.nspname='independent_phase_ledger' AND c.relkind IN ('r','p','f') AND
                              (has_table_privilege(c.oid,'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER') OR
                               has_any_column_privilege(c.oid,'INSERT, UPDATE'))
                    )) AS reader_only
                """).fetchone()
            require(role["reader_only"] is True, "R6_POST_REPLAY_OBSERVER_WRITE_PRIVILEGE")
            ids = [experiment, trial]
            self.experiments = {row["experiment_id"]: row for row in conn.execute(
                "SELECT experiment_id,candidate,candidate_sha256,configuration,configuration_sha256,inputs,inputs_sha256 "
                "FROM independent_phase_ledger.experiments "
                "WHERE experiment_id=ANY(%s)", (ids,)).fetchall()}
            operations = conn.execute("SELECT * FROM independent_phase_ledger.operations WHERE experiment_id=ANY(%s) "
                                      "ORDER BY created_at,operation_key LIMIT 513", (ids,)).fetchall()
        require(set(self.experiments) == set(ids) and len(operations) <= 512, "R6_POST_REPLAY_LEDGER_SCOPE_INVALID")
        self.operations = {(row["experiment_id"], row["operation_key"]): row for row in operations}

    def read_evidence(self, reference, operation=None):
        path = Path(reference["path"])
        require(path.is_absolute() and path.resolve() == path and path.is_relative_to(self.directory / "execution-evidence"),
                "R6_POST_REPLAY_ORIGINAL_PATH_INVALID")
        raw = read_private(path)
        require(len(raw) == reference["bytes"] and sha256(raw).hexdigest() == reference["sha256"],
                "R6_POST_REPLAY_ORIGINAL_DIGEST_MISMATCH")
        original = json.loads(raw)
        require(original["label"] == reference["label"] and (operation is None or all(
            original[key] == operation[key] for key in ("operation_id", "operation_key", "experiment_id",
                                                        "candidate_sha256", "configuration_sha256", "inputs_sha256",
                                                        "request_sha256"))), "R6_POST_REPLAY_ORIGINAL_OPERATION_MISMATCH")
        return original["payload"]

    def verify_evidence(self, reference):
        self.read_evidence(reference)
        return True

    def get_operation(self, trial, key):
        return self.operations.get((trial, key))

    def completed(self, trial, prefix, kind, effect, *, progress=False):
        """按原操作类型和作用核对，观察窗口只选唯一结清的原件。"""
        matches = [row for (experiment, key), row in self.operations.items() if experiment == trial and
                   (key.startswith(prefix) if progress else key == prefix) and row["status"] == "COMPLETED" and
                   row["kind"] == kind and row["effect"] == effect and
                   (not progress or completed_job(row["result"]))]
        require(len(matches) == 1, "R6_POST_REPLAY_COMPLETED_ORIGINAL_REQUIRED")
        operation = matches[0]
        registration = self.experiments[trial]
        require(all(operation[key] == registration[key] for key in ("candidate_sha256", "configuration_sha256", "inputs_sha256"))
                and operation["request_sha256"] == digest(operation["request"]), "R6_POST_REPLAY_OPERATION_IDENTITY_MISMATCH")
        evidence = [(ref["label"], self.read_evidence(ref, operation)) for ref in operation["evidence_refs"]]
        require([value for label, value in evidence if label == "result"] == [operation["result"]],
                "R6_POST_REPLAY_RESULT_IS_NOT_ORIGINAL")
        if effect == "WRITE":
            receipt = operation["result"]
            require(operation["request_sent"] is True and
                    [value for label, value in evidence if label == "http_receipt"] == [
                        {"http_status": receipt["status"], "receipt": receipt}],
                    "R6_POST_REPLAY_HTTP_RECEIPT_IS_NOT_ORIGINAL")
        return operation


def read_case(phase, case, trial):
    """Runner 的判定由独立读取原回执重算，原报告文件不参与结论。"""
    reader = phase.ledger
    label = case["label"]
    reader.completed(phase.experiment, label + ".submit", "PRODUCT_REQUEST", "WRITE")
    j1 = reader.completed(phase.experiment, label + ".observe.j1.", "OBSERVE_JOB", "READ", progress=True)
    j2 = reader.completed(phase.experiment, label + ".observe.j2.", "OBSERVE_JOB", "READ", progress=True)
    old = reader.completed(phase.experiment, label + ".observe.old", "READ_OLD_SNAPSHOT", "READ")
    accepted = reader.completed(phase.experiment, label + ".reevaluate", "PRODUCT_REQUEST", "WRITE")
    prior = {"status": "OBSERVED", "j1": j1["result"]["requested_job_id"], "j2": j2["result"]["requested_job_id"],
             "before": j1["result"], "after": j2["result"], "old_after": old["result"], "reevaluation": accepted["result"]}
    sent, subject = completed_original(phase, case, prior)
    before = reader.completed(trial, label + ".read_before_replay", "OBSERVE_REPLAY_COUNTS", "READ")
    replay = reader.completed(trial, label + ".retry_after_reevaluation", "REPLAY_ORIGINAL_REQUEST", "WRITE")
    after = reader.completed(trial, label + ".read_old_after_replay", "OBSERVE_POST_REPLAY_STATE", "READ")
    require(before["request"] == after["request"] == subject and replay["request"] == {**subject, "request": sent}
            and replay["request_sent"] is True and replay["dispatch_count"] == 1,
            "R6_POST_REPLAY_ACTUAL_REQUEST_MISMATCH")
    # 时序用 PostgreSQL 原操作时间和受信阶段坐标核对。两个副作用之间不得拿新快照冒充既有 J2。
    stamps = [accepted["updated_at"], j2["created_at"], j2["updated_at"], old["created_at"], old["updated_at"],
              before["created_at"], before["updated_at"], replay["created_at"], replay["updated_at"], after["created_at"]]
    require(all(isinstance(value, datetime) for value in stamps) and stamps == sorted(stamps),
            "R6_POST_REPLAY_PHASE_ORDER_MISMATCH")
    outcome = classify(prior, replay["result"], after["result"]["observation"], before["result"], after["result"]["counts"])
    observed = replay["result"].get("response") or {}
    role = "J1" if observed.get("job_id") == subject["j1"] else "J2" if observed.get("job_id") == subject["j2"] else "UNRESOLVED"
    return {"case": label, **outcome, "observed_job_role": role, "operation_ref": replay["operation_id"],
            "observation_sha256": digest(after["result"]), "replay_receipt_sha256": digest(replay["result"])}, prior["before"]


def review_target(label, before):
    """原 J1 的冻结票据绑定 Agent 待审工况。使用不透明引用，客户和票据原文留在账本。"""
    ticket = before["context"]["ticket"]
    draft = before["draft"]
    tenant = before["scope"]["tenant_id"]
    require(ticket["tenant_id"] == tenant and ticket["ticket_id"] == draft["ticket_id"]
            and type(ticket["revision"]) is int and ticket["revision"] >= 1
            and ticket["revision"] == draft["ticket_revision"], "R6_POST_REPLAY_REVIEW_TARGET_UNBOUND")
    # 产品实验租户是固定工况身份，Workbench 租户另由审批系统校验。哈希保持同一原 Job 的引用稳定。
    return {"case": label, "job_id": "job:" + digest([tenant, before["requested_job_id"]]),
            "ticket_id": "ticket:" + digest([tenant, ticket["ticket_id"]]), "ticket_revision": ticket["revision"]}


def read_results(directory, candidate, trial, reader_file, *, candidate_tree=None, targets=None):
    directory = directory.absolute()
    require(directory.parent == ROOT / "artifacts/phase-experiments" and directory.resolve() == directory
            and re.fullmatch(r"[a-z0-9_-]{3,40}", directory.name) and re.fullmatch(r"[a-f0-9]{40}", candidate),
            "R6_POST_REPLAY_REVIEW_SCOPE_INVALID")
    basis = json.loads(read_private(directory / "candidate-binding.json"))["basis"]
    require(basis["candidate"]["sut_commit"] == candidate and basis["experiment_id"] == directory.name
            and trial == "r6-replay-" + digest([directory.name, basis])[:24], "R6_POST_REPLAY_REVIEW_CANDIDATE_MISMATCH")
    if candidate_tree is not None:
        require(re.fullmatch(r"[a-f0-9]{40}", candidate_tree) and basis["candidate"]["sut_tree"] == candidate_tree,
                "R6_POST_REPLAY_REVIEW_TREE_MISMATCH")
    seed = read_private(directory / "native/seed.json")
    require(sha256(seed).hexdigest() == basis["native_seed_sha256"], "R6_POST_REPLAY_SOURCE_SEED_CHANGED")
    seed_data = json.loads(seed)
    cases = seed_data["bindings"]["cases"]
    require(sorted(case["label"] for case in cases) == ["late_usage", "post_claim_usage"], "R6_POST_REPLAY_CASE_SET_INVALID")
    reader = ReplayLedgerReader(read_private(reader_file, limit=16384).decode().strip(), directory.name, trial, directory)
    registration = reader.experiments[trial]
    require(all(row["configuration"] == basis and row["candidate"] == basis["candidate"] and
                all(row[field + "_sha256"] == digest(row[field]) for field in ("candidate", "configuration", "inputs"))
                for row in reader.experiments.values())
            and registration["inputs"].get("profile") == PROFILE
            and registration["inputs"].get("original_experiment_id") == directory.name
            and reader.experiments[directory.name]["inputs"] == {
                "scenario_specs": seed_data["scenario_specs"], "plan_version": "KNOWN_PHASE_SEQUENCE_V1"},
            "R6_POST_REPLAY_REVIEW_LEDGER_BINDING_MISMATCH")
    phase = SimpleNamespace(experiment=directory.name, basis=basis, ledger=reader)
    observations = []
    for case in cases:
        observation, first = read_case(phase, case, trial)
        observations.append(observation)
        if targets is not None:
            targets.append(review_target(case["label"], first))
    result = {row["status"] for row in observations}
    return {"schema_version": 1, "profile": PROFILE, "candidate_sha": candidate, "trial_id": trial,
            "deployment_binding_sha256": digest(basis), "recorded_executor_sha256": registration["inputs"]["executor_sha256"],
            "cases": observations,
            "result": "INCOMPLETE" if "INCOMPLETE" in result else (
                "SCOPED_PRESERVED" if result == {"SCOPED_PRESERVED"} else "SCOPED_COUNTEREXAMPLE"),
            "new_business_executed": False, "current_candidate_coverage_updated": False,
            "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--trial", required=True)
    parser.add_argument("--reader-file", type=Path, required=True)
    parser.add_argument("--candidate-tree")
    parser.add_argument("--envelope", action="store_true")
    parser.add_argument("--with-review-targets", action="store_true")
    args = parser.parse_args()
    require(not args.envelope or args.candidate_tree is not None, "R6_POST_REPLAY_REVIEW_TREE_REQUIRED")
    require(not args.with_review_targets or args.envelope, "R6_POST_REPLAY_REVIEW_ENVELOPE_REQUIRED")
    targets = [] if args.with_review_targets else None
    result = read_results(args.directory, args.candidate, args.trial, args.reader_file,
                          candidate_tree=args.candidate_tree, targets=targets)
    encoded = canonical(result)
    evidence_sha256 = sha256(encoded).hexdigest()
    # Workbench 核对 Python 实际输出的规范字节，旧 CLI 继续返回原有摘要和结果结构。
    envelope = {"evidence_json": encoded.decode(), "evidence_sha256": evidence_sha256}
    if targets is not None:
        target_binding = canonical([evidence_sha256, targets])
        envelope.update(target_binding_json=target_binding.decode(), target_binding_sha256=sha256(target_binding).hexdigest())
    print(json.dumps(envelope if args.envelope else {**result, "evidence_sha256": evidence_sha256}))
    return 2 if result["result"] == "INCOMPLETE" else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"result": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2)
