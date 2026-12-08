"""配对结果只认原回执：禁止换候选/换输入/换输出，预测命中不等于业务通过。"""
from contextlib import nullcontext
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from execution_permits import ExecutionPermits, PermitError
from phase_evidence import digest, read_private
import phase_review as review
import phase_result_handoff as handoff
import phase_verification as verification
from test_phase_verification import request_fixture, plan_fixture, write_private


def setup_originals(root):
    """合成原回执用于协议测试；不作为真实业务或模型能力证据。"""
    permit_id = str(uuid4())
    config = {"experiment_dsn_file": "/private/dsn", "run_id": str(uuid4()),
              **{side: {"directory": str(root / "artifacts/phase-experiments" / side)} for side in handoff.SIDES}}
    qa = {"image_id": "fixed-test-image"}
    plan = plan_fixture()
    binding = {"run_id": config["run_id"], "execution_config_digest": digest(config), "executor_digest": handoff.executor_digest(),
               "plan_binding_digest": "a" * 64, "qa_binding_digest": digest(qa)}
    requests, actions, results = {}, [], {}
    for index, side in enumerate(handoff.SIDES):
        request = request_fixture(); request["basis"] = {"experiment_id": "fixture_" + side}
        if side == "candidate":
            for case in request["cases"]:
                case["after"]["requested_job_id"] = case["before"]["requested_job_id"]
        requests[side] = request
        binding[side] = {"experiment_id": "fixture_" + side, "candidate_sha": ("b" if index else "c") * 40,
                         "deployment_binding_digest": digest(request["basis"]), "model_call_cap": 4}
        directory = root / "artifacts/phase-review-executions" / uuid4().hex
        directory.mkdir(parents=True)
        verdict = {"contract_id": verification.CONTRACT, "release_authorized": False, "protected_final": False,
                   "semantic_quality_status": "NOT_FULLY_EVALUATED", "scoped_result": "FAIL" if index else "PASS_SCOPED_DETERMINISTIC_CHECKS",
                   "cases": [{"label": label} for label in ("late_usage", "post_claim_usage")],
                   "findings": [{"code": "SYNTHETIC_REVIEW_REQUIRED", "status": "REVIEW_REQUIRED"}],
                   "failed_checks": [{"label": "late_usage", "code": "NEW_JOB_REQUIRED"}] if index else [], "incomplete_cases": []}
        write_private(directory / "input.private.json", request)
        write_private(directory / "stdout.private.json", verdict)
        policy = {"status": "COMPLETED", "exit_code": 0, "image_id": qa["image_id"], "container_id": side + "-original",
                  "input_sha256": hashlib.sha256((directory / "input.private.json").read_bytes()).hexdigest(),
                  "output_sha256": hashlib.sha256((directory / "stdout.private.json").read_bytes()).hexdigest(),
                  "network": "none", "read_only": True, "mounts": [], "user": "10001:10001", "cap_drop": ["ALL"],
                  "security_options": ["no-new-privileges:true"]}
        write_private(directory / "execution.json", policy)
        descriptor = {"kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER", "qa_binding_digest": digest(qa),
                      "input_digest": digest(request), "attempt_id": directory.name}
        action = {"id": str(uuid4()), "permit_id": permit_id, "experiment_id": "fixture_" + side,
                  "operation_key": "verify.qa", "purpose": "VERIFY", "pool": "qa_checks", "units": 1,
                  "status": "COMPLETED", "descriptor": descriptor, "descriptor_digest": digest(descriptor)}
        _, receipt = verification.completed_checker(directory, request, qa["image_id"])
        result = verification.result_document(binding, permit_id, side, action, plan, request, verdict, receipt)
        results[side] = result
        action["receipt"] = {"attempt_id": directory.name, "result_digest": digest(result), **receipt}
        actions.append(action)
    snapshot = {"permit": {"id": permit_id, "binding": binding, "binding_digest": digest(binding), "status": "ACTIVE"},
                "actions": actions}
    return permit_id, config, snapshot, plan, qa, requests, results


class PhaseResultHandoffTests(unittest.TestCase):
    def test_prediction_can_match_a_failed_candidate_without_passing_the_business_assertion(self):
        with tempfile.TemporaryDirectory() as folder:
            _, _, _, plan, _, _, results = setup_originals(Path(folder).resolve())
            comparison = handoff.compare_observations(plan, results)
            self.assertEqual(comparison["baseline_candidate_relation"], {"main": "DIFFERENT", "control": "DIFFERENT"})
            self.assertTrue(comparison["forecast_matches"]["candidate"])
            self.assertFalse(comparison["assertion_results"]["candidate"]["satisfied"])
            self.assertFalse(comparison["full_requirement_verified"])
            self.assertEqual(comparison["failure_attribution"], "NOT_ESTABLISHED")
            results["candidate"]["plan_observations"]["actual"]["main"] = None
            missing = handoff.compare_observations(plan, results)
            self.assertEqual(missing["status"], "INCOMPLETE_PAIR")
            self.assertIsNone(missing["forecast_matches"])

    def test_reconstructs_after_missing_result_file_and_preserves_qa_follow_up(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            identifier, config, snapshot, plan, qa, requests, results = setup_originals(root)
            with patch.object(review, "ROOT", root), patch.object(handoff, "load_live", return_value=(requests["candidate"], {}, {})):
                result, follow_up = handoff.completed_side(config, snapshot, identifier, "candidate", plan, qa)
            self.assertEqual(result, results["candidate"])
            self.assertEqual(follow_up["findings"][0]["status"], "REVIEW_REQUIRED")
            self.assertEqual(follow_up["failed_checks"][0]["code"], "NEW_JOB_REQUIRED")
            self.assertFalse(any(root.rglob("phase-result.private.json")), "恢复不依赖派生结果文件")

    def test_original_identity_and_completion_tampering_are_rejected(self):
        for case in ("status", "experiment", "permit", "input", "result", "output", "descriptor"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as folder:
                root = Path(folder).resolve();identifier, config, snapshot, plan, qa, requests, _ = setup_originals(root)
                action = snapshot["actions"][1]
                if case == "status": action["status"] = "UNKNOWN"
                if case == "experiment": action["experiment_id"] = "fixture_baseline"
                if case == "permit": action["permit_id"] = str(uuid4())
                if case == "input": requests["candidate"]["cases"][0]["before"]["context"] = {"forged": True}
                if case == "result": action["receipt"]["result_digest"] = "0" * 64
                if case == "descriptor": action["descriptor"]["attempt_id"] = "../other"
                if case == "output":
                    directory = root / "artifacts/phase-review-executions" / action["descriptor"]["attempt_id"]
                    write_private(directory / "stdout.private.json", {"scoped_result": "PASS"})
                with patch.object(review, "ROOT", root), patch.object(handoff, "load_live", return_value=(requests["candidate"], {}, {})):
                    with self.assertRaises(PermitError): handoff.completed_side(config, snapshot, identifier, "candidate", plan, qa)

    def test_acl_failure_stops_before_originals_and_revoked_execution_does_not_erase_results(self):
        for denied in (True, False):
            with self.subTest(denied=denied), tempfile.TemporaryDirectory() as folder:
                root = Path(folder).resolve();identifier, config, snapshot, plan, qa, requests, _ = setup_originals(root)
                snapshot["permit"]["status"] = "REVOKED"
                directory = root / "artifacts/phase-review-executions" / uuid4().hex;directory.mkdir(parents=True)
                binding = snapshot["permit"]["binding"]
                current = {"binding_digest": binding["plan_binding_digest"], "binding": {"run_id": config["run_id"], "bundle_digest": "f" * 64, "plan": plan,
                           **{side + "_sha": binding[side]["candidate_sha"] for side in handoff.SIDES}}}
                store = Mock();store.snapshot.return_value = snapshot
                with patch.object(review, "ROOT", root), patch.object(review, "experiment_locks", return_value=nullcontext()), \
                     patch.object(review, "attempt_directory", return_value=directory), patch.object(review, "current_plan", return_value=current), \
                     patch.object(review, "qa_identity", side_effect=PermitError("SOURCE_ACCESS_DENIED") if denied else None, return_value=qa), \
                     patch.object(handoff, "load_live", side_effect=lambda path, *_, **__: (requests[path.name], {}, {})) as read:
                    if denied:
                        with self.assertRaisesRegex(PermitError, "SOURCE_ACCESS_DENIED"): handoff.result_handoff(config, store, identifier)
                        read.assert_not_called()
                    else:
                        result = handoff.result_handoff(config, store, identifier)
                        self.assertEqual(result["execution_permission_current_status"], "REVOKED")
                        self.assertNotIn("evidence", result)
                        artifact = json.loads((root / result["output"]).read_text())
                        self.assertEqual(result["output_sha256"], hashlib.sha256((root / result["output"]).read_bytes()).hexdigest())
                        self.assertEqual(artifact["evidence_digest"], digest(artifact["evidence"]))
                        self.assertEqual(artifact["evidence"]["sides"]["candidate"]["scoped_result"], "FAIL")
                store.reserve.assert_not_called();store.begin_dispatch.assert_not_called();store.record_outcome.assert_not_called()


@unittest.skipUnless(os.environ.get("EGAP_PHASE_PERMITS_TEST_DSN_FILE"), "private PostgreSQL test connection required")
class PhaseResultPostgresTests(unittest.TestCase):
    def test_live_completed_permit_receipt_reconstructs_exact_original_and_never_spends_again(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve();_, config, snapshot, plan, qa, requests, _ = setup_originals(root)
            dsn = read_private(Path(os.environ["EGAP_PHASE_PERMITS_TEST_DSN_FILE"])).decode().strip()
            store = ExecutionPermits(dsn, schema="phase_review_permits_test_" + uuid4().hex[:12])
            try:
                permit = store.admit(snapshot["permit"]["binding"], actor_ref="lab:test", ttl_seconds=300,
                    limits={"product_requests": 0, "source_steps": 0, "observations": 4, "reconciliation": 1, "qa_checks": 2})
                for side in handoff.SIDES:
                    experiment = snapshot["permit"]["binding"][side]["experiment_id"]
                    for label in ("late_usage", "post_claim_usage"):
                        action = store.reserve(permit["id"], experiment, label + ".observe.old", pool="observations", descriptor={"kind": "READ_OLD_SNAPSHOT"})
                        store.begin_dispatch(permit["id"], action["id"])
                        store.record_outcome(permit["id"], action["id"], status="COMPLETED", receipt={"synthetic": True})
                    original = next(a for a in snapshot["actions"] if a["experiment_id"] == experiment)
                    action = store.reserve(permit["id"], experiment, "verify.qa", pool="qa_checks", descriptor=original["descriptor"])
                    store.begin_dispatch(permit["id"], action["id"])
                    directory = root / "artifacts/phase-review-executions" / original["descriptor"]["attempt_id"]
                    verdict, receipt = verification.completed_checker(directory, requests[side], qa["image_id"])
                    result = verification.result_document(permit["binding"], permit["id"], side, action, plan, requests[side], verdict, receipt)
                    store.record_outcome(permit["id"], action["id"], status="COMPLETED", receipt={"attempt_id": directory.name, "result_digest": digest(result), **receipt})
                before = store.snapshot(permit["id"])
                with patch.object(review, "ROOT", root), patch.object(handoff, "load_live", return_value=(requests["candidate"], {}, {})):
                    result, _ = handoff.completed_side(config, before, permit["id"], "candidate", plan, qa)
                self.assertEqual(result["scoped_result"], "FAIL")
                after = store.snapshot(permit["id"])
                self.assertEqual(after["events"], before["events"])
                self.assertEqual(after["permit"]["used"], before["permit"]["used"])
            finally:
                with store.connect() as conn:
                    conn.execute(store.q("DROP SCHEMA {s} CASCADE"))
