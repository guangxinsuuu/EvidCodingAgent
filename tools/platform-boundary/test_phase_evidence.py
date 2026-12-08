"""实时 QA 输入的独立来源边界；夹具只证明装配机制，不记作业务实验成功。"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import phase_evidence as evidence


def fixture(root):
    directory=root/"artifacts/phase-experiments/new-case"
    (directory/"execution-evidence").mkdir(parents=True)
    seed={"scenario_specs":{"late_usage":{},"post_claim_usage":{}},"bindings":{"cases":[
        {"label":label,"tenant_id":label,"account_id":1,"conversation_id":1,"invoice_id":"1"}
        for label in ("late_usage","post_claim_usage")]}}
    raw=json.dumps(seed).encode();seed_sha=hashlib.sha256(raw).hexdigest()
    basis={"experiment_id":directory.name,"candidate":{"sut_commit":"a"*40,"deployment_id":"fixed-sut"},"native_seed_sha256":seed_sha}
    experiment={"experiment_id":directory.name,"candidate":basis["candidate"],"configuration":basis,
                "inputs":{"scenario_specs":seed["scenario_specs"],"plan_version":"KNOWN_PHASE_SEQUENCE_V1"}}
    for key in ("candidate","configuration","inputs"):experiment[key+"_sha256"]=evidence.digest(experiment[key])
    operations=[]
    def operation(key,kind,effect,result,request=None):
        request=request or {"label":key.split('.')[0]}
        row={"experiment_id":directory.name,"operation_id":"op-"+str(len(operations)),"operation_key":key,
             "kind":kind,"effect":effect,"status":"COMPLETED","request":request,"request_sha256":evidence.digest(request),
             "result":result,**{k:experiment[k] for k in ("candidate_sha256","configuration_sha256","inputs_sha256")}}
        envelope={k:row[k] for k in ("experiment_id","operation_id","operation_key","candidate_sha256","configuration_sha256","inputs_sha256","request_sha256")}
        content=evidence.canonical({**envelope,"label":"result","payload":result})
        path=directory/"execution-evidence"/(row["operation_id"]+".json");path.write_bytes(content);path.chmod(0o600)
        row["evidence_refs"]=[{"path":str(path),"sha256":hashlib.sha256(content).hexdigest(),"bytes":len(content),"label":"result"}]
        operations.append(row)
        return row
    for case in seed["bindings"]["cases"]:
        label=case["label"]
        operation(label+".initial","OBSERVE_INITIAL","READ",{"status":"READY"})
        operation(label+".submit","PRODUCT_REQUEST","WRITE",{"status":202,"response":{"job_id":label+"-j1"}})
        operation(label+".observe.j1.1","OBSERVE_JOB","READ",{"terminal":True,"protocol_status":"VALID","gaps":[]},{"job_id":label+"-j1"})
        for suffix,kind in (("dispatch","SEND_USAGE"),("receive","RECEIVE_USAGE"),("reconcile","RECONCILE_USAGE"),("seal","SEAL_COVERAGE")):
            operation(label+"."+suffix,kind,"WRITE",{"recorded":True})
        operation(label+".aggregate.1","OBSERVE_AGGREGATE","READ",{"status":"AGGREGATE_VISIBLE"})
        operation(label+".retry","PRODUCT_REQUEST","WRITE",{"status":202,"response":{"job_id":label+"-j1","reused":True}})
        operation(label+".reevaluate","PRODUCT_REQUEST","WRITE",{"status":202,"response":{"job_id":label+"-j2"}})
        operation(label+".observe.j2.1","OBSERVE_JOB","READ",{"terminal":True,"protocol_status":"VALID","gaps":[]},{"job_id":label+"-j2"})
        operation(label+".observe.old","READ_OLD_SNAPSHOT","READ",{"original":"still present"},{"job_id":label+"-j1"})
    snapshot={"experiment":experiment,"operations":operations,"observed_at":"2026-12-04T00:00:00+00:00",
              "ledger_cut":{"event_count":72,"last_event_id":72}}
    return snapshot,seed,seed_sha,{"basis":basis},directory,"a"*40


class LiveEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name).resolve()
        self.patch=patch.object(evidence,"ROOT",self.root);self.patch.start()
        self.addCleanup(self.temp.cleanup);self.addCleanup(self.patch.stop)
        self.args=fixture(self.root)

    def test_complete_originals_build_input_without_trusting_any_pass_summary(self):
        snapshot,*_=self.args
        before=deepcopy(snapshot)
        request,provenance=evidence.assemble_request(*self.args)
        self.assertEqual(len(request["cases"]),2)
        self.assertEqual(provenance["verified_operations"],24)
        self.assertEqual(provenance["verified_evidence_files"],24)
        self.assertFalse(provenance["current_deployment_freshness_established"])
        self.assertNotIn("verdict",request)
        self.assertEqual(snapshot,before)

    def test_protected_plan_requires_original_first_submit_evidence_before_http_or_result(self):
        from pristine_submit import POLICY_DIGEST, _identity

        with self.assertRaisesRegex(evidence.EvidenceError, "FIRST_SUBMIT_ORIGINAL_MISSING"):
            evidence.assemble_request(*self.args, first_submit_policy=POLICY_DIGEST)
        snapshot, seed, _, binding, directory, _ = self.args
        for case in seed["bindings"]["cases"]:
            submit = next(op for op in snapshot["operations"] if op["operation_key"] == case["label"] + ".submit")
            identity, _ = _identity(binding["basis"], case)
            payload = {**identity, "snapshot_present": False, "observed_at": "2026-12-04T00:00:00+00:00"}
            envelope = {field: submit[field] for field in ("operation_id", "operation_key", "experiment_id",
                        "candidate_sha256", "configuration_sha256", "inputs_sha256", "request_sha256")}
            content = evidence.canonical({**envelope, "label": "first_submit_prerequisite", "payload": payload})
            path = directory / "execution-evidence" / (case["label"] + "-first-submit.json")
            path.write_bytes(content)
            path.chmod(0o600)
            submit["evidence_refs"].insert(0, {"path": str(path), "label": "first_submit_prerequisite",
                "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()})
        request, _ = evidence.assemble_request(*self.args, first_submit_policy=POLICY_DIGEST)
        self.assertEqual(len(request["cases"]), 2)
        submit["evidence_refs"].reverse()
        with self.assertRaisesRegex(evidence.EvidenceError, "FIRST_SUBMIT_PROOF_ORDER"):
            evidence.assemble_request(*self.args, first_submit_policy=POLICY_DIGEST)

    def test_candidate_or_seed_substitution_is_rejected(self):
        for index,value in ((2,"b"*64),(5,"b"*40)):
            args=list(self.args);args[index]=value
            with self.assertRaisesRegex(evidence.EvidenceError,"BINDING_MISMATCH"):
                evidence.assemble_request(*args)

    def test_unknown_operation_never_reuses_an_older_success_report(self):
        for status in ("UNKNOWN","DISPATCHED","RESERVED","FAILED"):
            args=deepcopy(self.args);args[0]["operations"][0]["status"]=status
            with self.assertRaisesRegex(evidence.EvidenceError,"UNRESOLVED_OPERATION"):
                evidence.assemble_request(*args)

    def test_database_result_must_equal_an_original_result_receipt(self):
        args=deepcopy(self.args);args[0]["operations"][0]["result"]={"status":"FAKE"}
        with self.assertRaisesRegex(evidence.EvidenceError,"RESULT_NOT_WITNESSED"):
            evidence.assemble_request(*args)

    def test_completed_reconciliation_requires_linked_readonly_operation_and_originals(self):
        args=deepcopy(self.args);snapshot=args[0];parent=snapshot["operations"][0]
        child={**deepcopy(parent),"operation_id":"reconcile-observation","operation_key":"reconcile.original",
               "kind":"reconcile","effect":"READ","request":{"operation_id":parent["operation_id"],"observation":{"method":"GET"}},
               "result":{"outcome":"COMPLETED","result":parent["result"]}}
        child["request_sha256"]=evidence.digest(child["request"])
        def write_ref(op,label,payload):
            envelope={k:op[k] for k in ("experiment_id","operation_id","operation_key","candidate_sha256","configuration_sha256","inputs_sha256","request_sha256")}
            content=evidence.canonical({**envelope,"label":label,"payload":payload})
            path=args[4]/"execution-evidence"/(op["operation_id"]+"-"+label+".json")
            path.write_bytes(content);path.chmod(0o600)
            return {"path":str(path),"label":label,"bytes":len(content),"sha256":hashlib.sha256(content).hexdigest()}
        child["evidence_refs"]=[write_ref(child,"result",child["result"])]
        parent["evidence_refs"]=[write_ref(parent,"reconciliation",{"reason":"read original operation",
            "observation_operation":child["operation_id"],"observation_evidence":child["evidence_refs"],"observed":child["result"]}),
            *child["evidence_refs"]]
        parent["unknown_receipt"]={"error":"connection lost"}
        snapshot["operations"].append(child)
        request,provenance=evidence.assemble_request(*args)
        self.assertEqual(len(request["cases"]),2)
        self.assertEqual(provenance["verified_operations"],25)
        self.assertEqual(parent["unknown_receipt"],{"error":"connection lost"})
        child["effect"]="WRITE"
        with self.assertRaisesRegex(evidence.EvidenceError,"RESULT_NOT_WITNESSED"):
            evidence.assemble_request(*args)

    def test_another_operations_identical_payload_cannot_replace_its_own_original(self):
        args=deepcopy(self.args);operations=args[0]["operations"]
        # 两个 initial 的结果都是 READY，但原件拥有者不同，不能互换。
        operations[0]["evidence_refs"]=deepcopy(operations[12]["evidence_refs"])
        with self.assertRaisesRegex(evidence.EvidenceError,"RESULT_NOT_WITNESSED"):
            evidence.assemble_request(*args)

    def test_missing_phase_and_wrong_job_request_are_not_complete_inputs(self):
        args=deepcopy(self.args)
        args[0]["operations"]=[op for op in args[0]["operations"] if op["operation_key"]!="late_usage.seal"]
        with self.assertRaisesRegex(evidence.EvidenceError,"STAGE_MISSING"):
            evidence.assemble_request(*args)
        args=deepcopy(self.args);args[0]["operations"][0]["request"]={"label":"other"}
        with self.assertRaisesRegex(evidence.EvidenceError,"OPERATION_BINDING_MISMATCH"):
            evidence.assemble_request(*args)

    def test_evidence_cannot_escape_experiment_or_silently_change_on_disk(self):
        args=deepcopy(self.args);ref=args[0]["operations"][0]["evidence_refs"][0]
        ref["path"]=str(self.root/"other.json")
        with self.assertRaisesRegex(evidence.EvidenceError,"EVIDENCE_SCOPE_MISMATCH"):
            evidence.assemble_request(*args)
        ref=self.args[0]["operations"][0]["evidence_refs"][0]
        Path(ref["path"]).write_bytes(b'{}')
        with self.assertRaisesRegex(evidence.EvidenceError,"EVIDENCE_DIGEST_MISMATCH"):
            evidence.assemble_request(*self.args)

    def test_symlink_or_public_file_is_not_private_evidence(self):
        path=self.root/"private";path.write_bytes(b'{}');path.chmod(0o600)
        link=self.root/"link";link.symlink_to(path)
        with self.assertRaisesRegex(evidence.EvidenceError,"PATH_INVALID"):
            evidence.read_private(link)
        path.chmod(0o644)
        with self.assertRaisesRegex(evidence.EvidenceError,"PRIVATE_FILE_REQUIRED"):
            evidence.read_private(path)


if __name__ == "__main__":
    unittest.main()
