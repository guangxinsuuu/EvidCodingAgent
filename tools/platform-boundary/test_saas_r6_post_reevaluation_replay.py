"""独立校验新阶段的输入、失败归类和历史试验边界。"""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import saas_r6_post_reevaluation_replay as trial
from saas_r6_post_reevaluation_originals import ReplayLedgerReader


SCOPE = {"tenant_id": "t", "customer_id": "customer", "subscription_id": "subscription", "invoice_id": "invoice",
         "account_id": 1, "conversation_id": 1}


def observations():
    """最小协议夹具，业务正反例另用真实环境验证。"""
    def job(name, state, parent=None):
        return {
            "requested_job_id": name, "protocol_status": "VALID", "job_state": "DONE",
            "delivery_state": "COMPLETE", "terminal": True, "gaps": [],
            "experiment_id": "fixture", "candidate_sha": "a" * 40, "scope": SCOPE,
            "result": {"job": {"job_id": name}}, "decision": {}, "model_request": {}, "model_output": {},
            "accepted_event": {"parent_job_id": parent, "assessment_facts_sha256": state},
            "context": {"commercial_source": {
                "claim": {"claim_id": "c", "claimed_at": "2026-11-09T00:00:00Z", "original_message": {"id": 1}},
                "coverage": {"coverage_id": "c", "status": state, "expected_events": [{"event_id": "e"}]},
            }},
        }
    return {
        "status": "OBSERVED", "j1": "j1", "j2": "j2", "before": job("j1", "OPEN"),
        "old_after": job("j1", "OPEN"), "after": job("j2", "SEALED", "j1"),
        "reevaluation": {"status": 202, "response": {"job_id": "j2", "parent_job_id": "j1", "assessment_status": "REEVALUATED"}},
    }


class PostReplayTests(unittest.TestCase):
    def test_requires_committed_j2_and_exact_original_http_request(self):
        old = observations()
        case = {"label": "late_usage", **SCOPE}
        sent = {"path": trial.POST_PATH, "body": {"tenant_id": "t", "conversation_id": 1,
                                                "invoice_id": "invoice", "operation_key": "fixture:late_usage:submit"}}
        row = {"operation_id": "original-operation", "kind": "PRODUCT_REQUEST", "effect": "WRITE",
               "status": "COMPLETED", "request_sent": True, "evidence_refs": ["verified-ref"], "request": sent,
               "result": {"path": trial.POST_PATH, "status": 202, "response": {"job_id": "j1"}}}
        ledger = Mock()
        ledger.get_operation.return_value, ledger.verify_evidence.return_value = row, True
        phase = SimpleNamespace(experiment="fixture", ledger=ledger, basis={"candidate": {"sut_commit": "a" * 40}})
        dispatched, subject = trial.completed_original(phase, case, old)
        self.assertEqual(dispatched, sent)
        self.assertEqual(subject["j2"], "j2")
        self.assertIn("j2_observation_sha256", subject)
        old["after"]["terminal"] = False
        with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_ORIGINAL_OBSERVATIONS_INCOMPLETE"):
            trial.completed_original(phase, case, old)
        old["after"]["terminal"] = True
        old["after"]["candidate_sha"] = "b" * 40
        with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_ORIGINAL_SCOPE_MISMATCH"):
            trial.completed_original(phase, case, old)
        old["after"]["candidate_sha"] = "a" * 40
        sent["body"]["operation_key"] = "other"
        with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_ORIGINAL_REQUEST_SCOPE_MISMATCH"):
            trial.completed_original(phase, case, old)

    def test_observed_wrong_job_changed_snapshot_and_unknown_are_distinct(self):
        old = observations()
        unchanged = old["old_after"]
        counts = {"jobs": ["j1", "j2"], "deliveries": [], "model_calls": []}
        correct = {"status": 202, "response": {"job_id": "j1", "reused": True}}
        self.assertEqual(trial.classify(old, correct, unchanged, counts, counts)["status"], "SCOPED_PRESERVED")
        wrong = {"status": 202, "response": {"job_id": "j2", "reused": True}}
        result = trial.classify(old, wrong, unchanged, counts, counts)
        self.assertEqual(result["status"], "SCOPED_COUNTEREXAMPLE")
        self.assertFalse(result["checks"]["ordinary_retries_reuse_original_job"])
        changed = deepcopy(unchanged)
        changed["context"]["commercial_source"]["coverage"]["status"] = "SEALED"
        result = trial.classify(old, correct, changed, counts, {**counts, "jobs": ["j1", "j2", "j3"]})
        self.assertFalse(result["checks"]["snapshot_unchanged_during_post_replay"])
        self.assertFalse(result["no_new_jobs_deliveries_or_model_calls"])
        for receipt in ({"status": 503, "response": {}}, {"status": 202, "response": {"job_id": "j1"}}):
            self.assertEqual(trial.classify(old, receipt, unchanged, counts, counts)["status"], "INCOMPLETE")

    def test_historical_trial_cannot_gain_a_new_replay(self):
        phase = Mock(experiment="old-trial", basis={"candidate": {"sut_commit": "a" * 40}})
        phase.ledger.get_experiment.return_value = None
        phase.ledger.list_operations.return_value = [{"status": "COMPLETED"}]
        with patch.object(trial, "PhaseExecution", return_value=phase):
            with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_FRESH_TRIAL_REQUIRED"):
                trial.PostReevaluationReplay(SimpleNamespace())
        phase.ledger.register_experiment.assert_not_called()

    def test_readback_rejects_replaced_database_result_and_envelope_from_other_operation(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder).resolve()
            evidence = path / "execution-evidence"
            evidence.mkdir()
            value = {"observed": True}
            fingerprints = {name + "_sha256": "a" * 64 for name in ("candidate", "configuration", "inputs")}
            binding = {**fingerprints, "experiment_id": "trial", "operation_id": "own", "operation_key": "observe",
                       "request_sha256": trial.digest({})}
            original = evidence / "result.json"
            operation = {**binding, "request": {}, "result": value, "status": "COMPLETED",
                         "kind": "OBSERVE_POST_REPLAY_STATE", "effect": "READ"}

            def publish(envelope):
                raw = json.dumps({**envelope, "label": "result", "payload": value}).encode()
                original.write_bytes(raw)
                original.chmod(0o600)
                operation["evidence_refs"] = [{"label": "result", "path": str(original),
                                              "bytes": len(raw), "sha256": sha256(raw).hexdigest()}]

            reader = ReplayLedgerReader.__new__(ReplayLedgerReader)
            reader.directory = path
            reader.experiments = {"trial": fingerprints}
            reader.operations = {("trial", "observe"): operation}
            publish(binding)
            self.assertEqual(reader.completed("trial", "observe", "OBSERVE_POST_REPLAY_STATE", "READ"), operation)
            operation["result"] = {"observed": False}
            with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_RESULT_IS_NOT_ORIGINAL"):
                reader.completed("trial", "observe", "OBSERVE_POST_REPLAY_STATE", "READ")
            operation["result"] = value
            publish({**binding, "operation_id": "other"})
            with self.assertRaisesRegex(Exception, "R6_POST_REPLAY_ORIGINAL_OPERATION_MISMATCH"):
                reader.completed("trial", "observe", "OBSERVE_POST_REPLAY_STATE", "READ")


if __name__ == "__main__":
    unittest.main()
