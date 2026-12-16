"""覆盖“恢复方法相同，但实际网关接入不同”的归属边界。"""
import unittest

from phase_evidence import EvidenceError, digest
from replay_queue_source_map import candidate_impact, compare


class SourceMapTests(unittest.TestCase):
    def test_changed_initialization_with_identical_recovery_method(self):
        baseline = b"class Worker:\n def __init__(self, target='first'): pass\n def recover(self): return 1\n"
        product = baseline.replace(b"'first'", b"'second'")
        result = compare(baseline, product, {"Worker": ("__init__", "recover")})
        self.assertFalse(result["file_matches"])
        self.assertFalse(result["methods"]["Worker.__init__"]["syntax_matches"])
        self.assertTrue(result["methods"]["Worker.recover"]["syntax_matches"])
        self.assertEqual(result["methods"]["Worker.recover"]["platform_sha256"], result["methods"]["Worker.recover"]["product_sha256"])

    def test_missing_or_ambiguous_method_is_unavailable(self):
        base = b"class Worker:\n def recover(self): return 1\n"
        for product in (b"class Worker: pass\n", base + b" def recover(self): return 2\n", b"class Other: pass\n"):
            with self.subTest(product=product), self.assertRaises(EvidenceError):
                compare(base, product, {"Worker": ("recover",)})

    def test_impact_keeps_shared_environment_drift_separate_from_candidate_changes(self):
        public = b"class Worker:\n def recover(self): return 1\n"
        changed = public.replace(b"return 1", b"return 2")
        def side(commit, worker, config):
            return {"commit": commit, "files": {"worker.py": compare(public, worker, {"Worker": ("recover",)}),
                    "config.json": compare(b"dev", b"lab", None), "options.json": compare(b"dev", config, None)}}
        source = {"sides": {"baseline": side("a"*40, public, b"dev"), "candidate": side("b"*40, changed, b"new")}}
        packet = {"result": source, "result_sha256": digest(source)}
        impact = candidate_impact(packet)
        self.assertEqual(impact["changed_files"], ["options.json", "worker.py"])
        self.assertEqual(impact["changed_tracked_methods"], [{"file": "worker.py", "symbol": "Worker.recover"}])
        self.assertEqual(impact["shared_platform_file_differences"], ["config.json"])
        self.assertEqual(impact["changed_files_without_tracked_method_change"], ["options.json"])
        self.assertEqual(impact["current_candidate_coverage"], [])
        with self.assertRaises(EvidenceError):
            candidate_impact({**packet, "result_sha256": "0" * 64})

    def test_non_python_artifacts_are_compared_as_bytes(self):
        self.assertTrue(compare(b"one\n", b"one\n", None)["file_matches"])
        self.assertFalse(compare(b"one\n", b"one", None)["file_matches"])
