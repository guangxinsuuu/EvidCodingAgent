"""终态原件读取覆盖成功、缺记录与跨侧/跨阶段串绑；完全在私有临时目录中运行。"""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from phase_evidence import EvidenceError,digest
from replay_lookup_lab import SIDES,STAGES,observe,verdict
from replay_lookup_readback import reconstruct
from native_replay_review_reader import link_job_gap


class ReadbackTests(TestCase):
    def setUp(self):
        temp=TemporaryDirectory();self.addCleanup(temp.cleanup)
        trial=digest("trial");self.directory=Path(temp.name).resolve()/trial;self.directory.mkdir(mode=0o700)
        self.ids={name:digest(name) for name in ("database",*SIDES)}
        dbimage="sha256:"+digest("postgres")
        self.plan={"trial_id":trial,"scope":"ISOLATED_SYNTHETIC_POSTGRES_COMPONENT","requirement_ref":"R6","parent_run_id":"parent",
                   "parent_readback_sha256":digest("parent"),"repair_subject_sha256":digest("repair"),"assertion":{"id":"R6"},"expected_job":"J1",
                   "versions":{side:{"commit":digest(side)[:40],"method":{"module_sha256":digest(side+"source")},"postgres_image_id":dbimage,
                                     "product_image_id":"sha256:"+digest(side+"image")} for side in SIDES}}
        self.plan_sha=digest(self.plan);self.put("plan.json",self.plan)
        self.put("database.id.json",{"id":self.ids["database"],"image":dbimage,"network":"none"})
        def query(db,_query):
            n=1 if db.endswith(STAGES[0]) else 2
            return json.dumps({"jobs":[str(i)*32 for i in range(1,n+1)],"keys":n,"operations":n,"saved_key_job":"1"*32,
                               "saved_operation_job":"1"*32,"outbox_rows":0}).encode()
        storage=observe(query);self.put("before.json",storage);self.sides={}
        for side in SIDES:
            v=self.plan["versions"][side]
            rows={s:{"returned_job":"J2" if side=="candidate" and s==STAGES[1] else "J1","new_key_has_no_result":True,
                     "changed_fingerprint_conflicts":True} for s in STAGES}
            raw=json.dumps({"schema_version":1,"module_sha256":v["method"]["module_sha256"],"stages":rows}).encode()
            self.sides[side]={"status":"OBSERVED","container_ref":digest(self.ids[side]),"process_stdout_sha256":sha256(raw).hexdigest(),"stages":rows}
            self.put(side+".id.json",{"id":self.ids[side],"image":v["product_image_id"],"network":"container:"+self.ids["database"]})
        self.body={"schema_version":1,"scope":self.plan["scope"],"parent_readback_sha256":self.plan["parent_readback_sha256"],"trial_id":trial,
                   "plan_sha256":self.plan_sha,"baseline_sha":self.plan["versions"]["baseline"]["commit"],"candidate_sha":self.plan["versions"]["candidate"]["commit"],
                   "assertion":self.plan["assertion"],"observed_storage":storage,"before_sha256":digest(storage),"after_sha256":digest(storage),"sides":self.sides,
                   "full_product_reexecuted":False,"business_dispatched":False,"current_candidate_coverage":[],"release_authorized":False}
        self.seal()

    def put(self,name,data):
        p=self.directory/name;p.write_text(json.dumps(data,sort_keys=True));p.chmod(0o600)

    def seal(self):
        for side,obs in self.sides.items():
            r={"side":side,"plan_sha256":self.plan_sha,"observation":obs};self.put(side+".result.json",{**r,"receipt_sha256":digest(r)})
        self.body["component_verdict"]=verdict(self.sides)
        self.sha=digest(self.body);self.put("result.json",{**self.body,"result_sha256":self.sha})
        self.put("cleaned.json",{"trial_id":self.plan["trial_id"],"result_sha256":self.sha})

    def read(self):
        return reconstruct(self.directory,self.plan,self.plan_sha,self.sha)

    def test_verified_sources_and_missing_process_preserve_original_scope(self):
        result=self.read();self.assertNotIn("component_verdict",result)
        self.assertEqual(result["sides"]["candidate"]["stages"][STAGES[1]]["returned_job"],"J2")
        self.sides["candidate"]={"status":"UNCONFIRMED","reason":"COMPONENT_PROCESS_FAILED","container_ref":digest(self.ids["candidate"])}
        self.seal()
        self.assertEqual(self.read()["sides"]["candidate"]["stages"],{})
        self.assertNotEqual(self.read()["readback_sha256"],result["readback_sha256"])

    def test_fresh_outer_hash_cannot_rewrite_original_process_or_database(self):
        self.sides["candidate"]["stages"][STAGES[1]]["returned_job"]="J1";self.seal()
        with self.assertRaisesRegex(EvidenceError,"STDOUT_CHANGED"):self.read()
        self.sides["candidate"]["stages"][STAGES[1]]["returned_job"]="J2";self.seal()
        altered={**self.body["observed_storage"][STAGES[1]],"saved_key_job":"J2"}
        self.put("before.json",{**self.body["observed_storage"],STAGES[1]:altered})
        with self.assertRaisesRegex(EvidenceError,"STORAGE_RECEIPT_CHANGED"):self.read()

    def test_other_container_unclosed_run_and_unpinned_result_rejected(self):
        spec=json.loads((self.directory/"candidate.id.json").read_bytes())
        self.put("candidate.id.json",{**spec,"id":self.ids["baseline"]})
        with self.assertRaisesRegex(EvidenceError,"PRODUCT_BINDING_CHANGED"):self.read()
        self.put("candidate.id.json",spec);self.put("cleaned.json",{"trial_id":self.plan["trial_id"],"result_sha256":digest("other")})
        with self.assertRaisesRegex(EvidenceError,"SETTLEMENT_INCOMPLETE"):self.read()
        with self.assertRaisesRegex(EvidenceError,"RESULT_CHANGED"):reconstruct(self.directory,self.plan,self.plan_sha,digest("other"))

    def test_lookup_assignment_is_independent_of_waiting_job_and_preserves_existing_links(self):
        data=self.directory/"artifacts";data.mkdir(mode=0o700)
        common={"tenant_id":"tenant","reviewer_actor_id":"qa","readback_sha256":digest("pair"),"comparison_config_file":"registered"}
        def entry(name,extras):
            p=data/name;p.write_text(json.dumps({**common,**extras}));p.chmod(0o600);return p
        parent=entry("parent",{"schema_version":2,"run_id":"first"})
        child=entry("component",{"kind":"ORIGINAL_KEY_COMPONENT_QA","run_id":"lookup"})
        wait=entry("gap",{"kind":"WAITING_JOB_QA","run_id":"gap"})
        with patch("native_replay_review_reader.ROOT",self.directory):
            first=Path(link_job_gap(parent,child));joined=Path(link_job_gap(first,wait))
            self.assertEqual(json.loads(first.read_bytes())["lookup_component_file"],str(child))
            self.assertEqual(json.loads(joined.read_bytes())["job_gap_review_files"],[str(wait)])
            self.assertEqual(json.loads(joined.read_bytes())["schema_version"],5)
            self.assertEqual(link_job_gap(joined,child),str(joined))
            with self.assertRaisesRegex(EvidenceError,"ASSIGNMENT_CHANGED"):
                link_job_gap(joined,entry("replacement",{"kind":"ORIGINAL_KEY_COMPONENT_QA","run_id":"another"}))
            with self.assertRaisesRegex(EvidenceError,"ASSIGNMENT_CHANGED"):
                link_job_gap(parent,entry("foreign",{"kind":"ORIGINAL_KEY_COMPONENT_QA","run_id":"lookup","tenant_id":"other"}))
