"""真实 PostgreSQL 的许可并发/撤销/恢复；不调用模型或写业务系统。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from copy import deepcopy
import os
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from execution_permits import ExecutionPermits, PermitError
from phase_evidence import read_private, digest

DSN_FILE = os.environ.get("EGAP_PHASE_PERMITS_TEST_DSN_FILE")


@unittest.skipUnless(DSN_FILE, "dedicated private PostgreSQL test connection required")
class PermitPostgresTests(unittest.TestCase):
    def setUp(self):
        self.dsn = read_private(Path(DSN_FILE)).decode().strip()
        self.schema = "phase_review_permits_test_" + uuid4().hex[:12]
        self.store = ExecutionPermits(self.dsn, schema=self.schema)
        self.binding = {"run_id": str(uuid4()), "plan_binding_digest": "a" * 64, "qa_binding_digest": "b" * 64, "executor_digest": "e" * 64, "execution_config_digest": "f" * 64,
            **{side: {"experiment_id": "fixture_" + side, "candidate_sha": char * 40,
                      "deployment_binding_digest": char * 64, "model_call_cap": 4}
               for side, char in (("baseline", "c"), ("candidate", "d"))}}
        self.limits = {"product_requests": 1, "source_steps": 1, "observations": 2, "reconciliation": 1, "qa_checks": 2}
        self.permit = self.store.admit(self.binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)
        self.id = self.permit["id"]

    def tearDown(self):
        # 仅清理本测试创建且带随机后缀的专有 schema；不触碰业务或 Runtime 表。
        with self.store.connect() as conn:
            conn.execute(self.store.q("DROP SCHEMA {s} CASCADE"))

    def reserve(self, key="submit", **kwargs):
        return self.store.reserve(self.id, "fixture_candidate", key,
                                  descriptor={"kind": "PRODUCT_REQUEST", "identity": key},
                                  pool="product_requests", **kwargs)

    def test_concurrent_reservations_cannot_overspend_or_borrow_other_pools(self):
        def attempt(key):
            try:
                return self.reserve(key)["status"]
            except PermitError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, ("one", "two")))
        self.assertCountEqual(results, ["RESERVED", "PERMIT_BUDGET_EXHAUSTED"])
        state = self.store.snapshot(self.id)
        self.assertEqual(state["permit"]["used"]["product_requests"], 1)
        self.assertEqual(state["permit"]["used"]["reconciliation"], 0)
        with self.assertRaisesRegex(PermitError, "POOL_NOT_BORROWABLE"):
            self.store.reserve(self.id, "fixture_candidate", "borrow", descriptor={"kind": "READ"}, pool="reconciliation")

    def test_revocation_after_reservation_blocks_dispatch_without_refunding(self):
        action = self.reserve()
        self.store.revoke(self.id, actor_ref="lab:test")
        with self.assertRaisesRegex(PermitError, "NOT_DISPATCHABLE"):
            self.store.begin_dispatch(self.id, action["id"])
        with self.assertRaisesRegex(PermitError, "MUST_BE_READ_ONLY"):
            self.store.reserve(self.id, "fixture_candidate", "not_a_read", descriptor={"method": "POST"},
                               pool="reconciliation", reconcile_target=action["id"])
        state = self.store.snapshot(self.id)
        self.assertEqual(state["actions"][0]["status"], "CANCELLED")
        self.assertEqual(state["permit"]["used"]["product_requests"], 1)
        with self.assertRaisesRegex(PermitError, "NOT_ACTIVE"):
            self.reserve("another")

    def test_expiry_at_dispatch_commits_cancellation_before_raising(self):
        action = self.reserve()
        with self.store.connect() as conn:
            conn.execute(self.store.q("UPDATE {s}.permits SET expires_at=now()-interval '1 second' WHERE id=%s"), (self.id,))
        with self.assertRaisesRegex(PermitError, "REVOKED_BEFORE_DISPATCH"):
            self.store.begin_dispatch(self.id, action["id"])
        self.assertEqual(self.store.snapshot(self.id)["actions"][0]["status"], "CANCELLED")

    def test_inflight_revocation_keeps_bounded_reconciliation_and_original_unknown(self):
        action = self.reserve()
        self.store.begin_dispatch(self.id, action["id"])
        unknown = {"error_code": "TIMEOUT", "original_operation": "submit"}
        self.store.record_outcome(self.id, action["id"], status="UNKNOWN", receipt=unknown)
        self.store.revoke(self.id, actor_ref="lab:test")
        with self.assertRaisesRegex(PermitError, "NOT_DISPATCHABLE"):
            self.store.begin_dispatch(self.id, action["id"])
        observer = self.store.reserve(self.id, "fixture_candidate", "observe_original",
            descriptor={"method": "GET", "original": str(action["id"])}, pool="reconciliation", reconcile_target=str(action["id"]))
        self.store.begin_dispatch(self.id, observer["id"])
        self.store.record_outcome(self.id, observer["id"], status="COMPLETED", receipt={"observed": "APPLIED"})
        with self.assertRaisesRegex(PermitError, "BUDGET_EXHAUSTED"):
            self.store.reserve(self.id, "fixture_candidate", "second_observation", descriptor={"method": "GET"},
                               pool="reconciliation", reconcile_target=action["id"])
        completed = self.store.record_outcome(self.id, action["id"], status="COMPLETED", receipt={"observed": "APPLIED"})
        self.assertEqual(completed["unknown_receipt"], unknown)
        state = self.store.snapshot(self.id)
        self.assertEqual(state["permit"]["status"], "REVOKED")
        self.assertEqual(len([e for e in state["events"] if e["kind"] == "UNKNOWN"]), 1)

    def test_restart_replays_reservation_but_never_reenters_dispatched_action(self):
        action = self.reserve()
        resumed = ExecutionPermits(self.dsn, schema=self.schema)
        replay = resumed.reserve(self.id, "fixture_candidate", "submit", descriptor=action["descriptor"], pool="product_requests")
        self.assertEqual(replay["id"], action["id"])
        resumed.begin_dispatch(self.id, action["id"])
        with self.assertRaisesRegex(PermitError, "NOT_DISPATCHABLE"):
            self.store.begin_dispatch(self.id, action["id"])
        with self.assertRaisesRegex(PermitError, "IDENTITY_CONFLICT"):
            resumed.reserve(self.id, "fixture_candidate", "submit", descriptor={"kind": "DIFFERENT"}, pool="product_requests")
        self.assertEqual(resumed.snapshot(self.id)["permit"]["used"]["product_requests"], 1)

    def test_admission_replay_never_extends_ttl_and_experiment_cannot_be_reassigned(self):
        again = self.store.admit(self.binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=14400)
        self.assertEqual(again["id"], self.id)
        self.assertEqual(again["expires_at"], self.permit["expires_at"])
        different = deepcopy(self.binding)
        different["plan_binding_digest"] = "f" * 64
        with self.assertRaisesRegex(PermitError, "EXPERIMENT_ALREADY_ASSIGNED"):
            self.store.admit(different, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)
        self.store.revoke(self.id, actor_ref="lab:test")
        self.assertEqual(self.store.admit(self.binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)["status"], "REVOKED")

    def replay_trial(self):
        """只替换业务端口。两层事务与回执写盘均使用实际 PostgreSQL。"""
        from psycopg import sql
        from experiment_ledger import ExperimentLedger
        from saas_r6_guarded_replay import GuardedPostReplay

        directory = tempfile.TemporaryDirectory(prefix="r6-guarded-replay-")
        self.addCleanup(directory.cleanup)
        schema = "guarded_replay_test_" + uuid4().hex[:12]
        ledger = ExperimentLedger(self.dsn, Path(directory.name), schema=schema)

        def remove_schema():
            with self.store.connect() as conn:
                conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))

        self.addCleanup(remove_schema)
        phase = SimpleNamespace(ledger=ledger, experiment="fixture_candidate", args=object(), check_basis=Mock(),
                                basis={"candidate": {"sut_commit": "d" * 40}}, permits=self.store, permit_id=self.id)
        return GuardedPostReplay(phase, "1" * 64)

    def test_guarded_post_replay_reuses_original_receipt_after_revocation(self):
        from experiment_ledger import LedgerError

        trial = self.replay_trial()
        subject = {"original_request_sha256": "2" * 64, "j1": "fixture-job-1"}

        def send(dispatch):
            receipt = {"status": 202, "response": {"reused": True, "job_id": "fixture-job-1"}}
            dispatch.record_sent(receipt)
            return receipt

        callback = Mock(side_effect=send)
        stage = "late_usage.retry_after_reevaluation"
        with patch("saas_r6_guarded_replay.bind_candidate"):
            first = trial.step(stage, "REPLAY_ORIGINAL_REQUEST", "WRITE", subject, callback)
            self.store.revoke(self.id, actor_ref="lab:test")
            self.assertEqual(trial.step(stage, "REPLAY_ORIGINAL_REQUEST", "WRITE", subject, callback), first)
            with self.assertRaisesRegex(LedgerError, "FAILED_NOT_SENT"):
                trial.step("post_claim_usage.retry_after_reevaluation", "REPLAY_ORIGINAL_REQUEST", "WRITE", subject, callback)
        callback.assert_called_once()
        action = self.store.action(self.id, "fixture_candidate", "post-replay." + stage)
        original = trial.ledger.get_operation(trial.identity, stage)
        self.assertEqual(action["receipt"]["phase_operation_id"], original["operation_id"])
        self.assertEqual(action["receipt"]["result_digest"], digest(first))
        self.assertEqual(self.store.snapshot(self.id)["permit"]["used"]["product_requests"], 1)

    def test_guarded_post_replay_unknown_never_dispatches_a_second_time(self):
        from experiment_ledger import OperationUnknown

        trial = self.replay_trial()
        stage = "late_usage.retry_after_reevaluation"
        subject = {"original_request_sha256": "3" * 64}
        callback = Mock(side_effect=TimeoutError)
        with patch("saas_r6_guarded_replay.bind_candidate"):
            for _ in range(2):
                with self.assertRaisesRegex(OperationUnknown, "RECONCILE_REQUIRED"):
                    trial.step(stage, "REPLAY_ORIGINAL_REQUEST", "WRITE", subject, callback)
            with self.assertRaisesRegex(PermitError, "STEP_UNKNOWN"):
                trial.step(stage, "REPLAY_ORIGINAL_REQUEST", "READ", subject, callback)
        callback.assert_called_once()
        action = self.store.action(self.id, "fixture_candidate", "post-replay." + stage)
        self.assertEqual(action["status"], "UNKNOWN")
        self.assertEqual(action["unknown_receipt"]["trial_id"], trial.identity)
        self.assertEqual(trial.ledger.get_operation(trial.identity, stage)["dispatch_count"], 1)
        self.assertEqual(self.store.snapshot(self.id)["permit"]["used"]["product_requests"], 1)

    def test_settle_replay_after_original_http_receipt_without_resending(self):
        """真实双账本在结果已落盘、许可未结算处中断。只给回读端口替换测试 schema。"""
        from psycopg import sql
        from experiment_ledger import ExperimentLedger
        from saas_r6_guarded_replay import GuardedPostReplay
        from saas_r6_post_reevaluation_originals import ReplayLedgerReader
        from saas_r6_replay_settlement import replay_original, settle_replay_action

        native_schema = "r6_settlement_test_" + uuid4().hex[:12]
        with tempfile.TemporaryDirectory(prefix="r6-settlement-") as folder:
            directory = Path(folder).resolve() / "capture_candidate"
            writer = ExperimentLedger(self.dsn, directory / "execution-evidence", schema=native_schema)
            try:
                basis = {"experiment_id": directory.name, "candidate": {"sut_commit": "d" * 40}}
                writer.register_experiment(directory.name, candidate=basis["candidate"], configuration=basis, inputs={})
                binding = deepcopy(self.binding)
                binding["run_id"] = str(uuid4())
                binding["baseline"]["experiment_id"] = "capture_baseline"
                binding["candidate"].update(experiment_id=directory.name, deployment_binding_digest=digest(basis))
                permit = self.store.admit(binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)["id"]
                phase = SimpleNamespace(ledger=writer, experiment=directory.name, args=object(), check_basis=Mock(),
                                        basis=basis, permits=self.store, permit_id=permit)
                trial = GuardedPostReplay(phase, "1" * 64)
                stage = "late_usage.retry_after_reevaluation"
                receipt = {"status": 202, "response": {"job_id": "old-job", "reused": True}}

                def send(operation):
                    operation.record_sent(receipt, http_status=202)
                    return receipt

                native = Mock(side_effect=send)
                with patch("saas_r6_guarded_replay.bind_candidate"), patch.object(self.store, "record_outcome", side_effect=TimeoutError):
                    with self.assertRaises(TimeoutError):
                        trial.step(stage, "REPLAY_ORIGINAL_REQUEST", "WRITE", {"request": "original-key"}, native)
                original = writer.get_operation(trial.identity, stage)
                action = self.store.action(permit, directory.name, "post-replay." + stage)
                self.assertEqual((action["status"], original["status"]), ("DISPATCHED", "COMPLETED"))
                self.store.record_outcome(permit, action["id"], status="UNKNOWN", receipt={"cause": "unconfirmed settlement"})
                self.store.revoke(permit, actor_ref="lab:test")

                reader_file = Path(folder).resolve() / "observer.private"
                reader_file.write_text(self.dsn)
                reader_file.chmod(0o600)
                reader = ReplayLedgerReader.__new__(ReplayLedgerReader)
                reader.directory = directory
                reader.experiments = {name: writer.get_experiment(name) for name in (directory.name, trial.identity)}
                reader.operations = {(trial.identity, stage): {**original, "status": "UNKNOWN"}}
                controller = SimpleNamespace(store=self.store, extension_digest="1" * 64, experiment_file=Path("/private/writer"),
                    scoped_permit=lambda ref: self.store.snapshot(ref)["permit"],
                    current_plan=lambda: {"binding_digest": binding["plan_binding_digest"]},
                    phase={"run_id":binding["run_id"], "candidate_sha":"d" * 40, "actor_ref":"lab:test",
                           "candidate":{"directory":str(directory)}})
                with patch("saas_r6_replay_settlement.experiment_locks", return_value=nullcontext()), \
                     patch("saas_r6_replay_settlement.PhasePermitReader") as observer, \
                     patch("saas_r6_replay_settlement.ReplayLedgerReader", return_value=reader):
                    observer.return_value.snapshot.side_effect = self.store.snapshot
                    unknown = settle_replay_action(controller, permit, action["id"], reader_file)
                    self.assertEqual(unknown["status"], "ORIGINAL_R6_REPLAY_RESULT_UNCONFIRMED")
                    reader.operations[(trial.identity, stage)] = original
                    changed = {**action, "descriptor": {**action["descriptor"], "request_digest": "0" * 64}}
                    with self.assertRaisesRegex(PermitError, "R6_REPLAY_SETTLEMENT_ORIGINAL_REQUEST_CHANGED"):
                        replay_original(reader, binding["candidate"], changed, "1" * 64)
                    first = settle_replay_action(controller, permit, action["id"], reader_file)
                    again = settle_replay_action(controller, permit, action["id"], reader_file)
                self.assertEqual(first, again)
                self.assertEqual(first["status"], "ORIGINAL_R6_REPLAY_ACTION_SETTLED")
                settled = self.store.action(permit, directory.name, "post-replay." + stage)
                self.assertEqual(settled["receipt"]["phase_operation_id"], original["operation_id"])
                self.assertEqual(settled["receipt"]["result_digest"], digest(receipt))
                self.assertEqual(settled["unknown_receipt"], {"cause": "unconfirmed settlement"})
                self.assertEqual(self.store.snapshot(permit)["permit"]["used"]["product_requests"], 1)
                native.assert_called_once()
            finally:
                with self.store.connect() as conn:
                    conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(native_schema)))

    def test_github_recheck_cannot_replace_pair_or_refill_budget_for_same_candidate_run(self):
        from github_r6_repair_recheck import GitHubRepairRecheckPermits

        # 两个请求都持有合法的新对象。同一张 C1 票仍只允许一个配对，重放继承原有效期。
        store = GitHubRepairRecheckPermits(self.dsn, schema=self.schema)
        left = deepcopy(self.binding)
        left["run_id"] = str(uuid4())
        left["baseline"]["experiment_id"] = "left_b"
        left["candidate"]["experiment_id"] = "left_c"
        right = deepcopy(left)
        right["baseline"]["experiment_id"] = "right_b"
        right["candidate"]["experiment_id"] = "right_c"

        def admit(binding):
            try:
                permit = store.admit(binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)
                return binding, permit
            except PermitError as error:
                return binding, error.code

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(admit, (left, right)))
        self.assertEqual([value for _, value in outcomes if isinstance(value, str)], ["GITHUB_R6_RECHECK_RUN_ALREADY_BOUND"])
        [(winner, permit)] = [(binding, value) for binding, value in outcomes if isinstance(value, dict)]
        replay = store.admit(winner, actor_ref="lab:test", limits=self.limits, ttl_seconds=900)
        self.assertEqual((replay["id"], replay["expires_at"]), (permit["id"], permit["expires_at"]))

    def test_terminal_receipt_immutable_and_cross_scope_reconciliation_rejected(self):
        action = self.reserve()
        self.store.begin_dispatch(self.id, action["id"])
        with self.assertRaisesRegex(PermitError, "TARGET_INVALID"):
            self.store.reserve(self.id, "fixture_baseline", "other_scope", descriptor={"method": "GET"},
                               pool="reconciliation", reconcile_target=action["id"])
        self.store.record_outcome(self.id, action["id"], status="COMPLETED", receipt={"digest": "a"})
        self.store.record_outcome(self.id, action["id"], status="COMPLETED", receipt={"digest": "a"})
        with self.assertRaisesRegex(PermitError, "RECEIPT_CONFLICT"):
            self.store.record_outcome(self.id, action["id"], status="UNKNOWN", receipt={"error_code": "LATE_TIMEOUT"})
        with self.assertRaisesRegex(PermitError, "RESERVATION_INVALID"):
            self.reserve("negative", units=-1)

    def test_qa_pool_survives_stop_but_cannot_run_before_complete_original_phases(self):
        descriptor = {"kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER", "input_digest": "1" * 64,
                      "qa_binding_digest": self.binding["qa_binding_digest"], "attempt_id": uuid4().hex}
        with self.assertRaisesRegex(PermitError, "PHASES_INCOMPLETE"):
            self.store.reserve(self.id, "fixture_candidate", "verify.qa", pool="qa_checks", descriptor=descriptor)
        for label in ("late_usage", "post_claim_usage"):
            action = self.store.reserve(self.id, "fixture_candidate", label + ".observe.old", pool="observations",
                                        descriptor={"kind": "READ_OLD_SNAPSHOT", "effect": "READ"})
            self.store.begin_dispatch(self.id, action["id"])
            self.store.record_outcome(self.id, action["id"], status="COMPLETED", receipt={"original": label})
        self.store.revoke(self.id, actor_ref="lab:test")
        qa = self.store.reserve(self.id, "fixture_candidate", "verify.qa", pool="qa_checks", descriptor=descriptor)
        self.assertEqual(qa["purpose"], "VERIFY")
        self.store.begin_dispatch(self.id, qa["id"])
        self.store.record_outcome(self.id, qa["id"], status="COMPLETED", receipt={"scoped_result": "FAIL"})
        self.assertEqual(self.store.snapshot(self.id)["permit"]["used"]["qa_checks"], 1)
        with self.assertRaisesRegex(PermitError, "QA_DESCRIPTOR_INVALID"):
            self.store.reserve(self.id, "fixture_candidate", "second-check", pool="qa_checks", descriptor=descriptor)
        with self.assertRaisesRegex(PermitError, "QA_DESCRIPTOR_INVALID"):
            self.store.reserve(self.id, "fixture_candidate", "verify.qa", pool="qa_checks", descriptor={"method": "POST"})

    def test_missing_qa_reserve_is_rejected_and_original_binding_lookup_is_readonly(self):
        changed = deepcopy(self.binding); changed["run_id"] = str(uuid4())
        with self.assertRaisesRegex(PermitError, "LIMITS_INVALID"):
            self.store.admit(changed, actor_ref="lab:test", limits={**self.limits, "qa_checks": 1}, ttl_seconds=300)
        self.assertEqual(self.store.find_binding(self.binding)["id"], self.id)
        self.assertIsNone(self.store.find_binding(changed))

    def guarded(self):
        """真实两个 PG 账本 + 合成业务 callback；不声称完成真实产品实验。"""
        from guarded_phase import GuardedPhaseExecution, executor_digest
        from experiment_ledger import ExperimentLedger
        from psycopg import sql

        basis = {"candidate": {"sut_commit": "d" * 40}, "model": {"max_calls": 4}}
        binding = deepcopy(self.binding)
        binding.update(run_id=str(uuid4()), executor_digest=executor_digest())
        for side in ("baseline", "candidate"):
            binding[side]["experiment_id"] = "guard_" + side
        binding["candidate"]["deployment_binding_digest"] = digest(basis)
        permit = self.store.admit(binding, actor_ref="lab:test", limits=self.limits, ttl_seconds=300)
        folder = tempfile.TemporaryDirectory(prefix="evid-permit-test-")
        self.addCleanup(folder.cleanup)
        schema = "phase_guard_test_" + uuid4().hex[:12]
        ledger = ExperimentLedger(self.dsn, Path(folder.name) / "evidence", schema=schema)

        def cleanup_schema():
            with self.store.connect() as conn:
                conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
        self.addCleanup(cleanup_schema)
        ledger.register_experiment("guard_candidate", candidate=basis["candidate"], configuration=basis, inputs={"scope": "PROTOCOL_ONLY"})
        execution = GuardedPhaseExecution.__new__(GuardedPhaseExecution)
        execution.permits, execution.permit_id, execution.side = self.store, permit["id"], "candidate"
        execution.permit_binding, execution.basis = binding, basis
        execution.fresh_authority = Mock(return_value=binding["plan_binding_digest"])
        execution.args, execution.experiment, execution.ledger, execution.replayed = object(), "guard_candidate", ledger, []
        execution.observe_first_submit = Mock(return_value={"snapshot_present": False})
        return execution

    def test_guarded_callback_revocation_between_reserve_and_dispatch_is_known_not_sent(self):
        from experiment_ledger import LedgerError
        execution = self.guarded()
        real_reserve = self.store.reserve

        def revoke_after_reserve(*args, **kwargs):
            action = real_reserve(*args, **kwargs)
            self.store.revoke(execution.permit_id, actor_ref="lab:test")
            return action

        callback = Mock(return_value={"submitted": True})
        with patch("phase_runtime.bind_candidate"), patch.object(self.store, "reserve", side_effect=revoke_after_reserve):
            with self.assertRaisesRegex(LedgerError, "FAILED_NOT_SENT"):
                execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback)
        callback.assert_not_called()
        self.assertEqual(execution.ledger.get_operation(execution.experiment, "late_usage.submit")["status"], "FAILED")
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "CANCELLED")

    def test_guarded_child_committed_before_parent_receipt_recovers_without_second_callback(self):
        execution = self.guarded()
        callback = Mock(return_value={"accepted": "same-job"})
        with patch("phase_runtime.bind_candidate"), patch.object(self.store, "record_outcome", side_effect=PermitError("SIMULATED_AFTER_CHILD_COMMIT")):
            with self.assertRaisesRegex(PermitError, "SIMULATED_AFTER_CHILD_COMMIT"):
                execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback)
        child = execution.ledger.get_operation(execution.experiment, "late_usage.submit")
        self.assertEqual(child["status"], "COMPLETED")
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "DISPATCHED")
        self.store.revoke(execution.permit_id, actor_ref="lab:test")
        with patch("phase_runtime.bind_candidate"):
            result = execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback)
        self.assertEqual(result, {"accepted": "same-job"})
        self.assertEqual(callback.call_count, 1)
        execution.observe_first_submit.assert_called_once()
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "COMPLETED")
        self.assertEqual(execution.ledger.get_operation(execution.experiment, "late_usage.submit")["dispatch_count"], 1)

    def test_existing_first_submit_snapshot_records_no_product_dispatch(self):
        from experiment_ledger import LedgerError
        execution = self.guarded()
        execution.observe_first_submit.return_value = {"snapshot_present": True}
        callback = Mock()
        with patch("phase_runtime.bind_candidate"):
            with self.assertRaisesRegex(LedgerError, "FAILED_NOT_SENT"):
                execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"case": "late_usage"}, callback)
        callback.assert_not_called()
        operation = execution.ledger.get_operation(execution.experiment, "late_usage.submit")
        self.assertEqual(operation["last_error"]["code"], "GUARDED_PHASE_FIRST_SUBMIT_SNAPSHOT_EXISTS")
        self.assertTrue(any(ref["label"] == "first_submit_prerequisite" for ref in operation["evidence_refs"]))
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"], [])

    def test_guarded_unknown_and_changed_basis_never_resend_business(self):
        from experiment_ledger import OperationUnknown
        execution = self.guarded()
        callback = Mock(side_effect=TimeoutError())
        with patch("phase_runtime.bind_candidate"):
            for _ in range(2):
                with self.assertRaises(OperationUnknown):
                    execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback)
        self.assertEqual(callback.call_count, 1)
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "UNKNOWN")
        execution.fresh_authority.return_value = "f" * 64
        with self.assertRaisesRegex(PermitError, "PLAN_CHANGED"):
            execution.step("late_usage.retry", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback)
        self.assertIsNone(execution.ledger.get_operation(execution.experiment, "late_usage.retry"))

    def test_real_child_exit_after_ledger_commit_recovers_one_durable_effect(self):
        """真的退出新进程，不仅在同一对象上抛异常；效果表属于本测试专有 schema。"""
        execution = self.guarded()
        config = {"dsn": self.dsn, "permit_schema": self.schema, "ledger_schema": execution.ledger.schema,
                  "permit_id": str(execution.permit_id), "binding": execution.permit_binding,
                  "basis": execution.basis, "evidence_dir": str(execution.ledger.evidence_dir)}
        path = execution.ledger.evidence_dir.parent / "child.private.json"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(config, stream)
        with execution.ledger._connect() as conn:
            conn.execute(execution.ledger._query("CREATE TABLE {schema}.test_effects (id integer PRIMARY KEY)"))
        code = '''
import json,os,sys
from pathlib import Path
from unittest.mock import patch
from guarded_phase import GuardedPhaseExecution
from execution_permits import ExecutionPermits
from experiment_ledger import ExperimentLedger
c=json.loads(Path(sys.argv[1]).read_text())
e=GuardedPhaseExecution.__new__(GuardedPhaseExecution)
e.permits=ExecutionPermits(c['dsn'],schema=c['permit_schema']);e.permit_id=c['permit_id'];e.side='candidate'
e.permit_binding=c['binding'];e.basis=c['basis'];e.fresh_authority=lambda:c['binding']['plan_binding_digest']
e.args=object();e.experiment='guard_candidate';e.replayed=[]
e.observe_first_submit=lambda *args:{'snapshot_present':False}
e.ledger=ExperimentLedger(c['dsn'],Path(c['evidence_dir']),schema=c['ledger_schema'])
def effect(dispatch):
    with e.ledger._connect() as conn:
        conn.execute(e.ledger._query('INSERT INTO {schema}.test_effects(id) VALUES(1)'))
    return {'accepted':'original'}
e.permits.record_outcome=lambda *a,**k:os._exit(75)
with patch('phase_runtime.bind_candidate'):
    e.step('late_usage.submit','PRODUCT_REQUEST','WRITE',{'id':'fixed'},effect)
'''
        env = dict(os.environ, PYTHONPATH=str(Path(__file__).parent.resolve()))
        process = subprocess.run([sys.executable, "-c", code, str(path)], env=env, capture_output=True, timeout=30)
        self.assertEqual(process.returncode, 75, process.stderr.decode()[-2000:])
        self.assertEqual(execution.ledger.get_operation(execution.experiment, "late_usage.submit")["status"], "COMPLETED")
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "DISPATCHED")
        callback = Mock(side_effect=AssertionError("must not execute the effect twice"))
        with patch("phase_runtime.bind_candidate"):
            self.assertEqual(execution.step("late_usage.submit", "PRODUCT_REQUEST", "WRITE", {"id": "fixed"}, callback), {"accepted": "original"})
        callback.assert_not_called()
        with execution.ledger._connect() as conn:
            self.assertEqual(conn.execute(execution.ledger._query("SELECT count(*) AS n FROM {schema}.test_effects")).fetchone()["n"], 1)
        self.assertEqual(self.store.snapshot(execution.permit_id)["actions"][0]["status"], "COMPLETED")


if __name__ == "__main__":
    unittest.main()
