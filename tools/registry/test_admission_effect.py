"""验证局部解释能力和骨架约束。实际 Git 与运行回执另由独立检查消费。"""
import ast
import hashlib
import unittest

from tools.registry.admission_effect import _installed, predict_admission_effect

SOURCE = """\
class IntegrationStore:
    def admit(self, snapshot, context, input_sha, facts_sha, parent_job):
        with transaction():
            facts_changed = bool(snapshot and assessment_facts_digest(snapshot["context"]) != facts_sha)
            changed = bool(snapshot and (snapshot["input_sha256"] != input_sha or (parent_job is not None and facts_changed)))
            if not changed:
                return "REUSE_JOB"
            return "NEW_JOB"
"""
UNITS = '(context.get("commercial_source") or {}).get("coverage", {}).get("units")'


class AdmissionEffectTests(unittest.TestCase):
    def setUp(self):
        self.recipe = _installed("phase-usage-fixtures.v1.json")
        skeleton = SOURCE.replace(SOURCE.splitlines()[3].split(" = ", 1)[1], "None")
        skeleton = skeleton.replace(SOURCE.splitlines()[4].split(" = ", 1)[1], "None")
        self.record = {**_installed("phase-admission-effect.v1.json"),
                       "skeleton_sha256": hashlib.sha256(ast.dump(ast.parse(skeleton), include_attributes=False).encode()).hexdigest()}

    def predict(self, after):
        return predict_admission_effect(SOURCE, after, "IntegrationStore.admit", self.record, self.recipe)

    def test_actual_input_determines_which_arm_distinguishes_job_allocation(self):
        for op, branches in (("!=", ["NEW_JOB", "REUSE_JOB"]), ("==", ["REUSE_JOB", "NEW_JOB"])):
            with self.subTest(op=op):
                after = SOURCE.replace("parent_job is not None and facts_changed",
                                       f'parent_job is not None and facts_changed and {UNITS} {op} "0"')
                observed = self.predict(after)
                self.assertEqual([item["baseline"] for item in observed], ["NEW_JOB", "NEW_JOB"])
                self.assertEqual([item["candidate"] for item in observed], branches)

    def test_unknown_fields_and_calls_do_not_produce_a_comparison(self):
        for condition in ('context.get("unknown", False)', "True or unregistered_call()"):
            with self.subTest(condition=condition):
                after = SOURCE.replace("parent_job is not None and facts_changed",
                                       f"parent_job is not None and facts_changed and ({condition})")
                self.assertEqual([item["candidate"] for item in self.predict(after)], ["NOT_ESTABLISHED"] * 2)

    def test_shared_skeleton_and_registered_recipe_are_required(self):
        self.assertIsNone(self.predict(SOURCE.replace('return "REUSE_JOB"', 'return "NEW_JOB"')))
        self.recipe["common"]["claim_offset_seconds"] += 1
        self.assertIsNone(self.predict(SOURCE))
