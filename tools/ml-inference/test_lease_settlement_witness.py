from copy import deepcopy
import json
import unittest

from lease_settlement_witness import ASSERTION_FILE, assess_settlement, digest
from phase_evidence import EvidenceError


class SettlementWitnessTests(unittest.TestCase):
    def setUp(self):
        rule = json.loads(ASSERTION_FILE.read_bytes())
        good = {"fresh_done": True, "fresh_labels": ["a", "b", "c", "d", "e"], "recovered_same_job": True,
                "original_job_status": "done", "original_entry_pending": False, "queue_entries_after": 0,
                "observed_seconds_after_loss": 2.1}
        bad = {**good, "recovered_same_job": False, "original_entry_pending": True, "queue_entries_after": 1,
               "observed_seconds_after_loss": 15.02, "pending_idle_ms": 20}
        self.original = {"status": "PHASE_RESULT_HANDOFF_READY", "source_access": "REAUTHORIZED_FOR_THIS_READ_ONLY",
                         "original_qa_receipts_revalidated": True, "fresh_business_execution": False,
                         "evidence": {"result_profile": "ml-lease-v1", "run_id": "r", "permit_id": "p",
                                      "baseline_sha": "a" * 40, "candidate_sha": "b" * 40,
                                      "plan_binding_digest": "3" * 64,
                                      "plan": {"obligation_ref": rule["obligation_ref"], "observation_field": rule["observation_field"],
                                               "expected_value": "true", "normative_assertion": {
                                                   "policy_ref": rule["id"], "policy_digest": digest(rule)}},
                                      "comparison": {"status": "INCOMPLETE_PAIR", "independent_verdict": "INCONCLUSIVE",
                                                     "oracle_basis": {"same_job_recovery_deadline_seconds": 15}},
                                      "qa_follow_up": {
                                          side: {"original_ref": "qa:" + side, "observation": {"facts": facts}}
                                          for side, facts in (("baseline", good), ("candidate", bad))}}}

    def assess(self):
        self.original["evidence_digest"] = digest(self.original["evidence"])
        return assess_settlement(self.original)

    def test_completed_job_and_still_pending_entry_are_independent_observations(self):
        assessed = self.assess()
        self.assertEqual(assessed["status"], "SCOPED_SETTLEMENT_VIOLATION_SUPPORTED")
        self.assertEqual(assessed["original_qa_verdict"], "INCONCLUSIVE")
        self.assertFalse(assessed["full_requirement_verified"])
        self.assertFalse(assessed["repair_authorized"])
        self.assertEqual(self.assess(), assessed)

    def test_requires_original_identity_timing_and_healthy_controls(self):
        initial = deepcopy(self.original)
        for patch in ({"observed_seconds_after_loss": 14.99}, {"observed_seconds_after_loss": 20.01},
                      {"original_entry_pending": False}, {"original_job_status": "processing"},
                      {"fresh_done": False}, {"fresh_labels": ["not the same"]}, {"queue_entries_after": 2}):
            self.original = deepcopy(initial)
            self.original["evidence"]["qa_follow_up"]["candidate"]["observation"]["facts"].update(patch)
            with self.subTest(patch=patch):
                self.assertEqual(self.assess()["status"], "SETTLEMENT_WITNESS_INSUFFICIENT")

    def test_unavailable_or_changed_rule_cannot_be_used_for_new_adjudication(self):
        self.original["evidence"]["plan"]["normative_assertion"]["policy_digest"] = "0" * 64
        with self.assertRaisesRegex(EvidenceError, "ML_SETTLEMENT_RULE_BINDING_MISMATCH"):
            self.assess()


if __name__ == "__main__":
    unittest.main()
