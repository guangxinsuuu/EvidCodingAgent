"""验证来源投影、单库恢复预算、并发和历史结论隔离。客户库实际查询另由显式安装入口验收。"""
from collections import Counter
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest

from github_r6_waiting_job_followup import snapshot
from job_gateway_observer import QUERIES, project
from phase_evidence import digest, EvidenceError


NOW=datetime(2026,1,3,tzinfo=timezone.utc)
THEN=(NOW-timedelta(hours=2)).isoformat()
JOB={"job_id":"a"*32,"tenant_id":"private-tenant","ticket_id":"private-ticket","ticket_revision":1}


class LaterProjectionTests(unittest.TestCase):
    def test_scoped_read_reports_dispatch_wait_and_unknown_gateway_separately(self):
        row={**JOB,"observed_at":NOW,"updated_at":NOW-timedelta(minutes=1),"has_draft":False,"status":"PROCESSING",
             "awaits_reconciliation":True,"attempt_state":"UNKNOWN","outbox_present":True,"dispatched_at":NOW-timedelta(hours=1)}
        support=project("support",JOB,row,THEN)
        self.assertEqual((support["state"],support["attempt_state"],support["outbox"]),("PROCESSING","UNKNOWN","DISPATCHED"))
        req={"job_id":JOB["job_id"],"request_body":JOB,"request_sha256":digest(JOB),"config_sha256":"c"*64,
             "execution_mode":"LIVE_MODEL","state":"UNKNOWN","has_receipt":False,"has_draft":False,"updated_at":NOW,"observed_at":NOW}
        gateway=project("gateway",JOB,req,THEN)
        self.assertEqual(gateway["state"],"UNKNOWN")
        self.assertNotIn("private-",json.dumps([support,gateway]))
        for field,value in (("config_sha256","other"),("request_body",{**JOB,"ticket_id":"other"}),("request_sha256","e"*64)):
            with self.subTest(field=field),self.assertRaises(EvidenceError):
                project("gateway",JOB,{**req,field:value},THEN)

    def test_empty_scope_and_earlier_timestamp_are_distinct(self):
        self.assertEqual(project("support",JOB,{"observed_at":NOW,"job_id":None},THEN)["presence"],"NOT_VISIBLE_IN_SCOPE")
        with self.assertRaises(EvidenceError):
            project("gateway",JOB,{"observed_at":NOW-timedelta(days=1),"job_id":None},THEN)


class LaterReadJournalTests(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.area=Path(tmp.name).resolve()
        self.original={"witness_sha256":"b"*64,"parent_readback_sha256":"c"*64,"job_ref":"job:"+digest(JOB),"version_sha":"b"*40,
                       "candidate_sha":"c"*40,"case":"late_usage","side":"baseline","observed_at":THEN,"paired_verdict":"INCONCLUSIVE"}
        self.origin={"origin":"OPERATOR_INVESTIGATION","diagnostic_run_id":"test","reading_receipt":"original","accepted_response_sha256":None}
        self.count=Counter()

    def read(self,source):
        self.count[source]+=1
        return {"source":source,"query_sha256":sha256(QUERIES[source].encode()).hexdigest(),"presence":"FOUND","observed_at":NOW.isoformat()}

    def take(self,read=None,*,capture=True):
        return snapshot(self.area,self.original,self.origin,read or self.read,capture=capture)

    def test_repeat_and_status_reuse_first_observation_from_each_source(self):
        value=self.take()
        self.assertEqual(value["status"],"OBSERVATIONS_CAPTURED")
        self.assertEqual(value,self.take())
        self.assertEqual(value,self.take(capture=False))
        self.assertEqual(self.count,{"support":1,"gateway":1})
        self.assertFalse(value["coverage_updated"])
        self.assertEqual(value["historical_pair_verdict"],"INCONCLUSIVE")
        self.origin["origin"]="ACCEPTED_AGENT_REQUEST"
        with self.assertRaisesRegex(EvidenceError,"JOURNAL_CONFLICT"):self.take()
        self.assertEqual(self.count,{"support":1,"gateway":1})

    def test_interruption_never_rereads_the_completed_service(self):
        class ProcessExited(BaseException):pass
        def interrupted(source):
            value=self.read(source)
            if source=="gateway": raise ProcessExited()
            return value
        with self.assertRaises(ProcessExited):self.take(interrupted)
        pending=self.take(capture=False)
        self.assertEqual(pending["services"]["gateway"]["attempts"],[{"status":"NO_DURABLE_RECEIPT"}])
        recovered=self.take()
        self.assertEqual(recovered["status"],"OBSERVATIONS_CAPTURED")
        self.assertEqual([r["status"] for r in recovered["services"]["gateway"]["attempts"]],["INTERRUPTED_NO_RECEIPT","OBSERVED"])
        self.assertEqual(self.take(),recovered)
        self.assertEqual(self.count,{"support":1,"gateway":2})

    def test_failed_source_does_not_hide_the_other_source_and_has_only_two_attempts(self):
        def partial(source):
            row=self.read(source)
            if source=="support": raise OSError("private transport details")
            return row
        self.assertEqual(self.take(partial)["status"],"OBSERVATIONS_PENDING")
        last=self.take(partial)
        self.assertEqual(last["status"],"READ_BUDGET_EXHAUSTED")
        self.assertEqual(self.take(partial),last)
        self.assertEqual(self.count,{"support":2,"gateway":1})
        self.assertNotIn("private transport",json.dumps(last))
        receipt=next(self.area.glob("*/gateway-1.receipt.json"))
        altered=json.loads(receipt.read_bytes());altered["observation"]["presence"]="NOT_VISIBLE_IN_SCOPE"
        receipt.write_text(json.dumps(altered))
        with self.assertRaisesRegex(EvidenceError,"JOURNAL_CONFLICT"):self.take(capture=False)

    def test_concurrent_start_rejects_before_a_second_query(self):
        entered,release=Event(),Event()
        def blocked(source):
            entered.set();release.wait(3);return self.read(source)
        worker=Thread(target=lambda:self.take(blocked))
        worker.start()
        try:
            self.assertTrue(entered.wait(2))
            with self.assertRaisesRegex(EvidenceError,"IN_PROGRESS"):self.take()
        finally:release.set();worker.join(4)
        self.assertEqual(self.count,{"support":1,"gateway":1})
