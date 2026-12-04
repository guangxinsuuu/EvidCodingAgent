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
            BASE.replace("parent is not None", "parent is None"),
            BASE.replace("changed =", "parent = 'new'\n        changed ="),
            BASE.replace("changed =", "exec('parent = 1')\n        changed ="),
            BASE.replace("def admit", "def other"), BASE + "\ndef second():\n    return 4\n"]
        for candidate in candidates:
            result = analyze_expressions(BASE, candidate, "Store.admit", PROFILES)
            self.assertTrue(result["status"] == "NOT_ESTABLISHED" or all(p["status"] != "MASKED" for p in result["profiles"]), candidate)

    def test_inner_changes_are_masked_only_by_a_proved_enclosing_expression(self):
        for inner in ('not facts', '(not facts or other)', 'unsafe()', '(facts if unknown else unsafe())'):
            candidate=BASE.replace('and facts)', 'and '+inner+')')
            result=analyze_expressions(BASE,candidate,'Store.admit',PROFILES)
            ordinary,explicit=result['profiles']
            self.assertEqual(ordinary['status'],'MASKED',inner)
            self.assertEqual(explicit['status'],'NOT_ESTABLISHED',inner)
            edit=ordinary['edits'][0]
            self.assertIs(edit['equal_expression_value'],False)
            proof=edit['context_proof']
            self.assertEqual(proof['kind'],'ENCLOSING_EXPRESSION')
            self.assertEqual(proof['ancestor_depth'],1)
            self.assertEqual(proof['baseline_span'],{'start_line':3,'end_line':3})
            self.assertIn('parent is not None',proof['baseline_expression'])
            self.assertIn('parent is not None',proof['candidate_expression'])

    def test_unknown_or_effectful_prefix_and_statement_guards_are_not_static_proofs(self):
        bodies=[
            'return unknown and (parent is not None and facts)',
            'return unsafe() and facts',
            'return facts and (parent is not None)',
            'if parent is not None:\n        return facts',
        ]
        for body in bodies:
            # 修改外层未知/调用或语句内的 facts，不允许把另一个局部 guard 误用为证明。
            source='def f(parent=None):\n    '+body+'\n'
            before_token='unknown' if 'unknown' in body else 'facts'
            candidate=source.replace(before_token,'not '+before_token,1)
            result=analyze_expressions(source,candidate,'f',{'p':{'parent':None}})
            self.assertEqual(result['profiles'][0]['status'],'NOT_ESTABLISHED',body)
        # 已知 False 前缀后的未知值确实不会求值；这和“未知前缀”是不同的语义。
        source='def f(parent=None):\n    return (parent is not None and facts) and unknown\n'
        result=analyze_expressions(source,source.replace('and unknown','and not unknown'),'f',{'p':{'parent':None}})
        self.assertEqual(result['profiles'][0]['status'],'MASKED')

    def test_nested_guard_proof_never_executes_candidate_or_escapes_its_expression(self):
        with tempfile.TemporaryDirectory() as directory:
            marker=Path(directory)/'executed'
            before='def f(parent=None):\n    return parent is None or (parent is not None and facts)\n'
            after=before.replace('facts',f'open({str(marker)!r}, "w").write("bad")')
            result=analyze_expressions(before,after,'f',{'p':{'parent':None}})
            self.assertEqual(result['profiles'][0]['status'],'MASKED')
            self.assertFalse(marker.exists())
        source=BASE.replace('changed =','parent = object()\n        changed =')
        result=analyze_expressions(source,source.replace('and facts)','and not facts)'),'Store.admit',PROFILES)
        self.assertEqual(result['profiles'][0]['gap'],'ARGUMENT_BINDING_NOT_STABLE')
        self.assertEqual(result['profiles'][0]['status'],'NOT_ESTABLISHED')

    def test_enclosing_proofs_match_fixed_truth_tables_and_preserve_scalar_types(self):
        for guard,operator in itertools.product(('parent is None','parent is not None'),('and','or')):
            before=f'{guard} {operator} facts'
            after=f'{guard} {operator} (not facts or other)'
            source='def f(parent=None):\n    return '+before+'\n'
            result=analyze_expressions(source,source.replace(before,after),'f',{'p':{'parent':None}})
            for edit in result['profiles'][0]['edits']:
                if edit['status']!='MASKED':continue
                predicted=edit['equal_expression_value']
                # eval 只对上面测试内固定字符串使用，不执行任何任务输入/候选代码。
                for facts,other in itertools.product((None,False,True,0,1,'','value'),repeat=2):
                    scope={'parent':None,'facts':facts,'other':other}
                    values=[eval(expr,{'__builtins__':{}},scope) for expr in (before,after)]
                    self.assertTrue(all(type(v) is type(predicted) and v==predicted for v in values))
        for value in ({'truthy':True},[],2**53,1.25):
            self.assertIs(_literal(ast.parse('x',mode='eval').body,{'x':value}),UNKNOWN)
        self.assertIs(_literal(ast.parse(str(2**53),mode='eval').body,{}),UNKNOWN)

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
