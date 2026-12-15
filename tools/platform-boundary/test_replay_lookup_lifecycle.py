"""在本地文件锁与进程边界验证：停止、资源认领、输出封存的竞态都只消费原实验。"""
import fcntl
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from lookup_trial_lifecycle import allowed,creation_ticket,finish_stop,request_stop,start_ticket,stopped_result,write_once
from phase_evidence import EvidenceError,digest
from replay_lookup_component import registered_plan
from replay_lookup_lab import Trial,evaluate


def plan_for(name):
    image="sha256:"+digest("fixture-image")
    return {"schema_version":2,"trial_id":digest(name),"scope":"LIFECYCLE_CALIBRATION","versions":{
        r:{"product_image_id":image,"postgres_image_id":image} for r in ("baseline","candidate")}}


class LifecycleTests(TestCase):
    def setUp(self):
        root=TemporaryDirectory();self.addCleanup(root.cleanup);self.area=Path(root.name).resolve()
        self.plan=plan_for("unit-recovery");self.dir=self.area/self.plan["trial_id"];self.dir.mkdir(mode=0o700)
        self.trial=Trial(self.dir,self.plan);self.image=self.plan["versions"]["candidate"]["product_image_id"]
        write_once(self.dir/"plan.json",self.plan);(self.dir/"lock").touch(mode=0o600)

    def act(self,mode,expected=None):
        return evaluate(self.area,self.plan,b"",b"",b"",mode,expected)

    def test_stop_while_worker_holds_lease_closes_dispatch_and_recovers_on_original(self):
        with (self.dir/"lock").open("r+") as owner:
            fcntl.flock(owner,fcntl.LOCK_EX)
            result=self.act("stop",self.trial.identity)
            self.assertEqual(result["status"],"LOOKUP_STOP_REQUESTED");self.assertFalse(result["cleanup_complete"])
            self.assertEqual(self.act("status"),result)
            with self.assertRaisesRegex(EvidenceError,"TRIAL_STOP_REQUESTED"):allowed(self.trial,lambda:self.fail("new data-plane action"))
        with patch.object(Trial,"inspect",return_value=None),patch("replay_lookup_lab.docker") as docker:
            final=self.act("run")
            self.assertEqual(final["status"],"LOOKUP_TRIAL_STOPPED");self.assertIsNone(final["component_verdict"])
            for command in ("status","run","cleanup","stop"):
                self.assertEqual(self.act(command,self.trial.identity),final)
            docker.assert_not_called()

    def test_cancel_requires_original_plan_and_cannot_override_committed_outcome(self):
        with self.assertRaisesRegex(EvidenceError,"EXACT_PLAN"):self.act("stop",digest("wrong"))
        self.assertFalse((self.dir/"stop-intent.json").exists())
        body={"plan_sha256":self.trial.identity,"trial_id":self.plan["trial_id"]};r={**body,"result_sha256":digest(body)}
        write_once(self.dir/"result.json",r);write_once(self.dir/"cleaned.json",{"trial_id":body["trial_id"],"result_sha256":r["result_sha256"]})
        self.assertEqual(self.act("stop",self.trial.identity)["result"],r)
        self.assertFalse((self.dir/"stop-intent.json").exists())

    def test_no_blind_repeat_after_create_or_start_receipt_is_missing(self):
        t=self.trial
        nonce=creation_ticket(t,"database",self.image,"none",create=True)
        self.assertEqual(nonce,creation_ticket(t,"database",self.image,"none"))
        with patch.object(t,"inspect",return_value=None),patch("replay_lookup_lab.docker") as docker:
            with self.assertRaisesRegex(EvidenceError,"CREATION_UNCONFIRMED"):t.container("database",self.image,"none",[])
            docker.assert_not_called()
        ref="4"*64;write_once(t.directory/"database.id.json",{"id":ref,"image":self.image,"network":"none"});start_ticket(t,"database",ref,create=True)
        with patch.object(t,"inspect",return_value=(ref,"created")),patch("replay_lookup_lab.docker") as docker:
            with self.assertRaisesRegex(EvidenceError,"START_UNCONFIRMED"):t.container("database",self.image,"none",[])
            docker.assert_not_called()

    def test_unowned_container_and_replaced_binding_never_reach_delete(self):
        request_stop(self.trial,self.trial.identity)
        with patch.object(self.trial,"inspect",return_value=("1"*64,"running")),patch.object(self.trial,"cleanup") as cleanup:
            with self.assertRaisesRegex(EvidenceError,"UNOWNED_CONTAINER"):finish_stop(self.trial)
            cleanup.assert_not_called()
        write_once(self.dir/"database.id.json",{"id":"1"*64,"image":self.image,"network":"none"})
        with patch.object(self.trial,"inspect",return_value=None),patch.object(self.trial,"cleanup",side_effect=OSError("interrupted")):
            with self.assertRaises(OSError):finish_stop(self.trial)
        id_file=self.dir/"database.id.json";binding=json.loads(id_file.read_bytes());binding["id"]="2"*64
        id_file.write_text(json.dumps(binding))
        with patch.object(self.trial,"cleanup") as cleanup:
            with self.assertRaisesRegex(EvidenceError,"RESOURCE_CHANGED"):finish_stop(self.trial)
            cleanup.assert_not_called()

    def test_retry_after_partial_cleanup_uses_original_capture(self):
        request_stop(self.trial,self.trial.identity)
        write_once(self.dir/"database.id.json",{"id":"1"*64,"image":self.image,"network":"none"})
        with patch.object(self.trial,"inspect",return_value=None),patch.object(self.trial,"cleanup",side_effect=OSError("interrupted")):
            with self.assertRaises(OSError):finish_stop(self.trial)
        with patch.object(self.trial,"inspect",side_effect=AssertionError("must retain earlier inventory")),patch.object(self.trial,"cleanup"):
            final=finish_stop(self.trial)
        self.assertEqual(final,stopped_result(self.trial));self.assertEqual(final["resources"]["database"]["resource"],"MISSING")

    def test_registered_old_plan_requires_identical_business_subject_and_never_restarts_an_active_old_runner(self):
        stored={**self.plan,"schema_version":1,"runner_sha256":digest("prior")}
        p=self.dir/"plan.json";p.write_text(json.dumps(stored));current={**self.plan,"runner_sha256":digest("now")}
        with patch("replay_lookup_component.harness",return_value=({"runner_sha256":digest("prior")},b"",b"")):
            self.assertEqual(registered_plan(self.area,current,"status","a"*40),stored)
            with self.assertRaisesRegex(EvidenceError,"ORIGINAL_RUNNER"):registered_plan(self.area,current,"run","a"*40)
            with self.assertRaisesRegex(EvidenceError,"JOURNAL_CONFLICT"):registered_plan(self.area,{**current,"scope":"other"},"status","a"*40)
