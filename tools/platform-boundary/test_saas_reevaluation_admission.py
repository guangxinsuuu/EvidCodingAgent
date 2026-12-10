"""只在原 Job、已封存新事实、健康对照和准确的 QA 回执都匹配时登记受理反例。"""
from copy import deepcopy
import unittest
from unittest.mock import patch

from phase_evidence import EvidenceError, digest
from saas_claim_interval import project_claim_interval
from saas_reevaluation_admission import POLICY, scope_admission_failure
from saas_r6_recheck_originals import project_originals


class ReevaluationAdmissionTest(unittest.TestCase):
    def setUp(self):
        self.sides = {}
        actual = {"baseline": {"main": True, "control": True}, "candidate": {"main": False, "control": True}}
        self.handoff = {"evidence_digest": "d" * 64,
                        "evidence": {"comparison": {"status": "OBSERVED_PAIR", "actual": actual},
                                     "plan": {"main_case": "post_claim_usage", "control_case": "late_usage",
                                              "normative_assertion": {"id": POLICY["obligation_ref"],
                                                                      "policy_ref": POLICY["assertion_policy_ref"]},
                                              "obligation_ref": POLICY["obligation_ref"], "operator": "EQUALS",
                                              "observation_field": POLICY["observation_field"], "expected_value": "true"},
                                     "run_id": "plan-run", "permit_id": "permit", "plan_binding_digest": "e" * 64,
                                     "baseline_sha": "1" * 40, "candidate_sha": "2" * 40,
                                     "qa_follow_up": {}, "sides": {}}}
        for side in ("baseline", "candidate"):
            candidate = side == "candidate"
            original = "qa:" + side
            main_checks = ([
                *[{"stage": "transition", "name": name} for name in POLICY["required_transition_failures"]],
                {"stage": "after_seal", "name": "eligibility"},
            ] if candidate else [])
            case = {"source_barrier": {"status": "SEALED_BEFORE_REQUEST"}, "new_fact_sequence_observed": True,
                    "retry": {"returned_original_job": True}, "old_snapshot_preserved": True}
            good = {"returned_original_job": False, "reused_marked": False, "new_job_links_original": True}
            main = {**deepcopy(case), "case": "post_claim_usage", "reevaluation_read_back_same_snapshot": candidate,
                    "reevaluation": {key: not value if candidate else value for key, value in good.items()},
                    "qa_failed_checks": main_checks}
            control = {**deepcopy(case), "case": "late_usage", "reevaluation_read_back_same_snapshot": False,
                       "reevaluation": good, "qa_failed_checks": []}
            self.sides[side] = {"candidate_sha": self.handoff["evidence"][side + "_sha"], "independent_qa": original,
                                "cases": [main, control]}
            self.handoff["evidence"]["qa_follow_up"][side] = {"original_ref": original, "output_sha256": "a" * 64,
                                                            "incomplete_cases": []}
            self.handoff["evidence"]["sides"][side] = {"gaps": [],
                "scoped_result": "FAIL" if candidate else "PASS_SCOPED_DETERMINISTIC_CHECKS"}

    def test_scoped_result_preserves_originals_and_downstream_faults(self):
        witness = scope_admission_failure(self.handoff, self.sides)
        self.assertEqual(witness["status"], "SCOPED_REEVALUATION_ADMISSION_FAILURE_SUPPORTED")
        self.assertEqual(witness["original_result_digest"], self.handoff["evidence_digest"])
        self.assertEqual(witness["sides"]["candidate"]["main"]["qa_failed_checks"],
                         self.sides["candidate"]["cases"][0]["qa_failed_checks"])
        self.assertFalse(witness["full_requirement_verified"])
        self.assertFalse(witness["final_eligible"])

    def test_c1_original_projection_binds_both_qa_receipts_and_excludes_text_findings(self):
        source = {name: {"commit": index * 40, "tree": "f" * 40}
                  for name, index in (("comparison_baseline", "1"), ("repair_input", "2"), ("candidate", "3"))}
        subject = {"source": source, "retained_obligation": {"requirement_ref": "R6", "obligation_ref": POLICY["obligation_ref"]}}
        result = {"run_id": "recheck", "permit_id": "permit", "candidate_sha": source["candidate"]["commit"],
                  "subject_digest": digest(subject), "requirement_ref": "R6", "release_authorized": False,
                  "final_eligible": False, "verdict": "SCOPED_REEVALUATION_ADMISSION_PRESERVED", "sides": {}, "independent_qa": {}}
        for side, key in (("baseline", "comparison_baseline"), ("candidate", "candidate")):
            result["sides"][side] = {"run_id": "recheck", "permit_id": "permit", "side": side,
                                     "candidate_sha": source[key]["commit"], "qa_action_id": side,
                                     "qa_receipt": {"attempt_id": side, "output_sha256": "a" * 64},
                                     "scoped_result": "PASS_SCOPED_DETERMINISTIC_CHECKS",
                                     "plan_observations": {"actual": {"main": True, "control": True}}}
            result["independent_qa"][side] = {"original_ref": "qa:" + side, "output_sha256": "a" * 64,
                                              "failed_checks": [], "incomplete_cases": [],
                                              "findings": ["unrelated private wording"]}
        with patch("saas_r6_recheck_originals.bounded_diff", side_effect=("", "scoped repair")):
            evidence = project_originals(result, subject, "fixture.git")
        self.assertEqual(evidence["deltas"]["repair_input"], "scoped repair")
        self.assertEqual(evidence["independent_qa"]["candidate"]["original_ref"], "qa:candidate")
        self.assertNotIn("findings", evidence["independent_qa"]["candidate"])
        self.assertFalse(evidence["final_eligible"])
        result["independent_qa"]["baseline"]["output_sha256"] = "b" * 64
        with self.assertRaisesRegex(EvidenceError, "SAAS_R6_RECHECK_ORIGINAL_QA_CHANGED"):
            project_originals(result, subject, "fixture.git")

    def test_incomplete_or_unrelated_fault_cannot_be_reclassified(self):
        untouched = deepcopy(self.sides)
        for profile, patch, error in (
            (0, {"source_barrier": {"status": "NOT_ESTABLISHED"}}, "REEVALUATION_ADMISSION_ORIGINAL_NOT_CONCLUSIVE"),
            (0, {"new_fact_sequence_observed": False}, "REEVALUATION_ADMISSION_ORIGINAL_NOT_CONCLUSIVE"),
            (0, {"qa_failed_checks": [{"stage": "initial", "name": "eligibility"}]},
             "REEVALUATION_ADMISSION_UNCLASSIFIED_QA_FAILURE"),
            (1, {"reevaluation_read_back_same_snapshot": True}, "REEVALUATION_ADMISSION_ORIGINAL_NOT_CONCLUSIVE"),
        ):
            with self.subTest(patch=patch):
                cases = deepcopy(untouched)
                cases["candidate"]["cases"][profile].update(patch)
                with self.assertRaisesRegex(EvidenceError, error):
                    scope_admission_failure(self.handoff, cases)

    def test_claim_interval_cannot_read_reused_job_as_a_new_decision(self):
        witness = self.sides["candidate"]["cases"][0]
        case = {"case": {"label": "post_claim_usage"}}
        actual = project_claim_interval(case, {"incomplete_cases": []}, witness, {})
        self.assertEqual(actual["status"], "R3_REASSESSMENT_PRECONDITION_UNPROVEN")
        self.assertNotIn("eligibility", actual)

    def test_claim_interval_keeps_three_amounts_and_original_failed_checks(self):
        witness = deepcopy(self.sides["baseline"]["cases"][0])
        witness["qa_failed_checks"] = [{"stage": "after_seal", "name": "captured_decision_uses_claim_interval"}]
        end = "2026-12-11T00:00:00+00:00"
        sealed = {"status": "SEALED", "completeness_scope": "LOCAL_CONTROLLED_GENERATOR_ONLY",
                  "interval": "CLOSED", "units": "0", "native_expected_units": "1", "period_end": end,
                  "unit": "unit", "reconciliation": {"lago_units": "1.0"}}
        case = {"case": {"label": "post_claim_usage", "claimed_at": end},
                "after": {"context": {"commercial_source": {"coverage": deepcopy(sealed)}}, "snapshot_sha256": "e" * 64,
                          "decision": {"usage_units": "1", "eligibility": "INELIGIBLE"}}}
        actual = project_claim_interval(case, {"incomplete_cases": []}, witness, sealed)
        self.assertEqual(actual["status"], "R3_USAGE_RELATION_OBSERVED")
        self.assertEqual([actual[k] for k in ("claim_interval_units", "native_billing_units", "decision_usage_units")],
                         ["0", "1.0", "1"])
        self.assertFalse(actual["decision_usage_matches_claim_interval"])
        self.assertEqual(actual["qa_failed_checks"], witness["qa_failed_checks"])
        sealed["units"] = "1"
        self.assertEqual(project_claim_interval(case, {"incomplete_cases": []}, witness, sealed)["status"],
                         "R3_SEALED_SNAPSHOT_UNPROVEN")
