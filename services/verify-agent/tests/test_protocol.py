"""跨语言使用同一正/负例，不以 Python 自己的类型约定代替共享协议。"""
import unittest
from copy import deepcopy

from verify_agent.protocol import ROOT, ProtocolError, parse_json, validate_proposal


class ProtocolTests(unittest.TestCase):
    def test_shared_conformance_corpus(self):
        corpus = parse_json((ROOT / "protocols/verify-agent/v1/conformance.json").read_bytes())
        for row in corpus["cases"]:
            with self.subTest(row["name"]):
                if row["valid"]:
                    self.assertEqual(validate_proposal(row["value"]), row["value"])
                else:
                    with self.assertRaises(ProtocolError):
                        validate_proposal(row["value"])

    def test_shared_evidence_v2_conformance_corpus(self):
        corpus = parse_json((ROOT / "protocols/verify-agent/v2/conformance.json").read_bytes())
        for row in corpus["cases"]:
            with self.subTest(row["name"]):
                if row["valid"]:
                    self.assertEqual(validate_proposal(row["value"]), row["value"])
                else:
                    with self.assertRaises(ProtocolError):
                        validate_proposal(row["value"])

    def test_shared_review_v3_conformance_corpus(self):
        corpus = parse_json((ROOT / "protocols/verify-agent/v3/conformance.json").read_bytes())
        for row in corpus["cases"]:
            with self.subTest(row["name"]):
                if row["valid"]:
                    self.assertEqual(validate_proposal(row["value"]), row["value"])
                else:
                    with self.assertRaises(ProtocolError):
                        validate_proposal(row["value"])

    def test_capability_selection_and_plan_receipt_use_shared_strict_schema(self):
        corpus = parse_json((ROOT / "protocols/verify-agent/v3/conformance.json").read_bytes())
        rows = {row["name"]: row["value"] for row in corpus["cases"] if row["valid"]}
        selection = deepcopy(rows["valid_direction"])
        selection.update(action_kind="SELECT_CAPABILITY", payload={"selection": {
            "capability_ref": "experiment.usage_reassessment", "requirement_ref": "R6",
            "hypothesis_ref": "hypothesis:new-job", "diff_ref": "diff:admission",
            "changed_fields": ["facts_changed"], "observation_field": "new_job_created",
            "reachability_reason": "执行会经过被修改的准入路径。",
            "discrimination_reason": "观察新事实是否创建新 Job。",
        }})
        self.assertEqual(validate_proposal(selection), selection)
        for field in tuple(selection["payload"]["selection"]):
            missing = deepcopy(selection)
            del missing["payload"]["selection"][field]
            with self.subTest(field), self.assertRaises(ProtocolError):
                validate_proposal(missing)
        selection["payload"]["selection"]["execution_authorized"] = True
        with self.assertRaises(ProtocolError):
            validate_proposal(selection)
        plan = deepcopy(rows["valid_partial_draft"])
        plan["payload"]["draft"].update(selection_ref="selection:registered", selection_digest="a" * 64)
        self.assertEqual(validate_proposal(plan), plan)
        plan["payload"]["draft"]["selection_digest"] = "wrong-digest"
        with self.assertRaises(ProtocolError):
            validate_proposal(plan)

    def test_non_json_numeric_constants_are_rejected(self):
        for token in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(token), self.assertRaises(ProtocolError):
                parse_json('{"budget":' + token + '}')


if __name__ == "__main__":
    unittest.main()
