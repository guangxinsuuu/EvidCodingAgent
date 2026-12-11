"""Operator component run recovery with deterministic process doubles. Actual containers are exercised separately."""
import json
from hashlib import sha256
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/verify-capabilities"))
import commercial_run as runner
import commercial_result as result_reader
from commercial_fixture import load_contract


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
                   "bundle_digest": "d" * 64, "draft_digest": "f" * 64,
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

    def test_read_only_result_is_pinned_and_rechecks_the_original_four_outputs(self):
        # 固定最小合法输出；与所选 missing_evidence 无关的内容不得进入 Agent 取证材料。
        defaults = {"string": "FIXTURE_PRIVATE_CONTEXT", "string[]": [], "boolean": False}
        ready = {row["field"].removeprefix("decision."): None if row.get("nullable") else
                 row["enum"][0] if "enum" in row else defaults[row["type"]] for row in load_contract()["outputs"]}
        needs = {**ready, "missing_evidence": ["USAGE_COMPLETENESS"]}
        # 两侧对照都猜成同一个缺项。对照之间相等的预测仍正确，两个具体值均失配。
        binding = self.approval["binding"]
        binding["control_forecasts"] = {"baseline": ["APPLICABLE_CONTRACT"], "candidate": ["APPLICABLE_CONTRACT"]}
        binding["control_comparisons"]["candidate_primary_to_control"] = "DIFFERENT"
        self.approval["binding_digest"] = runner.digest(binding)
        with patch.object(runner, "observe", side_effect=[needs, ready, ready, ready]):
            observed = self.execute()
        result_file = self.experiment / "result.private.json"
        original = sha256(result_file.read_bytes()).hexdigest()
        with patch.object(result_reader, "checked_sources", return_value=self.source.return_value), \
                patch.object(runner, "docker_capture", side_effect=AssertionError("READ_MUST_NOT_DISPATCH")):
            read = lambda expected: result_reader.read_result(self.approval, self.root, self.experiment, expected)
            packet = read(original)
            self.assertEqual(packet["evidence_sha256"], observed["evidence_sha256"])
            self.assertEqual([row["observed_value"] for row in packet["observations"]], [["USAGE_COMPLETENESS"], [], [], []])
            self.assertNotIn("FIXTURE_PRIVATE_CONTEXT", json.dumps(packet))
            self.assertTrue(packet["assessment"]["scoped_counterexample"])
            self.assertTrue(packet["assessment"]["control_forecasts_matched"]["control_between_versions"])
            self.assertEqual(packet["assessment"]["control_values_matched"], {"baseline": False, "candidate": False})
            self.assertEqual(packet["forecast"]["control_values"], binding["control_forecasts"])
            self.assertEqual(packet["current_candidate_coverage"], [])
            self.assertFalse(packet["final_eligible"])
            with self.assertRaisesRegex(runner.EvidenceError, "COMMERCIAL_RESULT_ORIGINAL_MISMATCH"):
                read("0" * 64)
            observation = self.experiment / "candidate-primary-observation.private.json"
            observation.write_text(json.dumps({"observed_output": needs, "observation_sha256": runner.digest(needs)}))
            with self.assertRaisesRegex(runner.EvidenceError, "COMMERCIAL_RESULT_OBSERVATION_MISMATCH"):
                read(original)
