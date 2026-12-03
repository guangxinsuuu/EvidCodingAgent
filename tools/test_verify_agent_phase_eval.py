"""评估器不能把待接受草案、归档观察或改写结果当成模型成功。"""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("phase_evaluator", Path(__file__).with_name("verify-agent-phase-eval.py"))
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)

SOURCE = '''class IntegrationStore:
    def admit(self):
        facts_changed = bool(snapshot and assessment_facts_digest(snapshot["context"]) != facts_sha)
        changed = bool(snapshot and (snapshot["input_sha256"] != input_sha or (parent_job is not None and facts_changed)))
'''

class PhaseEvaluatorTests(unittest.TestCase):
    def test_complete_but_irrelevant_observation_and_relaxed_rule_are_not_success(self):
        rubric = {"relation": "BROKEN", "qualification": {"discriminating": True}, "witnesses": {name: {"baseline": True, "candidate": False}
                  for name in ("late_usage", "post_claim_usage")}}
        plan = {"main_case": "late_usage", "control_case": "post_claim_usage", "observation_field": "new_job_created",
                "requirement_ref": "R6", "expected_value": "true", "expected_baseline": "true", "expected_candidate": "false",
                "control_relation": "SAME", "claim": "MAY_CHANGE"}
        self.assertTrue(all(module.assess_relation(plan, rubric).values()))
        plan["expected_candidate"] = "true"
        checks = module.assess_relation(plan, rubric)
        self.assertFalse(checks["candidate_prediction_matches"])
        self.assertTrue(module.test_value_supported(checks), "错误预测不能抹除实验的证伪价值")
        plan["observation_field"] = "old_context_unchanged"
        self.assertFalse(module.assess_relation(plan, rubric)["observation_targets_changed_relation"])
        plan["expected_value"] = "false"
        self.assertFalse(module.assess_relation(plan, rubric)["rule_assertion_preserved"])

    def test_counterfactual_qualification_rejects_masked_refactor(self):
        archive = {"cases": [{"before": {"context": {"coverage": "OPEN"}},
                              "after": {"context": {"coverage": "CLOSED"}}}]}
        for suite in ("holdout", "qualified"):
            for case in module.definitions(SOURCE, suite):
                qualified = module.qualify_relation(SOURCE, case["counterfactual_source"], archive, module.digest)
                self.assertEqual(qualified, case["case_id"] != "phase_f")
                self.assertEqual(module.admission(case["candidate_source"], {"coverage":"OPEN"},
                    {"coverage":"CLOSED"}, module.digest), case["relation"] == "PRESERVED")

    def test_real_admission_expression_interpretation_distinguishes_regression_and_refactor(self):
        before, after = {"coverage": "OPEN"}, {"coverage": "CLOSED"}
        self.assertTrue(module.admission(SOURCE, before, after, module.digest))
        self.assertFalse(module.admission(SOURCE, before, before, module.digest))
        for case in module.definitions(SOURCE, "holdout"):
            value = module.admission(case["candidate_source"], before, after, module.digest)
            self.assertEqual(value, case["relation"] == "PRESERVED")
        malicious = SOURCE.replace('bool(snapshot and', '__import__(snapshot and', 1)
        with self.assertRaisesRegex(ValueError, "UNSUPPORTED_ADMISSION_EXPRESSION"):
            module.admission(malicious, before, after, module.digest)

    def test_no_acceptance_and_wrong_bundle_are_not_success(self):
        bundle = {"candidate": "frozen"}
        ledger = {"run": {"bundle": bundle, "bundle_digest": module.digest(bundle), "state": {}}, "operations": []}
        self.assertIsNone(module.accepted_phase(ledger, bundle))
        with self.assertRaisesRegex(ValueError, "LEDGER_BUNDLE_MISMATCH"):
            module.accepted_phase(ledger, {"candidate": "another"})
        accepted = {"status": "COMPLETED", "result": {"status": "PLAN_ACCEPTED_FOR_REVIEW"}}
        ledger["operations"] = [accepted, accepted]
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_ACCEPTANCE"): module.accepted_phase(ledger, bundle)

if __name__ == "__main__": unittest.main()
