"""测量说明必须源自真实工具，未知分支/局部值不能被悄悄补成业务答案。"""
import json
from pathlib import Path
import tempfile
import unittest

from tools.registry.observation_definitions import extract_definition, installed_definition, OUTPUT


class ObservationDefinitionTests(unittest.TestCase):
    def test_installed_record_is_reproducible_and_contains_all_real_measurements(self):
        value = installed_definition()
        self.assertEqual(value, json.loads(OUTPUT.read_text()))
        self.assertEqual(set(value["output_fields"]), {"new_job_created", "retry_reused", "old_context_unchanged", "initial_eligibility", "final_eligibility"})
        self.assertEqual([e.get("name") for e in value["excerpts"][:-1]], ["retry", "eligibility"])
        self.assertNotIn("expected_value", value)
        self.assertNotIn("candidate", value)

    def test_recursive_local_bindings_preserve_exact_source_lines_without_importing_it(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "not-executed"
            source = f"open({str(marker)!r}, 'w').write('unsafe')\ndef measure(case):\n    def helper():\n        return 'nested'\n    first = case['first']\n    second = first['next']\n    return {{'value': second}}\n"
            result = extract_definition(source, "measure", ["value"])
            self.assertEqual([(r["start_line"], r["end_line"]) for r in result["excerpts"]], [(5, 5), (6, 6), (7, 7)])
            self.assertFalse(marker.exists())

    def test_ambiguous_returns_fields_and_reassignments_are_refused(self):
        examples = [
            ("def f(c):\n    if c:\n        return {'x': 1}\n    return {'x': 2}\n", "SINGLE_RETURN"),
            ("def f(c):\n    return {'x': c, 'x': c}\n", "OUTPUT_SET"),
            ("def f(c):\n    return {**c}\n", "OUTPUT_SET"),
            ("def f(c):\n    v = c\n    if c:\n        v = 2\n    return {'x': v}\n", "LOCAL_BINDING"),
            ("def f(c):\n    return {'x': missing}\n", "LOCAL_BINDING"),
            ("def f(c):\n    return {'x': (lambda: c)}\n", "LOCAL_BINDING"),
        ]
        for source, code in examples:
            with self.subTest(code=code, source=source), self.assertRaisesRegex(ValueError, code):
                extract_definition(source, "f", ["x"])

    def test_comprehension_binding_does_not_hide_unknown_reference_outside_its_scope(self):
        safe = "def f(c):\n    values = [item['x'] for item in c]\n    return {'x': values}\n"
        self.assertEqual(len(extract_definition(safe, "f", ["x"])["excerpts"]), 2)
        unsafe = "def f(c):\n    values = (item, [item for item in c])\n    return {'x': values}\n"
        with self.assertRaisesRegex(ValueError, "LOCAL_BINDING"):
            extract_definition(unsafe, "f", ["x"])

    def test_size_limit_is_explicit(self):
        with self.assertRaisesRegex(ValueError, "TOO_LARGE"):
            extract_definition("#" * 65537, "f", ["x"])


if __name__ == "__main__":
    unittest.main()
