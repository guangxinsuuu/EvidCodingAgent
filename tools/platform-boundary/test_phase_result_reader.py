"""SaaS 回流观察角色：协议校准与真实 PostgreSQL 最小权限校验。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from execution_permits import ExecutionPermits
from phase_action_settlement import settle_action
from phase_evidence import EvidenceError, digest, read_snapshot
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import ROOT, SIDE_KEYS
from experiment_ledger import ExperimentLedger


def private_file(directory, filename, text):
    path = Path(directory).resolve() / filename
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
        stream.write(text)
    return path


class ResultReaderTests(unittest.TestCase):
    def test_uses_reader_without_opening_writer_and_retains_original_config(self):
        with TemporaryDirectory() as folder:
            reader = private_file(folder, "reader.dsn", "unused in this file-only test")
            retired = reader.with_name("retired-writer.dsn")
            phase = {"schema_version": 1, "run_id": str(uuid4()), "baseline_sha": "a" * 40, "candidate_sha": "b" * 40,
                     "runtime_dsn_file": str(retired), "experiment_dsn_file": str(retired), "source_reader_configs": [],
                     "actor_ref": "lab:test", "limits": {}, "ttl_seconds": 60,
                     "qa": {"repository": "fixture", "commit": "1" * 40, "reader_config": "fixture", "checker_build": "fixture"}}
            phase["baseline"] = phase["candidate"] = dict.fromkeys(SIDE_KEYS, str(reader)) | {
                "directory": str(ROOT / "artifacts/phase-experiments/fixture")}
            filename = private_file(folder, "phase.private.json", json.dumps(phase))
            original, view = load_result_phase(filename, reader)
            self.assertEqual(original, phase)
            self.assertEqual(view, phase | {"experiment_dsn_file": str(reader)})
            self.assertFalse(retired.exists())
            with self.assertRaisesRegex(EvidenceError, "PHASE_RESULT_DISTINCT_READER_REQUIRED"):
                load_result_phase(filename, retired)

    @unittest.skipUnless(os.getenv("EGAP_FINAL_ROLE_TEST_DATABASE_URL"), "disposable PostgreSQL fixture required")
    def test_actual_reader_sees_original_completion_and_refuses_column_write_grant(self):
        dsn = os.environ["EGAP_FINAL_ROLE_TEST_DATABASE_URL"]
        role = "egap_phase_fixture_" + uuid4().hex[:12]
        identifier, password = sql.Identifier(role), secrets.token_hex(24)
        suffix = uuid4().hex[:12]
        store = ExecutionPermits(dsn)
        binding = {"run_id": str(uuid4()), "plan_binding_digest": "a" * 64, "qa_binding_digest": "b" * 64,
                   "executor_digest": "e" * 64, "execution_config_digest": "f" * 64,
                   **{side: {"experiment_id": f"fixture_{suffix}_{side}", "candidate_sha": char * 40,
                             "deployment_binding_digest": char * 64, "model_call_cap": 4}
                      for side, char in (("baseline", "c"), ("candidate", "d"))}}
        limits = {"product_requests": 1, "source_steps": 1, "observations": 2, "reconciliation": 1, "qa_checks": 2}
        permit = store.admit(binding, actor_ref="lab:observerfixture", limits=limits, ttl_seconds=60)["id"]
        action = store.reserve(permit, binding["candidate"]["experiment_id"], "fixture.read",
                               pool="observations", descriptor={"effect": "READ"})
        store.begin_dispatch(permit, action["id"])
        store.record_outcome(permit, action["id"], status="COMPLETED", receipt={"original": "fixed fixture"})
        store.revoke(permit, actor_ref="lab:observerfixture")
        with psycopg.connect(dsn, autocommit=True) as admin, TemporaryDirectory() as folder:
            admin.execute("CREATE SCHEMA IF NOT EXISTS independent_phase_ledger")
            admin.execute(sql.SQL("CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD {}").format(
                identifier, sql.Literal(password)))
            try:
                admin.execute(sql.SQL("GRANT USAGE ON SCHEMA phase_review_permits, independent_phase_ledger TO {}").format(identifier))
                admin.execute(sql.SQL("GRANT SELECT ON phase_review_permits.permits, phase_review_permits.actions TO {}").format(identifier))
                reader_file = private_file(folder, "observer.dsn", make_conninfo(dsn, user=role, password=password))
                observer = PhasePermitReader(reader_file)
                original = store.snapshot(permit)
                self.assertEqual(observer.snapshot(permit), {"permit": original["permit"], "actions": original["actions"]})
                with self.assertRaisesRegex(EvidenceError, "PERMIT_NOT_FOUND"):
                    observer.snapshot(uuid4())
                admin.execute(sql.SQL("GRANT UPDATE (receipt) ON phase_review_permits.actions TO {}").format(identifier))
                with self.assertRaisesRegex(EvidenceError, "PHASE_RESULT_OBSERVER_WRITE_PRIVILEGE"):
                    observer.snapshot(permit)
                writer_file = private_file(folder, "writer.dsn", dsn)
                with self.assertRaisesRegex(EvidenceError, "PHASE_RESULT_OBSERVER_WRITE_PRIVILEGE"):
                    PhasePermitReader(writer_file).snapshot(permit)
            finally:
                admin.execute(sql.SQL("DROP OWNED BY {}").format(identifier))
                admin.execute(sql.SQL("DROP ROLE {}").format(identifier))

    @unittest.skipUnless(os.getenv("EGAP_FINAL_ROLE_TEST_DATABASE_URL"), "disposable PostgreSQL fixture required")
    def test_native_action_settlement_recovers_only_committed_original_without_replaying_business(self):
        dsn = os.environ["EGAP_FINAL_ROLE_TEST_DATABASE_URL"]
        root = ROOT / "artifacts/phase-experiments"
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with TemporaryDirectory(prefix="settle-b-", dir=root) as b, TemporaryDirectory(prefix="settle-c-", dir=root) as c:
            folders = {"baseline": Path(b), "candidate": Path(c)}
            config_digest, actor = digest({"test": "dual-ledger-crash-boundary"}), "lab:r6-original-settlement-test"
            phase = {"run_id": str(uuid4()), "actor_ref": actor,
                     "experiment_dsn_file": str(private_file(c, "experiment.dsn", dsn))}
            binding = {"run_id": phase["run_id"], "plan_binding_digest": "a" * 64, "qa_binding_digest": "b" * 64,
                       "executor_digest": "c" * 64, "execution_config_digest": config_digest}
            store = ExecutionPermits(dsn)
            ledgers = {}
            for side, candidate_sha in (("baseline", "d" * 40), ("candidate", "e" * 40)):
                phase[side + "_sha"] = candidate_sha
                phase[side] = {"directory": str(folders[side])}
                candidate = {"sut_commit": candidate_sha}
                basis = {"experiment_id": folders[side].name, "candidate": candidate}
                binding[side] = {"experiment_id": folders[side].name, "candidate_sha": candidate_sha,
                                 "deployment_binding_digest": digest(basis), "model_call_cap": 3}
                ledger = ExperimentLedger(dsn, folders[side] / "execution-evidence", schema="independent_phase_ledger")
                ledger.register_experiment(folders[side].name, candidate=candidate, configuration=basis, inputs={"synthetic": True})
                ledgers[side] = ledger
            permit = store.admit(binding, actor_ref=actor, ttl_seconds=60, limits={
                "product_requests": 4, "source_steps": 0, "observations": 0, "reconciliation": 1, "qa_checks": 2})["id"]

            def begin(key, request):
                action = store.reserve(permit, binding["candidate"]["experiment_id"], key, pool="product_requests",
                                       descriptor={"kind": "PRODUCT_REQUEST", "effect": "WRITE", "request_digest": digest(request),
                                                   "basis_digest": binding["candidate"]["deployment_binding_digest"]})
                store.begin_dispatch(permit, action["id"])
                store.record_outcome(permit, action["id"], status="UNKNOWN", receipt={"source": "test interruption"})
                return action["id"]

            key = "post_claim_usage.reevaluate"
            request = {"body": {"operation_key": "synthetic-reevaluate"}}
            recoverable = begin(key, request)
            uncertain = begin("late_usage.submit", {"body": {"operation_key": "synthetic-submit"}})
            calls = []

            def observed(_):
                calls.append(key)
                return {"status": 202, "response": {"job_id": "synthetic-already-committed"}}

            ledgers["candidate"].execute(folders["candidate"].name, key, kind="PRODUCT_REQUEST", effect="WRITE",
                                         request=request, callback=observed)
            store.revoke(permit, actor_ref=actor)
            before = store.snapshot(permit)
            original = read_snapshot(dsn, folders["candidate"].name)

            def verify_plan(value, *, historical):
                self.assertEqual(value, binding)
                self.assertTrue(historical)

            controller = SimpleNamespace(phase=phase, store=store, config_digest=config_digest, verified_plan=verify_plan)
            self.assertEqual(settle_action(controller, permit, uncertain)["status"], "ORIGINAL_RESULT_UNCONFIRMED")
            ref = Path(original["operations"][0]["evidence_refs"][-1]["path"])
            raw = ref.read_bytes()
            ref.write_text("test tampering")
            try:
                with self.assertRaisesRegex(EvidenceError, "PHASE_SETTLEMENT_EVIDENCE_CHANGED"):
                    settle_action(controller, permit, recoverable)
            finally:
                ref.write_bytes(raw)
            self.assertEqual(store.snapshot(permit), before)
            self.assertEqual(settle_action(controller, permit, recoverable)["status"], "ORIGINAL_PHASE_ACTION_SETTLED")
            self.assertEqual(settle_action(controller, permit, recoverable)["status"], "ORIGINAL_PHASE_ACTION_SETTLED")
            after = store.snapshot(permit)
            actions = {item["id"]: item for item in after["actions"]}
            self.assertEqual(actions[recoverable]["unknown_receipt"], {"source": "test interruption"})
            self.assertEqual(actions[recoverable]["status"], "COMPLETED")
            self.assertEqual(actions[uncertain]["status"], "UNKNOWN")
            self.assertEqual(after["permit"], before["permit"])
            self.assertEqual(len(after["events"]), len(before["events"]) + 1)
            self.assertEqual(calls, [key])
            self.assertEqual(read_snapshot(dsn, folders["candidate"].name)["ledger_cut"], original["ledger_cut"])
