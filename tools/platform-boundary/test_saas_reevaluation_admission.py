"""只在原 Job、已封存新事实、健康对照和准确的 QA 回执都匹配时登记受理反例。"""
from copy import deepcopy
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from phase_evidence import EvidenceError, digest
from github_r6_followup_draft import project_differential
from saas_claim_interval import project_claim_interval
from saas_reevaluation_admission import POLICY, scope_admission_failure
from saas_r6_recheck_diagnostic import execution_status
from saas_r6_recheck_originals import project_originals
from saas_r6_repair_recheck import ACTOR


class SaasRecheckDiagnosticTest(unittest.TestCase):
    def setUp(self):
        self.permit_id = uuid4()
        self.qa_identity = {"image_id": "sha256:" + "1" * 64}
        self.binding = {"run_id": str(uuid4()), "execution_config_digest": "1" * 64,
                        "qa_binding_digest": digest(self.qa_identity),
                        **{side: {"candidate_sha": char * 40, "experiment_id": "fixture_" + side,
                                  "deployment_binding_digest": char * 64}
                           for side, char in (("baseline", "b"), ("candidate", "c"))}}
        phase = {side + "_sha": self.binding[side]["candidate_sha"] for side in ("baseline", "candidate")}
        phase.update({side: {"directory": "/abs/fixtures/" + self.binding[side]["experiment_id"]}
                      for side in ("baseline", "candidate")})
        self.snapshot = {"permit": {"id": self.permit_id, "actor_ref": ACTOR, "status": "REVOKED",
                                   "binding": self.binding, "binding_digest": digest(self.binding)}, "actions": []}
        self.trial = SimpleNamespace(run_id=self.binding["run_id"], subject_digest="2" * 64,
                                     config_digest=self.binding["execution_config_digest"], phase=phase, result_phase=phase,
                                     plan={"main_case": "post_claim_usage", "control_case": "late_usage"},
                                     store=Mock(spec_set=["snapshot"]), verified_plan=Mock())
        self.trial.store.snapshot.return_value = self.snapshot

    def append_action(self, side, key, state, descriptor, pool, *, purpose="EXECUTE", target=None):
        row = {"id": uuid4(), "permit_id": self.permit_id, "experiment_id": self.binding[side]["experiment_id"],
               "operation_key": key, "descriptor": descriptor, "descriptor_digest": digest(descriptor),
               "pool": pool, "units": 1, "purpose": purpose, "target_id": target, "status": state,
               "unknown_receipt": {"source": "TIMEOUT"} if state == "UNKNOWN" else None}
        self.snapshot["actions"].append(row)
        return row

    def test_keeps_original_action_and_attempt_order_without_running_qa(self):
        descriptor = {"basis_digest": "c" * 64, "kind": "OBSERVE_AGGREGATE", "effect": "READ"}
        older = self.append_action("candidate", "post_claim_usage.aggregate.2", "UNKNOWN", descriptor, "observations")
        latest = self.append_action("candidate", "post_claim_usage.aggregate.10", "COMPLETED", descriptor, "observations")
        self.append_action("candidate", "recover.original", "COMPLETED", {"method": "GET"}, "reconciliation",
                           purpose="RECONCILE", target=older["id"])
        before = deepcopy(self.snapshot)
        with patch("saas_r6_recheck_diagnostic.qa_identity") as qa_identity:
            status = execution_status(self.trial, self.permit_id)
            qa_identity.assert_not_called()
        self.assertEqual(self.snapshot, before)
        self.trial.verified_plan.assert_called_once_with(self.binding, historical=True)
        self.assertEqual(status["unsettled_actions"], [str(older["id"])])
        self.assertEqual(status["business_verdict"], "NOT_EVALUATED_IN_STATUS")
        self.assertEqual(status["current_candidate_coverage"], [])
        candidate = status["sides"]["candidate"]
        aggregate = next(row for row in candidate["scenarios"]["post_claim_usage"] if row["stage"] == "aggregate")
        self.assertEqual(aggregate["attempts"], 2)
        self.assertEqual(aggregate["action_id"], str(latest["id"]))
        self.assertEqual(candidate["unsettled"][0]["action_id"], str(older["id"]))
        self.assertEqual(candidate["reconciliations"][0]["target_action_id"], str(older["id"]))
        self.assertEqual(candidate["qa"]["status"], "NOT_STARTED")

    def test_rejects_cross_side_action_and_uses_completed_qa_only_as_original(self):
        descriptor = {"basis_digest": "c" * 64, "kind": "PRODUCT_REQUEST", "effect": "WRITE"}
        action = self.append_action("candidate", "post_claim_usage.reevaluate", "UNKNOWN", descriptor, "product_requests")
        self.append_action("baseline", "wrong-target", "COMPLETED", {"method": "GET"}, "reconciliation",
                           purpose="RECONCILE", target=action["id"])
        with self.assertRaisesRegex(EvidenceError, "RECONCILIATION_MISMATCH"):
            execution_status(self.trial, self.permit_id)
        self.snapshot["actions"].pop()
        descriptor = {"kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER",
                      "qa_binding_digest": self.binding["qa_binding_digest"]}
        self.append_action("baseline", "verify.qa", "COMPLETED", descriptor, "qa_checks", purpose="VERIFY")
        with patch("saas_r6_recheck_diagnostic.qa_identity", return_value=self.qa_identity), \
                patch("saas_r6_recheck_diagnostic.completed_side",
                      return_value=({"scoped_result": "PASS_SCOPED_DETERMINISTIC_CHECKS"},
                                    {"original_ref": "qa:" + "a" * 32, "output_sha256": "a" * 64})):
            status = execution_status(self.trial, self.permit_id)
            self.assertEqual(status["sides"]["baseline"]["qa"]["original"], "REVALIDATED")
            self.assertFalse(status["independent_pair_qa_available"])
            self.assertFalse(status["release_authorized"])
            self.append_action("candidate", "verify.qa", "COMPLETED", descriptor, "qa_checks", purpose="VERIFY")
            with self.assertRaisesRegex(EvidenceError, "REQUIRES_OPEN_EVIDENCE"):
                execution_status(self.trial, self.permit_id)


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

    def test_github_followup_records_failed_control_with_sealed_facts_and_no_unrelated_failures(self):
        # C1 可以把原本健康的对照也修坏。来源未封存或碰到另一条失败时，仍须另行调查。
        candidate = self.sides["candidate"]["cases"][0]
        candidate = {**candidate, "case": "late_usage", "sequence_receipts": []}
        verified = project_differential(candidate, False)
        self.assertEqual(verified["case"], "late_usage")
        self.assertFalse(verified["explicit_reevaluation_created_new"])
        self.assertTrue(verified["ordinary_retry_returned_original"])
        mutations = {
            "source_barrier": {"status": "NOT_ESTABLISHED"},
            "reevaluation_read_back_same_snapshot": False,
            "qa_failed_checks": [*candidate["qa_failed_checks"], {"stage": "initial", "name": "eligibility"}],
        }
        for key, new_value in mutations.items():
            with self.subTest(key=key), self.assertRaises(EvidenceError):
                project_differential({**candidate, key: new_value}, False)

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
