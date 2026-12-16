import copy
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from phase_evidence import EvidenceError, digest
from replay_admission_transactions import ORIGIN, STAGE, assess, common_module, measure_side, run
from replay_http_probe_source import SUT, install_trusted_sut
from replay_key_probe import StageJournal
from replay_key_probe_plan import MIGRATIONS, SAVED_KEY_QUERY


class AdmissionTransactionTest(unittest.TestCase):
    def test_unregistered_transaction_writer_is_rejected(self):
        raw=(SUT/"genai_support/integrations/persistence.py").read_bytes()
        common_module(raw)
        with self.assertRaisesRegex(EvidenceError,"LOGIC_REQUIRES_REVIEW"):
            common_module(raw.replace(b"INSERT INTO support_dispatch_outbox",b"INSERT INTO alternative_outbox"))

    def test_sides_keep_independent_checkpoints_and_unknown_does_not_dispatch(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();file=root/"cfg"
            plan={"versions":{"baseline":{"commit":"a"*40},"candidate":{"commit":"b"*40}},**ORIGIN}
            pin=digest(plan)
            with patch("replay_admission_transactions.register",return_value=({},plan,{},[])),patch("replay_admission_transactions.AREA",root):
                run("plan",file,None)
                self.assertEqual(run("status",file,pin)["sides"],dict(baseline="NOT_STARTED",candidate="NOT_STARTED"))
                for side in ("baseline","candidate"):
                    j=StageJournal(root/pin/side,{"plan_sha256":pin,"side":side,"commit":plan["versions"][side]["commit"]})
                    j.start(STAGE)
                    if side=="baseline":
                        j.finish(STAGE,{"checkpoint":"prior"})
                status=run("status",file,pin)
                self.assertEqual(status["sides"],dict(baseline="COMPLETED",candidate="OUTCOME_UNKNOWN"))
                with self.assertRaisesRegex(EvidenceError,"STAGE_RECEIPT_UNKNOWN"),patch("psycopg.connect",side_effect=AssertionError("unexpected dispatch")):
                    run("run",file,pin)

    @unittest.skipUnless(os.environ.get("EGAP_VERIFY_TEST_DATABASE_URL"),"需要隔离 PostgreSQL")
    def test_real_commits_rollbacks_and_all_job_bindings(self):
        install_trusted_sut()
        from genai_support.integrations.persistence import IntegrationStore
        paths=[(SUT.parent/k).read_bytes() for k in MIGRATIONS]
        plan={"versions":{side:{"commit":side,"query_sha256":[SAVED_KEY_QUERY]} for side in ("baseline","candidate")},
              "max_admissions_per_version":7,"max_lookups_per_version":3}
        receipts=[];starts=[]
        for side in plan["versions"]:
            with psycopg.connect(os.environ["EGAP_VERIFY_TEST_DATABASE_URL"],connect_timeout=3,autocommit=True,row_factory=dict_row) as conn:
                receipts.append(measure_side(conn,plan,side,IntegrationStore.operation,paths,lambda:starts.append(side)))
        out=assess(plan,receipts)
        self.assertEqual(starts,["baseline","candidate"])
        self.assertEqual(out["baseline_observed"],["J1"]*3)
        self.assertEqual(out["candidate_observed"],["J1"]*3)
        self.assertEqual(out["rollback_checks"],4)
        # 任何环节少一条真实 outbox，或一次回滚留下副作用，均不能成为有效复验。
        bad=copy.deepcopy(receipts);bad[1]["rows"][0]["pending"]=0
        with self.assertRaisesRegex(EvidenceError,"OUTBOX_OR_EVENT_MISMATCH"):assess(plan,bad)
        bad=copy.deepcopy(receipts);bad[0]["witnesses"][1]["after_rollback"]["outbox"]=1
        with self.assertRaisesRegex(EvidenceError,"ROLLBACK_INCOMPLETE"):assess(plan,bad)
