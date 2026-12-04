"""独立 QA 的来源/完成关联、预算与恢复，不以产品自报或异常重跑替代原件。"""
from contextlib import nullcontext
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import Mock, patch
from uuid import uuid4

from execution_permits import PermitError
import phase_review as review
import phase_verification as verification
from phase_evidence import digest


def write_private(path, value):
    path.write_text(json.dumps(value)); path.chmod(0o600)


def observation(job, eligibility, context):
    return {"requested_job_id": job, "candidate_sha": "a" * 40, "protocol_status": "VALID", "gaps": [],
            "terminal": True, "decision": {"eligibility": eligibility}, "context": context}


def request_fixture():
    rows = []
    for label in ("late_usage", "post_claim_usage"):
        rows.append({"case": {"label": label}, "before": observation(label + "-j1", "NEEDS_MORE_EVIDENCE", {"usage": "open"}),
                     "after": observation(label + "-j2", "INELIGIBLE", {"usage": "sealed"}),
                     "old_after": observation(label + "-j1", "NEEDS_MORE_EVIDENCE", {"usage": "open"}),
                     "retry": {"response": {"reused": True, "job_id": label + "-j1"}}})
    return {"cases": rows, "basis": {"experiment_id": "fixture_candidate"}}


def plan_fixture():
    return {"main_case": "late_usage", "control_case": "post_claim_usage", "observation_field": "new_job_created",
            "expected_value": "true", "expected_baseline": "true", "expected_candidate": "false", "control_relation": "SAME",
            "obligation_ref": "R6:NEW_FACTS_NEW_ASSESSMENT", "normative_assertion": {"expected_value": "true"}}


class PhaseVerificationTests(TestCase):
    def test_actual_observation_rule_and_forecast_are_distinct_and_incomplete_is_not_false(self):
        request, plan = request_fixture(), plan_fixture()
        result = verification.plan_observations(plan, request, {"scoped_result": "PASS_SCOPED_DETERMINISTIC_CHECKS"})
        self.assertEqual(result["actual"], {"main": True, "control": True})
        self.assertTrue(result["assertion"]["satisfied"])
        self.assertEqual(result["forecast"]["candidate"], "false", "不能把实际 true 回写成原模型预测")
        self.assertFalse(result["assertion"]["complete_requirement_coverage"])
        incomplete = verification.plan_observations(plan, {}, {"scoped_result": "INCOMPLETE"})
        self.assertIsNone(incomplete["actual"])
        self.assertIsNone(incomplete["assertion"])
        del plan["normative_assertion"]
        self.assertEqual(verification.plan_observations(plan, request, {"scoped_result": "FAIL"})["assertion"]["authority"],
                         "MODEL_PROPOSAL_REQUIRES_RULE_REVIEW")

    def completed_files(self, directory, request):
        verdict = {"contract_id": verification.CONTRACT, "release_authorized": False, "protected_final": False,
                   "semantic_quality_status": "NOT_FULLY_EVALUATED", "scoped_result": "FAIL",
                   "cases": [{"label": label} for label in ("late_usage", "post_claim_usage")]}
        write_private(directory / "input.private.json", request)
        write_private(directory / "stdout.private.json", verdict)
        policy = {"status": "COMPLETED", "exit_code": 0, "image_id": "qa-fixed-image", "container_id": "original-container",
                  "input_sha256": hashlib.sha256((directory / "input.private.json").read_bytes()).hexdigest(),
                  "output_sha256": hashlib.sha256((directory / "stdout.private.json").read_bytes()).hexdigest(),
                  "network": "none", "read_only": True, "mounts": [], "user": "10001:10001", "cap_drop": ["ALL"],
                  "security_options": ["no-new-privileges:true"]}
        write_private(directory / "execution.json", policy)
        return policy

    def test_complete_original_requires_exact_input_output_identity_and_isolation(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder).resolve();request = request_fixture();policy = self.completed_files(directory, request)
            result, receipt = verification.completed_checker(directory, request, "qa-fixed-image")
            self.assertEqual(result["scoped_result"], "FAIL")
            self.assertEqual(receipt["container_id"], "original-container")
            for key, value in (("status", "DISPATCHING"), ("image_id", "new-image"), ("input_sha256", "0" * 64),
                               ("output_sha256", "0" * 64), ("network", "bridge"), ("mounts", [{"Source": "/host"}])):
                with self.subTest(key=key):
                    write_private(directory / "execution.json", {**policy, key: value})
                    with self.assertRaises(PermitError): verification.completed_checker(directory, request, "qa-fixed-image")
            write_private(directory / "execution.json", policy)
            with self.assertRaises(PermitError): verification.completed_checker(directory, {**request, "forged": True}, "qa-fixed-image")

    def test_dispatched_original_with_no_completion_is_not_run_again(self):
        self.check_restart(completed=False)

    def test_completed_checker_before_parent_receipt_is_reconciled_without_running_again(self):
        self.check_restart(completed=True)

    def check_restart(self, *, completed):
        config = {"candidate": {"directory": "/private/candidate"}, "experiment_dsn_file": "/private/connection"}
        request = request_fixture();qa = {"image_id": "qa-fixed-image"};plan = plan_fixture()
        binding = {"execution_config_digest": digest(config), "executor_digest": verification.executor_digest(),
                   "plan_binding_digest": "a" * 64, "qa_binding_digest": digest(qa), "run_id": str(uuid4()),
                   "candidate": {"experiment_id": "fixture_candidate", "candidate_sha": "b" * 40, "deployment_binding_digest": digest(request["basis"])}}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve();identity = uuid4().hex;directory = root / "artifacts/phase-review-executions" / identity
            directory.mkdir(parents=True)
            if completed: self.completed_files(directory, request)
            store = Mock();store.snapshot.return_value = {"permit": {"binding": binding}}
            action = {"id": uuid4(), "status": "DISPATCHED", "descriptor": {"attempt_id": identity}}
            store.action.return_value = action;store.reserve.return_value = action
            with patch.object(review, "ROOT", root), patch.object(review, "attempt_directory", return_value=directory), \
                 patch.object(review, "experiment_locks", return_value=nullcontext()), \
                 patch.object(review, "current_plan", return_value={"binding_digest": binding["plan_binding_digest"], "binding": {"plan": plan}}), \
                 patch.object(review, "qa_identity", return_value=qa), \
                 patch.object(verification, "load_live", return_value=(request, {}, {})), \
                 patch.object(verification, "run_checker") as checker:
                if completed:
                    result = verification.check_side(config, store, str(uuid4()), "candidate")
                    self.assertEqual(result["scoped_result"], "FAIL")
                    self.assertFalse(result["final_eligible"])
                    self.assertEqual(store.record_outcome.call_args.kwargs["status"], "COMPLETED")
                else:
                    with self.assertRaises(FileNotFoundError): verification.check_side(config, store, str(uuid4()), "candidate")
                    self.assertEqual(store.record_outcome.call_args.kwargs["status"], "UNKNOWN")
                checker.assert_not_called();store.begin_dispatch.assert_not_called()
