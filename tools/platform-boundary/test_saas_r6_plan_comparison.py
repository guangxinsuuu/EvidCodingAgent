"""R6 两时点比较的范围与预测回归。实际原生原件由只读联调另行复核。"""
from copy import deepcopy
import unittest
from unittest.mock import patch

from saas_r6_plan_comparison import EvidenceError, compare_plan


class ReplayPlanComparisonTest(unittest.TestCase):
    def setUp(self):
        plan = {"observation_field": "original_job_reused", "required_predecessor_stage": "observe.j2",
                "main_case": "after_reevaluation", "control_case": "before_reevaluation",
                "normative_assertion": {"expected_value": "true"}, "expected_baseline": "true",
                "expected_candidate": "false", "control_relation": "DIFFERENT"}
        self.approval = {"binding_digest": "fixture", "binding": {"run_id": "fixture-plan", "baseline_sha": "baseline",
                         "candidate_sha": "candidate", "product_binding": {"baseline": {}, "candidate": {}}, "plan": plan}}
        shared = {"scenario_specs_sha256": "same-scenario", "recorded_executor_sha256": "same-runner"}
        self.before = {**shared, "trial_id": "baseline", "observations": [
            {"case": case, "before_reevaluation": True, "after_reevaluation": True} for case in ("late_usage", "post_claim_usage")]}
        self.after = {**shared, "trial_id": "candidate", "observations": [
            {"case": case, "before_reevaluation": True, "after_reevaluation": False} for case in ("late_usage", "post_claim_usage")]}

    def test_counterexample_requires_preserved_control_and_scope(self):
        with patch("saas_r6_plan_comparison.compare_side", side_effect=[self.before, self.after]):
            result = compare_plan(self.approval, {"baseline": {}, "candidate": {}})
        self.assertTrue(result["scoped_counterexample"])
        self.assertTrue(result["before_reevaluation_control_preserved"])
        self.assertTrue(result["candidate_control_forecast_matched"])
        self.assertEqual(result["forecast_matched"], {"baseline": True, "candidate": True})
        self.assertFalse(result["executed_by_this_plan"])
        self.assertFalse(result["final_eligible"])
        self.after["observations"][0]["before_reevaluation"] = False
        with patch("saas_r6_plan_comparison.compare_side", side_effect=[self.before, self.after]):
            self.assertFalse(compare_plan(self.approval, {"baseline": {}, "candidate": {}})["scoped_counterexample"])

    def test_changed_fixture_or_runner_cannot_form_the_pair(self):
        for key in ("scenario_specs_sha256", "recorded_executor_sha256"):
            different = deepcopy(self.after)
            different[key] = "different"
            with self.subTest(key=key), patch("saas_r6_plan_comparison.compare_side", side_effect=[self.before, different]), \
                    self.assertRaisesRegex(EvidenceError, "POST_REPLAY_COMPARISON_INCOMPARABLE_TRIALS"):
                compare_plan(self.approval, {"baseline": {}, "candidate": {}})
