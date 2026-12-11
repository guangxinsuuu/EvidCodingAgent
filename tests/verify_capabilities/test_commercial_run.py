"""Operator component run recovery with deterministic process doubles. Actual containers are exercised separately."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/verify-capabilities"))
import commercial_run as runner


class CommercialRunTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.experiment = self.root / "component"
        self.image = "sha256:" + "a" * 64
        self.source = self.enterContext(patch.object(runner, "checked_sources", return_value=(
            {"baseline": b"old", "candidate": b"new"}, {"baseline": {"commit": "b" * 40}, "candidate": {"commit": "c" * 40}})))
        self.preflight = self.enterContext(patch.object(runner, "verify_image", return_value="unix:///fixture"))
        # 这些值只是 Runner 协议测试输入。没有 Docker、产品、模型或实际业务回执。
        main = {"matched": False}
        control = {"matched": True}
        self.plan = {"primary_context": main, "control_context": control,
                     "primary_context_sha256": runner.digest(main), "control_context_sha256": runner.digest(control),
                     "assertions": [{"field": "decision.missing_evidence", "operator": "CONTAINS",
                                     "value": "USAGE_COMPLETENESS", "observation_ref": "primary"}],
                     "change_relation": {"expected_baseline": {"primary": ["USAGE_COMPLETENESS"]},
                                         "expected_candidate": {"primary": []}}}
        binding = {"run_id": "local-fixture", "baseline_sha": "b" * 40, "candidate_sha": "c" * 40, "plan": self.plan,
                   "normative_assertion": {"id": "R3:RECONCILIATION_REQUIRES_EVIDENCE", "observation_field": "decision.missing_evidence",
                                           "operator": "CONTAINS", "expected_value": "USAGE_COMPLETENESS"},
                   "control_comparisons": {"baseline_primary_to_control": "DIFFERENT", "candidate_primary_to_control": "SAME",
                                           "control_between_versions": "SAME"}}
        self.approval = {"binding": binding, "binding_digest": runner.digest(binding)}

    def execute(self):
        return runner.run(self.approval, self.approval["binding_digest"], self.root, self.image, self.experiment)

    def test_replay_recomputes_observation_evidence_and_does_not_dispatch_again(self):
        needs = {"missing_evidence": ["USAGE_COMPLETENESS"]}
        ready = {"missing_evidence": []}
        with patch.object(runner, "observe", side_effect=[needs, ready, ready, ready]) as process:
            first = self.execute()
            self.assertEqual(self.execute(), {**first, "reused": True})
            self.assertEqual(process.call_count, 4)
            quality = first["evidence"]["assessment"]
            self.assertTrue(quality["scoped_counterexample"])
            self.assertTrue(all(quality["control_forecasts_matched"].values()))
            self.assertFalse(first["evidence"]["release_authorized"])

            raw = self.experiment / "candidate-primary-observation.private.json"
            packet = json.loads(raw.read_text())
            packet["observed_output"] = needs
            raw.write_text(json.dumps(packet))
            with self.assertRaisesRegex(runner.EvidenceError, "COMMERCIAL_RUN_EVIDENCE_MISMATCH"):
                self.execute()
            self.assertEqual(process.call_count, 4)

    def test_partial_result_keeps_original_dispatches_and_cannot_retry_the_experiment(self):
        with patch.object(runner, "observe", side_effect=[{"missing_evidence": ["USAGE_COMPLETENESS"]},
                                                          runner.EvidenceError("COMMERCIAL_RUN_TIMEOUT")]) as process:
            with self.assertRaisesRegex(runner.EvidenceError, "COMMERCIAL_RUN_TIMEOUT"):
                self.execute()
            self.assertFalse((self.experiment / "result.private.json").exists())
            self.assertEqual(len(list(self.experiment.glob("*-dispatch.private.json"))), 2)
            self.assertEqual(len(list(self.experiment.glob("*-observation.private.json"))), 1)
            with self.assertRaisesRegex(runner.EvidenceError, "COMMERCIAL_RUN_ALREADY_REGISTERED_UNSETTLED"):
                self.execute()
            self.assertEqual(process.call_count, 2)
