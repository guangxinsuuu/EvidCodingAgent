"""定向查找实验的准入、独立观察、失败语义和原进程恢复。真实镜像另由显式 CLI 验收。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from phase_evidence import EvidenceError,digest
from replay_lookup_component import method_source
from replay_lookup_lab import STAGES,Trial,observe,verdict


def stage(job="J1"):
    return {"returned_job":job,"new_key_has_no_result":True,"changed_fingerprint_conflicts":True}


class ComponentTests(TestCase):
    def test_semantic_change_of_the_method_ignores_comments_and_format(self):
        body=b"class IntegrationStore:\n    def operation(self, tenant, key, request_sha):\n        return key\n"
        documented=body.replace(b"return key",b"# lookup\n        return   key")
        self.assertEqual(method_source(body)["syntax_sha256"],method_source(documented)["syntax_sha256"])
        self.assertNotEqual(method_source(body)["syntax_sha256"],method_source(body.replace(b"return key",b"return tenant"))["syntax_sha256"])
        with self.assertRaisesRegex(EvidenceError,"SIGNATURE_CHANGED"):method_source(body.replace(b"key, request_sha",b"key, scope"))
        with self.assertRaisesRegex(EvidenceError,"METHOD_UNAVAILABLE"):method_source(body.replace(b"operation",b"other_method"))

    def test_verdict_admits_only_observed_components_and_valid_controls(self):
        sides={name:{"status":"OBSERVED","stages":{s:stage() for s in STAGES}} for name in ("baseline","candidate")}
        self.assertEqual(verdict(sides),"SCOPED_LOOKUP_PRESERVED")
        sides["candidate"]["stages"][STAGES[1]]["returned_job"]="J2"
        self.assertEqual(verdict(sides),"SCOPED_LATER_LOOKUP_MISMATCH")
        sides["baseline"]["stages"][STAGES[1]]["returned_job"]="NO_ROW"
        self.assertEqual(verdict(sides),"BASELINE_INCONCLUSIVE")
        sides["candidate"]["stages"][STAGES[0]]["changed_fingerprint_conflicts"]=False
        self.assertEqual(verdict(sides),"CONTROL_MISMATCH")
        sides["candidate"]={"status":"UNCONFIRMED"}
        self.assertEqual(verdict(sides),"INCONCLUSIVE")

    def test_component_process_cannot_supply_the_persisted_key_observation(self):
        def sql(database,query):
            n=1 if database.endswith(STAGES[0]) else 2
            return json.dumps({"jobs":[str(i)*32 for i in range(1,n+1)],"keys":n,"operations":n,"saved_key_job":"1"*32,
                               "saved_operation_job":"1"*32,"outbox_rows":0}).encode()
        self.assertEqual(observe(sql)[STAGES[1]]["saved_key_job"],"J1")
        with self.assertRaisesRegex(EvidenceError,"STORAGE_CHANGED"):
            observe(lambda db,q:sql(db,q).replace(b'"saved_key_job": "'+b"1"*32,b'"saved_key_job": "'+b"2"*32))

    def test_recovery_reads_an_exited_worker_and_refuses_a_missing_registered_id(self):
        with TemporaryDirectory() as tmp:
            trial=Trial(Path(tmp).resolve(),{"trial_id":digest("component")})
            identifier="2"*64;image="sha256:"+"3"*64;network="container:"+"4"*64
            binding=trial.directory/"candidate.id.json";binding.write_text(json.dumps({"id":identifier,"image":image,"network":network},sort_keys=True,separators=(",",":")));binding.chmod(0o600)
            with patch.object(trial,"inspect",return_value=(identifier,"exited")),patch("replay_lookup_lab.docker") as docker:
                self.assertEqual(trial.container("candidate",image,network,[]),identifier)
                docker.assert_not_called()
            with patch.object(trial,"inspect",return_value=None),patch("replay_lookup_lab.docker") as docker:
                with self.assertRaisesRegex(EvidenceError,"ORIGINAL_CONTAINER_MISSING"):trial.container("candidate",image,network,[])
                docker.assert_not_called()

    def test_cleanup_refuses_replacement_with_same_name(self):
        with TemporaryDirectory() as tmp:
            trial=Trial(Path(tmp).resolve(),{"trial_id":digest("component")})
            spec={"id":"c"*64,"image":"sha256:"+"5"*64,"network":"none"}
            (trial.directory/"database.id.json").write_text(json.dumps(spec))
            (trial.directory/"database.id.json").chmod(0o600)
            with patch.object(trial,"inspect",return_value=("e"*64,"running")),patch("replay_lookup_lab.docker") as docker:
                with self.assertRaisesRegex(EvidenceError,"CONTAINER_SCOPE_CHANGED"):trial.cleanup()
                docker.assert_not_called()
