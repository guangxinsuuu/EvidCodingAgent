"""SaaS 回流观察角色：协议校准与真实 PostgreSQL 最小权限校验。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from execution_permits import ExecutionPermits
from phase_evidence import EvidenceError
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import ROOT, SIDE_KEYS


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
