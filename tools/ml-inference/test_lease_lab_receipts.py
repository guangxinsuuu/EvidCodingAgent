"""只针对真实许可账本上的 ML 阶段与对账回归。"""
from pathlib import Path
import os
import tempfile
import unittest
from uuid import uuid4

from lease_lab_assets import digest, private_create, read_private
from lease_lab_receipts import LeaseLabDispatch
from execution_permits import ExecutionPermits, PermitError


@unittest.skipUnless(os.environ.get("EGAP_PHASE_PERMITS_TEST_DSN_FILE"), "requires local permit test database")
class LeaseLabReceiptTests(unittest.TestCase):
    def setUp(self):
        dsn = read_private(Path(os.environ["EGAP_PHASE_PERMITS_TEST_DSN_FILE"]), limit=16384).decode().strip()
        self.store = ExecutionPermits(dsn, schema="phase_review_permits_test_" + uuid4().hex[:12])
        self.addCleanup(self.cleanup_schema)
        binding = {"run_id": str(uuid4()), "plan_binding_digest": "a" * 64, "qa_profile": "ml-lease-v1",
                   "qa_binding_digest": "b" * 64, "execution_config_digest": "c" * 64, "executor_digest": "d" * 64,
                   **{side: {"experiment_id": "fixture_" + side, "candidate_sha": char * 40,
                             "deployment_binding_digest": char * 64, "model_call_cap": 2}
                      for side, char in (("baseline", "e"), ("candidate", "f"))}}
        self.permit = self.store.admit(binding, actor_ref="lab:test", ttl_seconds=30,
                                      limits={"qa_checks": 2, "product_requests": 2, "observations": 1,
                                              "reconciliation": 1, "source_steps": 1})
        self.scope = "fixture_candidate"
        self.basis = "f" * 64

    def cleanup_schema(self):
        with self.store.connect() as conn:
            conn.execute(self.store.q("DROP SCHEMA {s} CASCADE"))

    def test_reconcile_sealed_original_after_driver_exit(self):
        """已写原件、未更新 PostgreSQL 的窗口，可对账而不会再次触发 POST。"""
        permit_id = self.permit["id"]
        key = "ml.submit.original"
        params = {"gateway": "fixed-container"}
        action = self.store.reserve(permit_id, self.scope, key, pool="product_requests",
            descriptor={"method": "POST", "basis_digest": self.basis, "input_digest": digest(params)})
        self.store.begin_dispatch(permit_id, action["id"])
        receipt = {"job_id": "1" * 32, "status": "queued", "http_status": 202}
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory).resolve()
            private_create(folder / (key + ".private.json"), {
                "permit_id": str(permit_id), "action_id": str(action["id"]), "experiment_id": self.scope,
                "operation_key": key, "descriptor_digest": action["descriptor_digest"], "result": receipt})
            dispatch = LeaseLabDispatch(self.store, permit_id, self.scope, folder,
                                        lambda: self.fail("replay must not acquire new execution authority"), self.basis)
            for _ in range(2):
                self.assertEqual(dispatch.step(key, params, lambda: self.fail("unexpected second POST")), receipt)
        projection = self.store.snapshot(permit_id)
        self.assertEqual(projection["permit"]["used"]["product_requests"], 1)
        self.assertEqual(projection["permit"]["used"]["reconciliation"], 1)
        self.assertEqual(self.store.action(permit_id, self.scope, key)["status"], "COMPLETED")

    def test_ml_qa_budget_requires_ml_observation(self):
        pid = self.permit["id"]
        descriptor = {"kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER",
                      "input_digest": "1" * 64, "attempt_id": "2" * 32, "qa_binding_digest": "b" * 64}
        with self.assertRaisesRegex(PermitError, "PERMIT_QA_PHASES_INCOMPLETE"):
            self.store.reserve(pid, self.scope, "verify.qa", pool="qa_checks", descriptor=descriptor)
        observed = self.store.reserve(pid, self.scope, "ml.observe.pair", pool="observations", descriptor={"method": "GET"})
        self.store.begin_dispatch(pid, observed["id"])
        self.store.record_outcome(pid, observed["id"], status="COMPLETED", receipt={"source_digest": "3" * 64})
        self.store.revoke(pid, actor_ref="lab:test")
        qa = self.store.reserve(pid, self.scope, "verify.qa", pool="qa_checks", descriptor=descriptor)
        self.store.begin_dispatch(pid, qa["id"])
        self.assertEqual(qa["purpose"], "VERIFY")
