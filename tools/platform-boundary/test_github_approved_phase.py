"""验证 GitHub 审批、真实部署身份和派发账本的关联。"""
from contextlib import nullcontext
from copy import deepcopy
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, skipUnless
from unittest.mock import Mock, patch
from uuid import uuid4

import github_approved_phase as controller
import phase_action_settlement as recovery
from execution_permits import PermitError, sql
from experiment_ledger import ExperimentLedger
from phase_evidence import EvidenceError, digest
from test_phase_review import fixture


REPOSITORY = "https://github.com/example/evid-support.git"


def installation_fixture(folder):
    config, draft, sides, qa = fixture()
    plan = draft["binding"]["plan"]
    plan.update(obligation_ref="R6:NEW_FACTS_NEW_ASSESSMENT", observation_field="new_job_created",
                normative_assertion={"authority_scope": "LOCAL_CALIBRATION"})
    comparison = {}
    for side in controller.SIDES:
        coordinate = {"commit": config[side + "_sha"], "tree": ("1" if side == "baseline" else "2") * 40}
        comparison[side] = coordinate
        sides[side]["basis"]["candidate"].update(sut_commit=coordinate["commit"], sut_tree=coordinate["tree"])
        config[side] = {"directory": str(folder / side)}
        (folder / side).mkdir()
        controller.save_private(folder / side / "preparation-manifest.json",
                                {"inputs": {"planned_candidate": {"repository_url": REPOSITORY}}})
    source = {"kind": "GITHUB_PULL_REQUEST", "installation_id": "11", "repository_id": "21", "pull_request": 7}
    draft["binding"].update(source=source, authority="GITHUB_APP_PHASE_PLAN_QA_REVIEW")
    native = {"repository_url": REPOSITORY, "product_id": "evid-support", "plan_basis": {"run_id": config["run_id"],
        "bundle_digest": "9" * 64, "task": {"comparison": comparison, "source": source,
                                             "business_pack": {"pack_id": "saas-support"}}}}
    approved = {"status": "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT", "decision_command_id": str(uuid4()), "review_id": "d" * 64,
                "reviewer_actor_id": "lab:qa", "approval_binding_sha256": "8" * 64, "approval_current_status": "APPROVED_FOR_ADMISSION",
                "draft": {"binding": draft["binding"], "binding_digest": "7" * 64, "native_source": native}}
    entry = controller.GitHubApprovedPhaseInstallation.__new__(controller.GitHubApprovedPhaseInstallation)
    entry.phase, entry.adapter_digest, entry.config_digest = config, "4" * 64, "3" * 64
    entry.archive = folder / "owned-approvals"
    entry.settings = {"expected_draft_digest": "7" * 64}
    return entry, approved, sides, qa


class GitHubNativePhaseTests(TestCase):
    def test_admission_accepts_exact_trees_and_rejects_changed_authority_or_repository(self):
        with TemporaryDirectory() as name:
            folder = Path(name).resolve()
            entry, approved, sides, qa = installation_fixture(folder)
            active = entry._handoff(approved)
            self.assertEqual(entry._pair(active, sides, qa)["plan_binding_digest"], active["binding_digest"])
            wrong_tree = deepcopy(sides)
            wrong_tree["candidate"]["basis"]["candidate"]["sut_tree"] = "0" * 40
            with self.assertRaisesRegex(PermitError, "GITHUB_NATIVE_PHASE_DEPLOYED_GIT_MISMATCH"):
                entry._pair(active, wrong_tree, qa)
            changed = deepcopy(approved)
            changed["draft"]["native_source"]["repository_url"] = "https://github.com/other/evid-support.git"
            with self.assertRaisesRegex(PermitError, "GITHUB_NATIVE_PHASE_DEPLOYED_GIT_MISMATCH"):
                entry._pair(entry._handoff(changed), sides, qa)
            entry.store = Mock()
            entry.store.find_binding.return_value = None
            with (patch.object(controller, "attempt_directory", return_value=folder),
                  patch.object(controller, "experiment_locks", return_value=nullcontext()),
                  patch.object(controller, "qa_identity", return_value=qa),
                  patch.object(controller, "inspect_side", side_effect=lambda _cfg, side, **_opts: sides[side]),
                  patch.object(entry, "current_plan", side_effect=[active, PermitError("PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE")])):
                with self.assertRaisesRegex(PermitError, "PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE"):
                    entry.admit()
            entry.store.admit.assert_not_called()
            self.assertFalse(entry.archive.exists())

    def test_archive_replays_unchanged_bytes_and_preserves_identity_after_revocation(self):
        with TemporaryDirectory() as name:
            entry, approved, sides, qa = installation_fixture(Path(name).resolve())
            active = entry._handoff(approved)
            entry._seal_authority(active)
            original = entry._archive_file(active["binding_digest"])
            entry._seal_authority(active)
            historical = approved | {"status": "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL", "approval_current_status": "REVOKED"}
            binding = entry._pair(active, sides, qa)
            with patch.object(entry, "_read_authority", return_value=historical) as read:
                audit = entry.verified_plan(binding)
                read.assert_called_once_with(original)
            self.assertEqual(audit["binding_digest"], active["binding_digest"])
            self.assertEqual(audit["authority"]["approval_current_status"], "REVOKED")
            wrong = deepcopy(historical)
            wrong["decision_command_id"] = str(uuid4())
            with patch.object(entry, "_read_authority", return_value=wrong):
                with self.assertRaisesRegex(PermitError, "GITHUB_NATIVE_PHASE_ARCHIVE_CONFLICT"):
                    entry.verified_plan(binding)
            with self.assertRaisesRegex(PermitError, "GITHUB_NATIVE_PHASE_ARCHIVE_CONFLICT"):
                entry._seal_authority(active | {"authority": wrong})

    @skipUnless(os.getenv("EGAP_VERIFY_TEST_DATABASE_URL"), "disposable PostgreSQL fixture required")
    def test_revoked_permit_recovers_only_the_original_committed_operation(self):
        dsn = os.environ["EGAP_VERIFY_TEST_DATABASE_URL"]
        with TemporaryDirectory() as name:
            folder = Path(name).resolve()
            entry, approved, sides, qa = installation_fixture(folder)
            suffix = uuid4().hex[:12]
            basis = sides["candidate"]["basis"]
            basis["experiment_id"] = "github_recovery_" + suffix
            directory = folder / basis["experiment_id"]
            Path(entry.phase["candidate"]["directory"]).rename(directory)
            entry.phase["candidate"]["directory"] = str(directory)
            entry.phase["experiment_dsn_file"] = str(folder / "writer.private")
            reader = folder / "observer.private"
            reader.touch(mode=0o600)
            reader.write_text(dsn)
            current = entry._handoff(approved)
            entry.store = controller.GitHubPhasePermits(dsn, Mock(return_value=current),
                                                        schema="phase_review_permits_test_" + suffix)
            binding = entry._pair(current, sides, qa)
            key, kind, effect = "post_claim_usage.reevaluate", "PRODUCT_REQUEST", "WRITE"
            request = {"operation_key": "exact-synthetic-intake"}
            ledger = ExperimentLedger(dsn, directory / "execution-evidence", schema="independent_phase_ledger")
            experiment = basis["experiment_id"]
            ledger.register_experiment(experiment, candidate=basis["candidate"], configuration=basis, inputs={"seed": "lab-only"})
            try:
                store = entry.store
                permit = store.admit(binding, actor_ref=entry.phase["actor_ref"], limits=entry.phase["limits"],
                                     ttl_seconds=entry.phase["ttl_seconds"])["id"]
                action = store.reserve(permit, experiment, key, pool="product_requests", descriptor={
                    "kind": kind, "effect": effect, "request_digest": digest(request), "basis_digest": digest(basis)})
                store.begin_dispatch(permit, action["id"])
                store.revoke(permit, actor_ref=entry.phase["actor_ref"])
                store.read_active_authority.side_effect = AssertionError("恢复不得消费当前执行权")
                history = approved | {"status": "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL", "approval_current_status": "REVOKED"}
                observer = Mock(snapshot=store.snapshot, experiment_snapshot=lambda exp: recovery.read_snapshot(dsn, exp))
                with (patch.object(entry, "_read_authority", return_value=history) as read_authority,
                      patch.object(recovery, "experiment_locks", return_value=nullcontext()),
                      patch.object(recovery, "CompletionReader", return_value=observer)):
                    def settle():
                        return recovery.settle_action(entry, permit, action["id"], reader_dsn_file=reader)

                    self.assertEqual(settle()["status"], "ORIGINAL_RESULT_UNCONFIRMED")
                    self.assertEqual(store.snapshot(permit)["permit"]["used"]["reconciliation"], 0)

                    with self.assertRaisesRegex(EvidenceError, "DISTINCT_READER_REQUIRED"):
                        recovery.settle_action(entry, permit, action["id"], reader_dsn_file=Path(entry.phase["experiment_dsn_file"]))
                    # 试验端已提交的原操作完成，许可端的进程在回执结算前中断。
                    send = Mock(return_value={"status": 202, "job_id": "synthetic-job"})
                    completed = ledger.execute(experiment, key, kind=kind, effect=effect, request=request, callback=send)
                    original = Path(completed["evidence_refs"][0]["path"])
                    raw = original.read_bytes()
                    original.write_bytes(raw + b"\n")
                    with self.assertRaisesRegex(EvidenceError, "EVIDENCE_CHANGED"):
                        settle()
                    original.write_bytes(raw)
                    with patch.object(store, "record_outcome", side_effect=RuntimeError("crash before permit receipt")):
                        with self.assertRaisesRegex(RuntimeError, "crash before permit receipt"):
                            settle()
                    self.assertEqual(settle()["status"], "ORIGINAL_PHASE_ACTION_SETTLED")
                    self.assertEqual(settle()["status"], "ORIGINAL_PHASE_ACTION_SETTLED")
                after = store.snapshot(permit)
                self.assertEqual(after["permit"]["used"]["reconciliation"], 0)
                self.assertEqual(after["permit"]["status"], "REVOKED")
                self.assertEqual(len(after["actions"]), 1)
                self.assertEqual(len([row for row in after["events"] if row["kind"] == "COMPLETED"]), 1)
                self.assertEqual(after["actions"][0]["receipt"]["phase_operation_id"], completed["operation_id"])
                self.assertEqual(after["actions"][0]["status"], "COMPLETED")
                send.assert_called_once()
                archive = entry._archive_file(binding["plan_binding_digest"])
                self.assertTrue(all(call.args == (archive,) for call in read_authority.call_args_list))
            finally:
                with entry.store.connect() as connection:
                    connection.execute("DELETE FROM independent_phase_ledger.operation_events WHERE experiment_id=%s", (experiment,))
                    connection.execute("DELETE FROM independent_phase_ledger.operations WHERE experiment_id=%s", (experiment,))
                    connection.execute("DELETE FROM independent_phase_ledger.experiments WHERE experiment_id=%s", (experiment,))
                    connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(entry.store.schema)))

    @skipUnless(os.getenv("EGAP_VERIFY_TEST_DATABASE_URL"), "disposable PostgreSQL fixture required")
    def test_authority_change_between_reserve_and_dispatch_cannot_send_an_action(self):
        with TemporaryDirectory() as name:
            entry, approved, sides, qa = installation_fixture(Path(name).resolve())
            current = entry._handoff(approved)
            authoritative = Mock(return_value=current)
            schema = "phase_review_permits_test_" + uuid4().hex[:12]
            store = controller.GitHubPhasePermits(os.environ["EGAP_VERIFY_TEST_DATABASE_URL"], authoritative, schema=schema)
            try:
                binding = entry._pair(current, sides, qa)
                created = store.admit(binding, actor_ref=entry.phase["actor_ref"], limits=entry.phase["limits"],
                                      ttl_seconds=entry.phase["ttl_seconds"])
                permit, experiment = created["id"], binding["baseline"]["experiment_id"]
                new = store.reserve(permit, experiment, "late_usage.reevaluate", descriptor={"kind": "PRODUCT_REQUEST"}, pool="product_requests")
                for failure in ("PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE", "PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE"):
                    authoritative.side_effect = PermitError(failure)
                    with self.assertRaisesRegex(PermitError, failure):
                        store.begin_dispatch(permit, new["id"])
                    self.assertEqual(store.action(permit, experiment, "late_usage.reevaluate")["status"], "RESERVED")
                authoritative.side_effect = None
                authoritative.return_value = {"binding_digest": "0" * 64}
                with self.assertRaisesRegex(PermitError, "GITHUB_NATIVE_PHASE_DISPATCH_AUTHORITY_CHANGED"):
                    store.begin_dispatch(permit, new["id"])
                authoritative.return_value = current
                store.begin_dispatch(permit, new["id"])
                authoritative.side_effect = PermitError("PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE")
                store.revoke(permit, actor_ref=entry.phase["actor_ref"])
                store.record_outcome(permit, new["id"], status="COMPLETED", receipt={"value": True})
                with self.assertRaisesRegex(PermitError, "PERMIT_ACTION_NOT_DISPATCHABLE"):
                    store.begin_dispatch(permit, new["id"])
                snapshot = store.snapshot(permit)
                self.assertEqual([event["kind"] for event in snapshot["events"]].count("DISPATCHED"), 1)
                self.assertEqual(snapshot["actions"][0]["status"], "COMPLETED")
            finally:
                with store.connect() as connection:
                    connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
