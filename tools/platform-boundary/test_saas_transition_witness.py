"""保护来源封存与产品重新评估的独立语义。"""
from copy import deepcopy
import unittest
from unittest.mock import Mock, patch

from phase_evidence import EvidenceError
from saas_transition_witness import _READ_COMPATIBILITY, _RecordedPhaseOriginals, transition_witness


class TransitionWitnessTest(unittest.TestCase):
    def setUp(self):
        self.version = "7" * 40
        old = {"candidate_sha": self.version, "requested_job_id": "old", "snapshot_sha256": "before"}
        reply = {"status": 202, "response": {"job_id": "old", "reused": True, "parent_job_id": None}}
        self.label = "post_claim_usage"
        self.case = {"case": {"label": self.label}, "before": old, "after": deepcopy(old), "old_after": deepcopy(old),
                     "retry": deepcopy(reply), "reevaluation": deepcopy(reply)}
        seal = {"status": "SEALED", "pending_count": 0, "expected_events": [{"event_id": "event"}],
                "sent_event_ids": ["event"], "received_event_ids": ["event"], "reconciliation": {"matched": True}}
        self.ops = [
            self.action("seal", "SEAL_COVERAGE", seal),
            self.action("retry", "PRODUCT_REQUEST", deepcopy(reply)),
            self.action("reevaluate", "PRODUCT_REQUEST", deepcopy(reply)),
        ]
        self.qa = {"failed_checks": [{"label": self.label, "stage": "transition", "name": "reevaluation_new_job_and_parent"}]}

    def action(self, suffix, kind, result):
        return {"operation_key": self.label + "." + suffix, "operation_id": suffix, "status": "COMPLETED", "kind": kind,
                "result": result, "evidence_refs": [{"sha256": "a" * 64}],
                "created_at": "2026-12-09T09:00:00+11:00" if suffix == "seal" else "2026-12-09T09:00:02+11:00",
                "updated_at": "2026-12-09T09:00:01+11:00" if suffix == "seal" else "2026-12-09T09:00:03+11:00"}

    def test_confirmed_source_and_reused_job_are_both_reported(self):
        current = transition_witness(self.case, self.ops, self.qa, self.version)
        self.assertEqual(current["source_barrier"]["status"], "SEALED_BEFORE_REQUEST")
        self.assertTrue(current["reevaluation"]["returned_original_job"])
        self.assertFalse(current["reevaluation"]["new_job_links_original"])
        self.assertTrue(current["old_snapshot_preserved"])

    def test_seal_must_precede_request_and_close_the_actual_event_set(self):
        for patch in ({"updated_at": "2026-12-09T09:00:03+11:00"}, {"result": {**self.ops[0]["result"],
                                                                           "received_event_ids": ["other"]}}):
            with self.subTest(patch=patch):
                observed = transition_witness(self.case, [{**self.ops[0], **patch}, *self.ops[1:]], self.qa, self.version)
                self.assertEqual(observed["source_barrier"]["status"], "NOT_ESTABLISHED")
                self.assertTrue(observed["reevaluation"]["returned_original_job"])

    def test_unrelated_receipt_cannot_fill_the_original_response(self):
        self.ops[2]["result"]["response"]["job_id"] = "different"
        with self.assertRaisesRegex(EvidenceError, "TRANSITION_WITNESS_PRODUCT_SCOPE_MISMATCH"):
            transition_witness(self.case, self.ops, self.qa, self.version)

    def test_approved_digest_pair_only_applies_to_completed_originals(self):
        current, prior = next(iter(_READ_COMPATIBILITY.items()))
        installation = Mock()
        installation.current_plan.return_value = {"binding_digest": "plan"}
        binding = {"executor_digest": prior, "plan_binding_digest": "plan"}
        with patch("saas_transition_witness.executor_digest", return_value=current):
            self.assertEqual(_RecordedPhaseOriginals.verified_plan(installation, binding, historical=True),
                             {"binding_digest": "plan"})
            with self.assertRaisesRegex(EvidenceError, "TRANSITION_WITNESS_HISTORICAL_READ_ONLY"):
                _RecordedPhaseOriginals.verified_plan(installation, binding)
        with patch("saas_transition_witness.executor_digest", return_value="0" * 64):
            with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
                _RecordedPhaseOriginals.verified_plan(installation, binding, historical=True)
