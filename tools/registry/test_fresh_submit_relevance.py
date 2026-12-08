"""空态只证明已审查查询之后、所有编辑均不执行的情况。"""
import ast
import unittest

from tools.registry.fresh_submit_relevance import _lookup_prefix, _sha_ast, analyze_fresh_submit
from tools.registry.invocation_relevance import _function

BEFORE = """\
class IntegrationStore:
    def admit(self, tenant, ticket, revision):
        with self.transaction() as conn:
            snapshot = conn.execute("SELECT context FROM external_inputs", (tenant, ticket, revision)).fetchone()
            facts_changed = bool(snapshot and digest(snapshot["context"]) != current)
            changed = bool(snapshot and facts_changed)
            return changed
"""


class FreshSubmitProofTests(unittest.TestCase):
    def setUp(self):
        function = _function(ast.parse(BEFORE), "IntegrationStore.admit")
        self.lookup = _sha_ast(_lookup_prefix(function)[0])
        self.after = BEFORE.replace('!= current', '!= current and delivered')

    def prove(self, after):
        return analyze_fresh_submit(BEFORE, after, "IntegrationStore.admit", self.lookup)

    def test_every_changed_expression_is_skipped_when_lookup_is_empty(self):
        proof = self.prove(self.after)
        self.assertEqual(proof, [{"baseline_span": {"start_line": 5, "end_line": 5},
                                  "candidate_span": {"start_line": 5, "end_line": 5}}])

    def test_changed_prefix_statement_or_snapshot_rebinding_invalidates_the_proof(self):
        for candidate in (
            self.after.replace("FROM external_inputs", "FROM archived_inputs"),
            self.after.replace("            facts_changed", "            snapshot = lookup()\n            facts_changed"),
            self.after.replace("            snapshot", "            record_history()\n            snapshot"),
            self.after.replace("return changed", "return not changed"),
            self.after.replace("snapshot and digest", "snapshot or digest"),
        ):
            with self.subTest(candidate=candidate):
                self.assertIsNone(self.prove(candidate))


if __name__ == "__main__":
    unittest.main()
