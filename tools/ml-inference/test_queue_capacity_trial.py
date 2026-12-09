"""容量验收只认确切满队列、原 Job 与本侧的 HTTP/Redis 原件。"""
from copy import deepcopy
import unittest

from queue_capacity_trial import OBSERVATIONS, assess_capacity
from phase_evidence import EvidenceError


class QueueCapacityTest(unittest.TestCase):
    def setUp(self):
        self.first, self.second = "a" * 32, "b" * 32
        current = {"entries": [{"entry_id": "1-0", "job_id": self.first}],
                   "job_keys": ["inference:job:" + self.first],
                   "original": {"http_status": 200, "job_id": self.first, "status": "queued", "labels": []}}
        self.raw = {key: {"result": value} for key, value in zip(OBSERVATIONS, (
            {"initial": {"gateway": "READY", "redis": "READY", "queue_entries": 0}},
            {"http_status": 202, "job_id": self.first, "status": "queued"},
            current,
            {"http_status": 503, "job_id": None, "status": None, "detail": "queue is full, retry shortly",
             "claims_job_identity": False},
            deepcopy(current),
        ), strict=True)}

    def test_capacity_rejection_preserves_the_original_job_and_does_not_create_work(self):
        self.assertTrue(assess_capacity(self.raw)["capacity_preserved"])
        self.raw["ml.observe.pair"]["result"]["job_keys"].append("inference:job:" + self.second)
        self.assertFalse(assess_capacity(self.raw)["capacity_preserved"])

    def test_another_503_could_be_an_outage(self):
        self.raw["ml.submit.control"]["result"]["detail"] = "queue unavailable, retry shortly"
        with self.assertRaisesRegex(EvidenceError, "ML_CAPACITY_REJECTION_CAUSE_UNPROVEN"):
            assess_capacity(self.raw)

    def test_second_accepted_job_requires_exact_stream_and_job_key(self):
        self.raw["ml.submit.control"]["result"] = {"http_status": 202, "job_id": self.second, "status": "queued"}
        with self.assertRaisesRegex(EvidenceError, "ML_CAPACITY_SECOND_REQUEST_UNPROVEN"):
            assess_capacity(self.raw)
        final = self.raw["ml.observe.pair"]["result"]
        final["entries"].append({"entry_id": "2-0", "job_id": self.second})
        final["job_keys"].append("inference:job:" + self.second)
        self.assertFalse(assess_capacity(self.raw)["capacity_preserved"])
