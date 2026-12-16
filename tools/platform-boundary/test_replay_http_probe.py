"""HTTP 入口契约与证据校验回归。产品 C0/C1 和 PostgreSQL 的真实配对另用私有的注册运行。"""
from copy import deepcopy
from types import SimpleNamespace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from phase_evidence import EvidenceError, digest
from replay_http_probe import assess, EXPECTED
from replay_http_probe_runner import command, measure_side
from replay_http_probe_source import CASES, install_trusted_sut, native_caller
from replay_key_probe_plan import STAGES
from replay_key_probe import ProductConflict, ROLES


def packet():
    versions={s:{"query_sha256":[digest("read-key"),digest(s)]} for s in ("baseline","candidate")}
    plan={"versions":versions,"max_http_requests":24,"max_product_selects":30}
    stages=[]
    for stage in STAGES:
        before=digest(stage)
        rows=[]
        for side in versions:
            for case in CASES:
                code,observed=EXPECTED[case]
                if (side,stage,case)==("candidate",STAGES[-1],CASES[0]):
                    observed="OTHER_J2"
                job=next((k for k,v in ROLES.items() if observed==v),None)
                body={"job_id":job,"reused":True} if job else {"error_code":observed}
                calls=[] if case=="NO_AUTH_HEADER" else [{"request_sha256":digest({**command(case),"subject":"same-person"}),
                    "queries":[{"query_sha256":q,"row_count":1} for q in versions[side]["query_sha256"][:1 if case=="CONFLICTING_INVOICE" else 2]]}]
                rows.append({"stage":stage,"side":side,"input":case,"fixture_sha256":before,"http_status":code,
                             "response_sha256":digest(body),"observed":observed,"request_body_sha256":digest(command(case)),
                             "identity_checks":int(case!="NO_AUTH_HEADER"),"product_lookups":calls})
        stages.append({"stage":stage,"before_sha256":before,"after_sha256":before,"postgres_version_num":"160016","rows":rows})
    return plan,stages


class HttpReplayTest(unittest.TestCase):
    def test_pairing_trusts_registered_http_and_sql_receipts(self):
        plan,stages=packet()
        result=assess(plan,stages)
        self.assertEqual([result[k] for k in ("http_requests","identity_fixture_checks","product_lookups","product_selects","matched_controls")],[24,18,18,30,12])
        self.assertEqual([v["input"] for v in result["pairs"] if v["relation"]=="CANDIDATE_REGRESSION"],["ORIGINAL_KEY"])
        for mutate in (lambda s:s[0]["rows"].reverse(),lambda s:s[1].update(after_sha256=digest("different")),
                       lambda s:s[2]["rows"][4].update(observed="J1"),lambda s:s[2]["rows"][4]["product_lookups"][0].update(request_sha256=digest("wrong"))):
            changed=deepcopy(stages)
            mutate(changed)
            with self.assertRaises(EvidenceError):
                assess(plan,changed)
        # 回复 401 同时查了库或调用了身份替身时，负对照不能得到通过。
        stages[0]["rows"][3]["identity_checks"]=1
        self.assertEqual(assess(plan,stages)["matched_controls"],11)

    def test_large_stage_journal_is_readable_after_publish_and_oversize_never_appears(self):
        from lookup_trial_lifecycle import write_once
        from native_replay_review_reader import install_file
        from phase_evidence import read_private
        with TemporaryDirectory() as temp:
            directory=Path(temp).resolve()
            journal=directory/"result.private.json"
            large={"result":"e"*20_000}
            write_once(journal,large)
            ino=journal.stat().st_ino
            write_once(journal,large)
            self.assertEqual(journal.stat().st_ino,ino)
            with self.assertRaisesRegex(EvidenceError,"JOURNAL_CONFLICT"):
                write_once(journal,{"result":"x"*20_000})
            self.assertGreater(len(read_private(journal)),16_384)
            with self.assertRaisesRegex(EvidenceError,"SIZE_LIMIT"):
                install_file(directory/"credential",b"x"*16_385)
            with self.assertRaisesRegex(EvidenceError,"SIZE_LIMIT"):
                write_once(directory/"oversized",{"body":"x"*131_072})
            self.assertEqual([p.name for p in directory.iterdir()],["result.private.json"])

    def test_unreviewed_caller_is_rejected(self):
        with self.assertRaisesRegex(EvidenceError,"CALLER_NOT_REVIEWED"):
            native_caller(b"class DisputeService:\n def _submit(self, identity, command):\n  return None")

    def test_normal_fastapi_route_reuses_controlled_store_result_and_maps_conflict(self):
        install_trusted_sut()
        from genai_support.integrations.workflow import DisputeService
        # 合成存储用于协议回归。运行产品原生 HTTP 路由和调用方，确认 202/409/401、指纹与身份次数。
        def method(_store,tenant,key,request_hash):
            self.assertEqual(tenant,"test-company")
            if request_hash==digest({**command("CONFLICTING_INVOICE"),"subject":"same-person"}):
                raise ProductConflict("OPERATION_KEY_CONFLICT")
            return {"job_id":"1"*32}
        plan,_=packet()
        rows=measure_side(SimpleNamespace(),plan,"baseline",STAGES[0],digest("fixture"),method,DisputeService._submit,{"remaining":10})
        self.assertEqual([r["http_status"] for r in rows],[202,202,409,401])
        self.assertEqual([r["observed"] for r in rows],["J1","J1","OPERATION_KEY_CONFLICT","UNAUTHORIZED"])
        self.assertEqual([r["identity_checks"] for r in rows],[1,1,1,0])
        self.assertEqual(rows[1]["product_lookups"][0]["request_sha256"],digest({**command(CASES[1]),"subject":"same-person"}))
