"""坏图片和健康对照必须各自绑定原 Job 与独立观察窗口。"""
from copy import deepcopy
import unittest

from invalid_image_oracle import assess, observe
from evaluate_selection import observed_test_value, recorded_planning_progress


FIXTURE = {"observation_seconds": 15, "valid_control_prediction_count": 5}


def side(job_prefix):
    invalid, valid = {"job_id": job_prefix * 31 + "1", "entry_id": "1000-0"}, {
        "job_id": job_prefix * 31 + "2", "entry_id": "1000-1"}
    return {profile: {"accepted": {**identity, "http_status": 202},
                      "observed": {**identity, "http_status": 200, "status": status,
                                   "entry_present": False, "entry_pending": False, "elapsed_ms": 1000,
                                   "error_present": error, "prediction_count": predictions}}
            for profile, identity, status, error, predictions in [
                ("invalid", invalid, "failed", True, None), ("valid", valid, "done", False, 5)]}


class InvalidImageOracleTest(unittest.TestCase):
    def test_timed_out_closure_preserves_prior_verified_planning_progress(self):
        selection_proposal = {"proposal_id": "select", "action_kind": "SELECT_CAPABILITY"}
        draft_proposal = {"proposal_id": "draft", "action_kind": "PLAN_DRAFT"}
        capability, requirement = "experiment.ml_invalid_image_settlement", "ML.INVALID_IMAGE"
        selection = {"status": "BOUND_CAPABILITY", "proposal": selection_proposal, "capability_ref": capability,
                     "requirement_ref": requirement}
        draft = {"status": "BOUND_PLAN", "proposal": draft_proposal, "ref": "draft:original", "digest": "a" * 64}
        snapshot = {"run": {"state": {"status": "BLOCKED", "stop_reason": "MODEL_EXECUTION_UNCERTAIN",
                                     "review_cycle": {"selection": selection, "draft": draft}}},
                    "calls": [{"status": "COMPLETED", "applied": True, "proposal": proposal}
                              for proposal in (selection_proposal, draft_proposal)],
                    "operations": [{"proposal_id": "select", "proposal": selection_proposal, "status": "COMPLETED",
                                    "result": {"status": "CAPABILITY_SELECTED", "selection": deepcopy(selection)}},
                                   {"proposal_id": "draft", "proposal": draft_proposal, "status": "COMPLETED",
                                    "result": {"status": "BOUND_PLAN", "draft_ref": draft["ref"], "draft_digest": draft["digest"]}}]}
        result = recorded_planning_progress(snapshot, capability, requirement)
        self.assertEqual(result, {"recorded_selection": capability, "target_match_at_selection": True,
                                  "recorded_draft_status": "BOUND_PLAN", "stop_reason": "MODEL_EXECUTION_UNCERTAIN"})
        snapshot["calls"][0]["applied"] = False
        draft["digest"] = "b" * 64
        result = recorded_planning_progress(snapshot, capability, requirement)
        self.assertIsNone(result["recorded_selection"])
        self.assertIsNone(result["target_match_at_selection"])
        self.assertIsNone(result["recorded_draft_status"])

    def test_evaluation_requires_reference_witness_even_if_model_forecasts_match(self):
        expected = "SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION"
        actual = {"baseline": {"main": True, "control": True}, "candidate": {"main": False, "control": True}}
        comparison = {"status": "OBSERVED_PAIR", "actual": actual, "independent_verdict": expected,
                      "forecast_matches": {"baseline": False, "candidate": False}}
        self.assertEqual(observed_test_value(comparison, expected), "SCOPED_TEST_VALUE_OBSERVED")
        self.assertEqual(observed_test_value(comparison, expected.replace("REGRESSION", "PRESERVED")), "REFERENCE_WITNESS_MISMATCH")
        actual["candidate"]["control"] = None
        comparison["forecast_matches"] = {"baseline": True, "candidate": True}
        self.assertEqual(observed_test_value(comparison, expected), "INCONCLUSIVE")

    def test_wrong_terminal_on_original_invalid_job_is_a_scoped_regression(self):
        baseline, candidate = side("a"), side("b")
        self.assertEqual(assess(baseline, candidate, FIXTURE)["independent_verdict"],
                         "SCOPED_INVALID_IMAGE_BEHAVIOR_PRESERVED")
        candidate["invalid"]["observed"].update(status="done", error_present=False)
        outcome = assess(baseline, candidate, FIXTURE)
        self.assertEqual(outcome["independent_verdict"], "SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION")
        self.assertEqual(outcome["actual"]["candidate"], {"main": False, "control": True})

    def test_missing_control_or_wrong_original_keeps_inconclusive(self):
        baseline, candidate = side("a"), side("b")
        bad = candidate["invalid"]["observed"]
        bad["entry_id"] = candidate["valid"]["accepted"]["entry_id"]
        self.assertIsNone(observe(candidate["invalid"], invalid=True, fixture=FIXTURE))
        candidate = deepcopy(baseline)
        candidate["invalid"]["observed"].update(status="done", error_present=False)
        candidate["valid"]["observed"].update(status="failed", error_present=True, prediction_count=None)
        self.assertEqual(assess(baseline, candidate, FIXTURE)["independent_verdict"], "INCONCLUSIVE")

    def test_in_flight_and_ambiguous_late_positive_do_not_fill_the_window(self):
        original = side("a")["invalid"]
        record = original["observed"]
        record.update(entry_pending=True, entry_present=False)
        self.assertIsNone(observe(original, invalid=True, fixture=FIXTURE))
        record["elapsed_ms"] = 15000
        self.assertIs(observe(original, invalid=True, fixture=FIXTURE), False)
        record.update(entry_pending=False, elapsed_ms=15200)
        self.assertIsNone(observe(original, invalid=True, fixture=FIXTURE))
