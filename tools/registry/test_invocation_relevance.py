"""条件化排除必须能承受未知值、短路、副作用和来源漂移；不调用业务评测答案。"""
import ast
import hashlib
import itertools
import json
from pathlib import Path
import tempfile
import unittest

from tools.registry.invocation_relevance import analyze_expressions, attach_invocation_relevance, _literal, UNKNOWN


BASE = "class Store:\n    def admit(self, facts, parent=None):\n        changed = (parent is not None and facts)\n        return changed\n"
PROFILES = {"ordinary": {"parent": None}, "explicit": {}}


class InvocationRelevanceTests(unittest.TestCase):
    def test_only_registered_argument_masks_the_changed_relation(self):
        result = analyze_expressions(BASE, BASE.replace("(parent is not None and facts)", "False"), "Store.admit", PROFILES)
        self.assertEqual(result["status"], "ANALYZED")
        self.assertEqual(result["profiles"][0]["status"], "MASKED")
        self.assertEqual(result["profiles"][0]["edits"][0]["equal_expression_value"], False)
        self.assertEqual(result["profiles"][1]["status"], "NOT_ESTABLISHED")
        self.assertNotIn("expected_candidate", json.dumps(result))

    def test_whole_file_edits_structural_changes_and_unknown_operations_do_not_get_excluded(self):
        candidates = [BASE.replace("return changed", "raise ValueError(changed)"),
            BASE.replace("facts)", "not facts)"), BASE.replace("parent is not None", "parent is None"),
            BASE.replace("changed =", "parent = 'new'\n        changed ="),
            BASE.replace("changed =", "exec('parent = 1')\n        changed ="),
            BASE.replace("def admit", "def other"), BASE + "\ndef second():\n    return 4\n"]
        for candidate in candidates:
            result = analyze_expressions(BASE, candidate, "Store.admit", PROFILES)
            self.assertTrue(result["status"] == "NOT_ESTABLISHED" or all(p["status"] != "MASKED" for p in result["profiles"]), candidate)

    def test_assignments_to_bound_argument_disable_proof_even_if_located_in_an_unexecuted_branch(self):
        source = BASE.replace("        changed =", "        if facts:\n            parent = 'x'\n        changed =")
        result = analyze_expressions(source, source.replace("(parent is not None and facts)", "False"), "Store.admit", PROFILES)
        self.assertEqual(result["profiles"][0]["status"], "NOT_ESTABLISHED")
        self.assertEqual(result["profiles"][0]["gap"], "ARGUMENT_BINDING_NOT_STABLE")

    def test_nested_same_named_argument_and_exception_or_import_bindings_are_not_outer_inputs(self):
        cases = [
            "def run(parent=None):\n    def nested(parent):\n        return parent is not None and facts\n    return nested('real')\n",
            "def run(parent=None):\n    import builtins as parent\n    return parent is not None and facts\n",
            "def run(parent=None):\n    try:\n        unsafe()\n    except Exception as parent:\n        return parent is not None and facts\n"]
        for source in cases:
            result = analyze_expressions(source, source.replace("parent is not None and facts", "False"), "run", {"test": {"parent": None}})
            self.assertEqual(result["status"], "NOT_ESTABLISHED")
            self.assertEqual(result["gap"], "UNSUPPORTED_SCOPE_OR_CONTROL_FLOW")

    def test_calls_are_never_evaluated_but_a_known_short_circuit_can_safely_skip_them(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "executed"
            expressions = [f"open({str(marker)!r},'w').write('bad')", "False and unsafe()", "unknown and False", "True or unsafe()"]
            values = [_literal(ast.parse(text, mode="eval").body, {}) for text in expressions]
            self.assertIs(values[0], UNKNOWN)
            self.assertIs(values[1], False)
            self.assertIs(values[2], UNKNOWN)
            self.assertIs(values[3], True)
            self.assertFalse(marker.exists())

    def test_definition_time_defaults_and_annotations_do_not_inherit_call_arguments(self):
        # 默认值/注解在定义环境中求值，同名全局 parent 不等于调用时的 parent。
        # 单行函数同时证明不能仅靠 lineno 判断变化是否属于函数体。
        cases = [
            ("parent = 1\ndef f(parent=None): return parent\n",
             "parent = 1\ndef f(parent=(parent is None and None)): return parent\n"),
            ("parent = 1\ndef f(parent: (parent is not None)=None): return parent\n",
             "parent = 1\ndef f(parent: False=None): return parent\n"),
        ]
        for source, candidate in cases:
            result = analyze_expressions(source, candidate, "f", {"submit": {"parent": None}})
            self.assertEqual(result["status"], "NOT_ESTABLISHED")
            self.assertEqual(result["gap"], "CHANGE_OUTSIDE_CALLABLE_BODY")

    def test_known_partial_values_match_all_completions_of_trusted_truth_table(self):
        # 此处 eval 只处理测试代码内固定枚举表达式，绝不读取/执行候选源码。
        for operator, prefix, suffix in itertools.product(("and", "or"), ("None", "False", "True", "0", "''"), ("x", "not x")):
            expression = f"{prefix} {operator} {suffix}"
            predicted = _literal(ast.parse(expression, mode="eval").body, {})
            if predicted is UNKNOWN:
                continue
            for value in (None, False, True, 0, 1, "", "value"):
                actual = eval(expression, {"__builtins__": {}}, {"x": value})
                self.assertIs(type(actual), type(predicted), expression)
                self.assertEqual(actual, predicted, expression)

    def test_zero_and_false_are_not_interchangeable_and_returned_unknown_is_not_false(self):
        for before, after in (("0", "False"), ("unknown", "False"), ("unsafe()", "False")):
            source = "def f():\n    return " + before + "\n"
            result = analyze_expressions(source, source.replace(before, after), "f", {"empty": {}})
            self.assertEqual(result["profiles"][0]["status"], "NOT_ESTABLISHED")

    def test_exact_caller_binding_required_and_no_caller_drift_fallback(self):
        caller = "def entry():\n    return store.admit(parent=None)\n"
        caller_hash = hashlib.sha256(caller.encode()).hexdigest()
        policy = {"id": "test-policy", "target": {"path": "store.py", "symbol": "Store.admit"},
            "caller_source_sha256": {"caller.py": caller_hash}, "profiles": PROFILES}
        materials = [{"material_ref": side + ":caller.py", "sha256": caller_hash, "git_commit": side, "content": caller}
                     for side in ("baseline", "candidate")]
        materials += [{"material_ref": "baseline:store", "content": BASE},
                      {"material_ref": "candidate:store", "content": BASE.replace("(parent is not None and facts)", "False")}]
        change = {"path": "store.py", "baseline_material_ref": "baseline:store", "candidate_material_ref": "candidate:store"}
        structure = {"content": "{}\n"}
        attach_invocation_relevance(structure, change, materials, policy, "f" * 64)
        self.assertIn('"status":"MASKED"', structure["content"])
        self.assertEqual(structure["sha256"], hashlib.sha256(structure["content"].encode()).hexdigest())
        materials[1]["sha256"] = "0" * 64
        unchanged = {"content": "{}\n"}
        attach_invocation_relevance(unchanged, change, materials, policy, "f" * 64)
        self.assertEqual(unchanged, {"content": "{}\n"})


if __name__ == "__main__":
    unittest.main()
