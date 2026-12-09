"""文案关联层分开保留业务状态、写入结果和语义审查。"""
from copy import deepcopy
import json
import unittest

from saas_wording_originals import trace_case
from saas_wording_review_packet import reference_r5, stage_original


class WordOriginalTests(unittest.TestCase):
    def setUp(self):
        self.version = "a" * 40
        self.job = "job-1"
        self.message = "VERIFIABLE_SYNTHETIC_SENTENCE"
        self.observation = {"candidate_sha": self.version, "requested_job_id": self.job,
                            "scope": {"conversation_id": 7}, "snapshot_sha256": "8" * 64,
                            "decision": {"eligibility": "NEEDS_MORE_EVIDENCE", "within_window": True,
                                         "proposed_action": "REQUEST_INFORMATION"},
                            "result": {"job": {"job_id": self.job, "draft": {"customer_reply_draft": self.message}},
                                       "delivery": {"job_id": self.job, "delivery_state": "COMPLETE", "external_message_id": 15}},
                            "observations": {"messages": [{"id": 15, "private": True, "conversation_id": 7,
                                                           "content": f"[EGAP draft {self.job}]\n{self.message}"}]},
                            "model_output": {"choices": [{"message": {"content": json.dumps({"customer_reply_draft": self.message})}}]}}
        self.qa = {"findings": [{"label": "late_usage", "stage": "initial", "job_id": self.job,
                                "status": "REVIEW_REQUIRED", "code": "WORDING_NEEDS_REVIEW"}]}

    def verify(self, after=None):
        request = {"case": {"label": "late_usage", "conversation_id": 7},
                   "before": self.observation, "after": self.observation if after is None else after}
        return trace_case(request, [], self.qa, self.version)

    def test_reused_job_and_stage_scoped_markers_without_exporting_text(self):
        result = self.verify()
        self.assertTrue(result["reevaluation_reused_initial_job"])
        self.assertTrue(result["reevaluation_reused_initial_snapshot"])
        for stage in result["stages"].values():
            self.assertTrue(stage["provider_text_equals_stored"])
            self.assertTrue(stage["stored_text_in_private_note"])
            self.assertEqual(stage["semantic_verdict"], "NOT_EVALUATED")
            self.assertEqual(stage["gaps"], [])
        self.assertEqual(result["stages"]["initial"]["qa_review_items"], ["WORDING_NEEDS_REVIEW"])
        self.assertEqual(result["stages"]["after_seal"]["qa_review_items"], [])
        self.assertNotIn(self.message, json.dumps(result))

    def test_missing_reply_or_delivery_stays_unknown(self):
        after = deepcopy(self.observation)
        after["model_output"] = None
        after["result"]["delivery"] = None
        result = self.verify(after)["stages"]["after_seal"]
        self.assertIsNone(result["provider_text_equals_stored"])
        self.assertIsNone(result["stored_text_in_private_note"])
        self.assertEqual(result["gaps"], ["PROVIDER_DRAFT_UNAVAILABLE", "PRIVATE_NOTE_LINK_UNVERIFIED"])

    def test_targeted_review_receives_only_selected_stage_and_keeps_unknown_usage(self):
        self.observation["decision"].update(usage_within_limit=None, missing_evidence=["USAGE_COMPLETENESS"])
        later = deepcopy(self.observation)
        later["model_output"] = None
        request = {"case": {"label": "late_usage", "conversation_id": 7}, "before": self.observation, "after": later}
        review = stage_original(request, [], self.qa, self.version, "initial")
        self.assertEqual(review["model_and_stored_draft"], self.message)
        self.assertIn(self.message, review["delivered_private_note"])
        self.assertIsNone(review["structured_facts"]["usage_within_limit"])
        self.assertEqual(review["structured_facts"]["missing_evidence"], ["USAGE_COMPLETENESS"])
        self.assertEqual(reference_r5()["applicability"], "INDEPENDENT_REVIEW_REQUIRED")
        with self.assertRaisesRegex(ValueError, "WORDING_REVIEW_STAGE_ORIGINALS_INCOMPLETE"):
            stage_original(request, [], self.qa, self.version, "after_seal")

    def test_cross_conversation_note_and_different_stored_text_are_distinct_findings(self):
        after = deepcopy(self.observation)
        after["observations"]["messages"][0]["conversation_id"] = 8
        after["result"]["job"]["draft"]["customer_reply_draft"] = "DIFFERENT_STORED_TEXT"
        result = self.verify(after)["stages"]["after_seal"]
        self.assertFalse(result["provider_text_equals_stored"])
        self.assertIsNone(result["stored_text_in_private_note"])
        self.assertIn("PRIVATE_NOTE_LINK_UNVERIFIED", result["gaps"])
        after["candidate_sha"] = "b" * 40
        with self.assertRaisesRegex(ValueError, "SAAS_WORDING_OBSERVATION_SCOPE_MISMATCH"):
            self.verify(after)
