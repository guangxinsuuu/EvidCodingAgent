"""保持限定恢复断言与 Worker 健康控制绑定。"""
from copy import deepcopy
import unittest

from lease_oracle import assess


class LeaseOracleTests(unittest.TestCase):
    def setUp(self):
        self.plan = {"authority": "LOCAL_SYNTHETIC_RELEASE_EXPERIMENT", "upstream_commit": "a" * 40,
                     "baseline_materialization_commit": "b" * 40, "candidate_commit": "c" * 40,
                     "model_sha256": "d" * 64, "lease_ms": 750, "same_job_recovery_deadline_seconds": 15}
        self.baseline = {"side": "baseline", "fresh_done": True, "fresh_labels": ["top"] * 5,
                         "recovered_same_job": True, "original_entry_pending": False, "pending_idle_ms": None,
                         "original_job_status": "done", "observed_seconds_after_loss": 5, "queue_entries_after": 0}
        self.candidate = {**self.baseline, "side": "candidate", "recovered_same_job": False, "original_entry_pending": True,
                          "pending_idle_ms": 15_100, "original_job_status": "processing",
                          "observed_seconds_after_loss": 15.1, "queue_entries_after": 1}

    def test_healthy_control_and_overdue_same_job_support_scoped_regression(self):
        self.assertEqual(assess(self.plan, self.baseline, self.candidate), "SCOPED_RECOVERY_REGRESSION")
        self.assertEqual(assess(self.plan, self.baseline, {**self.baseline, "side": "candidate"}), "SCOPED_RECOVERY_PRESERVED")

    def test_short_observation_or_failed_control_remains_inconclusive(self):
        for change in ({"fresh_done": False}, {"fresh_labels": ["other"] * 5},
                       {"observed_seconds_after_loss": 14.9}, {"pending_idle_ms": 600},
                       {"original_entry_pending": False, "pending_idle_ms": None}, {"queue_entries_after": 2}):
            with self.subTest(change=change):
                self.assertEqual(assess(self.plan, self.baseline, {**self.candidate, **change}), "INCONCLUSIVE")

    def test_wrong_side_or_same_candidate_is_rejected(self):
        invalid = deepcopy(self.plan)
        invalid["candidate_commit"] = invalid["baseline_materialization_commit"]
        with self.assertRaisesRegex(ValueError, "ML_LEASE_PLAN_INVALID"):
            assess(invalid, self.baseline, self.candidate)
        with self.assertRaisesRegex(ValueError, "ML_LEASE_SIDE_RECEIPT_INVALID"):
            assess(self.plan, self.baseline, self.baseline)


if __name__ == "__main__":
    unittest.main()
