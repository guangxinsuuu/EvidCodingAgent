"""保护来源封存与产品重新评估的独立语义。"""
from copy import deepcopy
import unittest

from phase_approval_history import _ADAPTER_HISTORY, verify_phase_approval_binding
from phase_evidence import EvidenceError, digest
from saas_transition_witness import _READ_COMPATIBILITY, _verify_recorded_plan, transition_witness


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

    def test_change_requires_exact_acknowledged_executor_pair(self):
        handoff = {"binding_digest": "plan"}
        for current, prior_versions in _READ_COMPATIBILITY.items():
            for prior in prior_versions:
                binding = {"executor_digest": prior, "plan_binding_digest": "plan"}
                self.assertEqual(_verify_recorded_plan(binding, handoff, current), handoff)
                with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
                    _verify_recorded_plan(binding, handoff, "0" * 64)
                with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
                    _verify_recorded_plan(binding, {"binding_digest": "different-plan"}, current)

    def test_old_qa_adapter_only_revalidates_the_exact_stopped_history(self):
        current, (old,) = next(iter(_ADAPTER_HISTORY.items()))
        approval = {"binding_digest": "a" * 64, "handoff_scope": "HISTORICAL_OWNED_RESULTS_ONLY",
                    "binding": {"draft": {"stop_operation_id": "original-stop"}}}
        handoff = {"binding_digest": "b" * 64, "adapter_digest": current, "approval": approval}
        expected = digest({"authority": approval["binding_digest"], "adapter": old})
        historical = verify_phase_approval_binding(expected, handoff, historical=True)
        self.assertEqual(historical["binding_digest"], expected)
        self.assertEqual(historical["adapter_digest"], old)
        with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
            verify_phase_approval_binding(expected, handoff, historical=False)
        changed = deepcopy(handoff)
        changed["approval"]["binding_digest"] = "c" * 64
        accepted = deepcopy(handoff)
        accepted["approval"]["binding"]["draft"] = {"accepted_operation_id": "current-acceptance"}
        for invalid in (changed, accepted, {**handoff, "adapter_digest": "d" * 64}):
            with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
                verify_phase_approval_binding(expected, invalid, historical=True)

    def test_accepted_draft_history_requires_adapter_that_supported_accepted_plans(self):
        current = "1e270890e2aa5ca57a088b07e141466d2a76b408a21d01b076d4f8d42aa877f5"
        accepted_adapter, stop_only_adapter = _ADAPTER_HISTORY[current]
        approval = {"binding_digest": "a" * 64, "handoff_scope": "HISTORICAL_OWNED_RESULTS_ONLY",
                    "binding": {"draft": {"accepted_operation_id": "recorded-acceptance"}}}
        handoff = {"binding_digest": "b" * 64, "adapter_digest": current, "approval": approval}
        expected = lambda adapter: digest({"authority": approval["binding_digest"], "adapter": adapter})
        receipt = verify_phase_approval_binding(expected(accepted_adapter), handoff, historical=True)
        self.assertEqual(receipt["adapter_digest"], accepted_adapter)
        with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
            verify_phase_approval_binding(expected(stop_only_adapter), handoff, historical=True)
        with self.assertRaisesRegex(EvidenceError, "QA_PHASE_EXECUTION_BASIS_CHANGED"):
            verify_phase_approval_binding(expected(accepted_adapter), handoff, historical=False)
