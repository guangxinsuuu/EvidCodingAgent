"""真实语法树的调查边界：提前返回、嵌套函数、缺失源码和有界输出。"""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from tools.registry.source_structure import source_structure_material, _structure, _changed_lines


def build(before, after):
    path = "src/orders.py"
    materials = [{"material_ref": side + ":" + path, "content": text,
                  "sha256": hashlib.sha256(text.encode()).hexdigest()}
                 for side, text in (("baseline", before), ("candidate", after))]
    return source_structure_material({"path": path, "baseline_material_ref": materials[0]["material_ref"],
        "candidate_material_ref": materials[1]["material_ref"]}, materials, "a" * 40, "b" * 40)


class SourceStructureTests(unittest.TestCase):
    def test_helper_navigation_is_exact_bounded_and_never_a_resolved_call_claim(self):
        before = "def helper(x):\n    return x\ndef ignored(x):\n    return x\ndef run(x):\n    def nested():\n        return ignored(x)\n    return helper(x) + 1\n"
        rows = [json.loads(line) for line in build(before, before.replace("+ 1", "+ 2"))["content"].splitlines()]
        index = rows[0]["definition_index"]["candidate"]
        self.assertEqual(index["authority"], "LEXICAL_NAME_MATCH_NOT_RESOLVED_CALL_GRAPH")
        helper = next(row for row in index["definitions"] if row["scope"] == "helper")
        self.assertEqual((helper["start_line"], helper["end_line"]), (1, 2))
        scope = next(row for row in rows if row.get("scope") == "run")
        self.assertEqual(scope["called_definitions"], ["helper"])
        self.assertFalse(scope["called_definitions_truncated"])
        duplicate = before + "\ndef helper(x):\n    return 20\n"
        rows = [json.loads(line) for line in build(duplicate, duplicate.replace("+ 1", "+ 2"))["content"].splitlines()]
        self.assertNotIn("helper", [row["scope"] for row in rows[0]["definition_index"]["candidate"]["definitions"]])

    def test_large_definition_catalog_keeps_single_header_readable_and_reports_omissions(self):
        before = "\n".join(f"def helper_{i}():\n    return {i}" for i in range(100))
        rows = [json.loads(line) for line in build(before, before.replace("return 99", "return -1"))["content"].splitlines()]
        self.assertTrue(rows[0]["definition_index"]["baseline"]["truncated"])
        self.assertLess(len(json.dumps(rows[0], ensure_ascii=False).encode()), 6500)

    def test_changed_condition_preserves_distinct_early_exit_without_predicting_result(self):
        before = "def price(order, cached):\n    if cached:\n        return cached\n    discount = order.discount > 10\n    if discount:\n        return 50\n    return 100\n"
        material = build(before, before.replace("> 10", "> 20"))
        rows = [json.loads(line) for line in material["content"].splitlines()]
        returns = [r for r in rows if r.get("kind") == "RETURN"]
        self.assertEqual(returns[0]["expression"], "cached")
        self.assertEqual(returns[0]["enclosing"], [{"line": 2, "branch": "IF_TRUE"}])
        self.assertTrue(any(r.get("expression") == "discount = order.discount > 20" for r in rows))
        self.assertNotIn("expected_value", material["content"])
        self.assertNotIn("PASS", material["content"])
        self.assertEqual(rows[0]["derived_sources"][0]["sha256"], hashlib.sha256(before.encode()).hexdigest())
        baseline_marker = next(i for i, r in enumerate(rows) if r.get("side") == "baseline")
        candidate_marker = next(i for i, r in enumerate(rows) if r.get("side") == "candidate")
        baseline = rows[baseline_marker + 1:candidate_marker]
        expanded = []
        for row in rows[candidate_marker + 1:]:
            if "same_baseline_rows" in row:
                start, end = row["same_baseline_rows"]
                expanded.extend(baseline[start - 1:end])
            else:
                expanded.append(row)
        after = before.replace("> 10", "> 20")
        self.assertEqual(expanded, _structure(after, _changed_lines(before, after)[1]))

    def test_source_is_never_imported_and_nested_returns_do_not_become_caller_exits(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "must-not-exist"
            source = f"open({str(marker)!r}, 'w').write('executed')\ndef run(value):\n    def helper():\n        return 'nested'\n    return value + 1\n"
            material = build(source, source.replace("value + 1", "value + 2"))
            self.assertFalse(marker.exists())
            rows = [json.loads(line) for line in material["content"].splitlines()]
            self.assertTrue(any(r.get("kind") == "NESTED_DEFINITION_NOT_EXECUTED" for r in rows))
            self.assertFalse(any(r.get("kind") == "RETURN" and r.get("expression") == "'nested'" for r in rows))

    def test_unknown_control_flow_parse_failures_and_truncation_are_explicit(self):
        before = "def run(value):\n    try:\n        return 1 / value\n    except ValueError:\n        return 0\n"
        rows = [json.loads(line) for line in build(before, before.replace("return 0", "return 2"))["content"].splitlines()]
        self.assertTrue(any(r.get("kind") == "COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED" for r in rows))
        source = before.replace("except ValueError:", "except* ValueError:")
        self.assertIn("TryStar", build(source, source.replace("return 0", "return 2"))["content"])
        self.assertIn('"status":"UNPARSEABLE"', build(before, "def run(:\n")["content"])
        large = "def run():\n" + "\n".join(f"    value_{i} = {i}" for i in range(300)) + "\n    return 1\n"
        material = build(large, large.replace("return 1", "return 2"))
        self.assertIn('"status":"ROW_LIMIT"', material["content"])
        self.assertLess(len(material["content"].encode()), 61000)

    def test_changed_calls_keep_their_exception_arm_without_predicting_reachability(self):
        before = ("def deliver(item):\n    try:\n        process(item)\n    except OSError:\n"
                  "        mark(item, LOST)\n    else:\n        mark(item, DONE)\n")
        after = before.replace("mark(item, LOST)", "mark(item, RETRY)")
        rows = [json.loads(line) for line in build(before, after)["content"].splitlines()]
        calls = [row for row in rows if row.get("kind") == "CHANGED_CALL"]
        self.assertEqual([row["expression"] for row in calls], ["mark(item, LOST)", "mark(item, RETRY)"])
        self.assertTrue(all(row["enclosing"] == [{"line": 4, "branch": "EXCEPT_BODY"}] for row in calls))
        self.assertTrue(any(row.get("kind") == "EXCEPT_HANDLER" and row["expression"] == "OSError" for row in rows))
        self.assertTrue(any(row.get("kind") == "COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED" for row in rows))

    def test_new_deleted_and_module_level_changes_preserve_missing_side(self):
        added = source_structure_material({"path": "new.py", "candidate_material_ref": "candidate:new"},
            [{"material_ref": "candidate:new", "content": "LIMIT = 20\n", "sha256": "d" * 64}], "a" * 40, "b" * 40)
        rows = [json.loads(line) for line in added["content"].splitlines()]
        self.assertIsNone(rows[0]["derived_sources"][0]["material_ref"])
        self.assertTrue(any(r.get("status") == "SOURCE_ABSENT_IN_THIS_VERSION" for r in rows))
        self.assertTrue(any(r.get("status") == "CHANGE_OUTSIDE_FUNCTION" for r in rows))
        self.assertIsNone(source_structure_material({"path": "data.json"}, [], "a" * 40, "b" * 40))


if __name__ == "__main__":
    unittest.main()
