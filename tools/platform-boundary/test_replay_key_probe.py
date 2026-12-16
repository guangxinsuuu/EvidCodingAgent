"""同输入探针的快照、预算与恢复协议。真实私有产品方法由本地封存的两棵 Git 树提供。"""
import ast
import json
from pathlib import Path
import tempfile
import unittest

from phase_evidence import EvidenceError, digest
from replay_key_probe import StageJournal, validate_readback
from replay_key_probe_plan import EXPECTED, KEYS, STAGES, reviewed_method


class KeyProbeTest(unittest.TestCase):
    def test_unregistered_method_cannot_run_even_when_named_operation(self):
        raw=b"class IntegrationStore:\n def operation(self, tenant, key, request_sha):\n  return None\n"
        self.assertIsInstance(ast.parse(raw),ast.Module)
        with self.assertRaisesRegex(EvidenceError,"METHOD_NOT_REVIEWED"):
            reviewed_method(raw)

    def test_stage_restart_distinguishes_observed_unknown_and_never_started(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve();j=StageJournal(root,{"study":1})
            self.assertIsNone(j.previous(STAGES[0]));j.start(STAGES[0])
            with self.assertRaisesRegex(EvidenceError,"RECEIPT_UNKNOWN"):
                StageJournal(root,{"study":1}).previous(STAGES[0])
            j.finish(STAGES[0],{"count":8})
            self.assertEqual(j.previous(STAGES[0]),{"count":8})
            with self.assertRaisesRegex(EvidenceError,"ALREADY_COMPLETED"):j.start(STAGES[0])
            j.start(STAGES[1])
            self.assertEqual(list(j.progress().values()),["COMPLETED","OUTCOME_UNKNOWN","NOT_STARTED"])
            with self.assertRaisesRegex(EvidenceError,"RECEIPT_CHANGED"):
                StageJournal(root,{"study":2}).previous(STAGES[0])

    def test_readback_checks_both_versions_per_stage_and_all_control_receipts(self):
        versions={s:{"query_sha256":["1"*64,str(n)*64]} for s,n in [("baseline",2),("candidate",3)]}
        p={"protocol":"test","scope":"test","source":{},"versions":versions,"full_service_dispatched":False,
           "current_candidate_coverage":[],"final_eligible":False,"release_authorized":False,"max_method_calls":24,"max_product_selects":36}
        r={k:p[k] for k in p if not k.startswith("max_")}
        r.update(plan_sha256=digest(p),rollback_confirmed=True,rows=[],fixture_observations=[])
        for stage in STAGES:
            fingerprint=digest(stage)
            r["fixture_observations"].append({"stage":stage,"before_sha256":fingerprint,"after_sha256":fingerprint})
            for side,v in versions.items():
                for n,(label,expected) in enumerate(zip(KEYS,EXPECTED)):
                    observed="OTHER_J2" if (stage,side,n)==(STAGES[2],"candidate",0) else expected
                    r["rows"].append({"stage":stage,"side":side,"input":label,"expected":expected,"observed":observed,
                                      "fixture_sha256":fingerprint,"matched":observed==expected,
                                      "queries":[{"query_sha256":q,"row_count":int(n!=2)} for q in v["query_sha256"][:2 if n<2 else 1]]})
        validate_readback(p,r)
        for edit in (lambda x:x["rows"].reverse(),lambda x:x["rows"][0]["queries"].pop(),
                     lambda x:x.update(rollback_confirmed=False),lambda x:x["current_candidate_coverage"].append("R6"),
                     lambda x:x["rows"][-4].update(matched=True),lambda x:x["fixture_observations"][0].update(after_sha256="a"*64)):
            copy=json.loads(json.dumps(r));edit(copy)
            with self.assertRaises(EvidenceError):validate_readback(p,copy)
