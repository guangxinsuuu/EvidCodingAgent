"""容量验收只认确切满队列、原 Job 与本侧的 HTTP/Redis 原件。"""
from copy import deepcopy
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

from evaluate_selection import native_observation, observed_test_value
from lease_lab_assets import ARTIFACTS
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

    def test_grade_keeps_forecast_separate_and_uses_original_read_identity(self):
        actual = {"baseline":{"main":True,"control":True},"candidate":{"main":True,"control":True}}
        comparison = {"status":"OBSERVED_PAIR","actual":actual,"independent_verdict":"SCOPED_QUEUE_CAPACITY_PRESERVED",
                      "forecast_matches":{"baseline":False,"candidate":True}}
        handoff = {"evidence":{"comparison":comparison}}
        source, reader = [ARTIFACTS/name for name in ("fixture-capacity-result.private.json","fixture-capacity-reader.private")]
        args = SimpleNamespace(native_config=source,permit_id=uuid4(),permit_dsn_file=reader)
        with patch("queue_capacity_result_handoff.result_handoff",return_value=handoff) as adapter:
            result = native_observation(args,"ML.QUEUE_CAPACITY",{})
            adapter.assert_called_once_with(source,args.permit_id,expected_reader=reader)
            self.assertEqual(observed_test_value(result["evidence"]["comparison"],"SCOPED_QUEUE_CAPACITY_PRESERVED"),
                             "SCOPED_TEST_VALUE_OBSERVED")
            self.assertFalse(result["evidence"]["comparison"]["forecast_matches"]["baseline"])

        config = json.dumps({"schema_version":1,"registered_trial_config_file":str(ARTIFACTS/"fixture-capacity-trial.private.json"),
                             "permit_reader_dsn_file":str(reader)}).encode()
        args.permit_dsn_file = ARTIFACTS/"different.private"
        with patch("queue_capacity_result_handoff.read_private",return_value=config) as read:
            with self.assertRaisesRegex(EvidenceError,"ML_CAPACITY_RESULT_READER_CHANGED"):
                native_observation(args,"ML.QUEUE_CAPACITY",{})
            read.assert_called_once_with(source,limit=16384)
