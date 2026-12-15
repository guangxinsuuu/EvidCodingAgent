"""等待调查的归属、时点与脱敏边界。原生联调另由已关闭的许可和回执验证。"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from copy import deepcopy
from hashlib import sha256
import unittest

from github_r6_replay_job_gap import last_poll_observation, project_waiting_job, wire_digest
from phase_evidence import EvidenceError, digest
from saas_r6_post_reevaluation_replay import SCOPE_KEYS


def example():
    model = {"name":"registered-model", "digest":"b"*64}
    basis = {"experiment_id":"gap-test", "candidate":{"sut_commit":"c"*40,"deployment_id":"gap-test-deployment"},"model":{"model":model}}
    case = {k:"case-"+k for k in SCOPE_KEYS}
    job = {"job_id":"a"*32,"ticket_id":"private-ticket","ticket_revision":2,"tenant_id":case["tenant_id"],"status":"PROCESSING"}
    ticket = {"tenant_id":job["tenant_id"],"ticket_id":job["ticket_id"],"revision":job["ticket_revision"]}
    request = json.dumps({"model":model["name"],"messages":[{}, {"content":json.dumps({"ticket":ticket})}]})
    response = '{"private":"raw-reply"}'
    op = {"operation_id":job["job_id"],"request_text":request,"request_sha256":sha256(request.encode()).hexdigest(),
          "response_text":response,"response_sha256":sha256(response.encode()).hexdigest(),"upstream_status":200,"state":"UNKNOWN",
          "model_before":json.dumps(model),"model_after":None,"error_code":"gaierror"}
    outer = {"schema_version":1,"authority":"LOCAL_MODEL_OUTLET_NOT_BUSINESS_ORACLE","model_name":model["name"],"model_digest":model["digest"],
             "deployment_id":basis["candidate"]["deployment_id"],"operation":op}
    receipt = {"http_status":200,"response":outer,"response_sha256":digest(outer)}
    observed = {"experiment_id":basis["experiment_id"],"candidate_sha":basis["candidate"]["sut_commit"],"deployment_binding":basis,
                "scope":case,"requested_job_id":job["job_id"],"wait_status":"WAITING","job_state":"PROCESSING","result":{"job":job},
                "observed_at":"2026-01-11T12:28:00+00:00","model_originals":[receipt]}
    return basis,case,job["job_id"],observed


class WaitingJobOriginalTests(unittest.TestCase):
    def test_http_success_keeps_unknown_and_does_not_export_job_ticket_or_text(self):
        args = example()
        result = project_waiting_job(*args)
        outlet = result["model_outlet"]
        self.assertEqual((outlet["upstream_http_status"],outlet["state"],outlet["before_identity"],outlet["after_identity"]),
                         (200,"UNKNOWN","MATCHED","UNOBSERVED"))
        text = json.dumps(result)
        for private in ("raw-reply","private-ticket",args[2],"request_text","response_text","case-tenant_id"):
            self.assertNotIn(private,text)

    def test_changed_request_bytes_operation_or_ticket_cannot_satisfy_the_observation(self):
        for field,value in [("response_sha256","0"*64),("operation_id","e"*32),("ticket_id","other")]:
            with self.subTest(field=field), self.assertRaises(EvidenceError):
                basis,case,job,observed = example()
                receipt=observed["model_originals"][0]; op=receipt["response"]["operation"]
                if field == "ticket_id":
                    request=json.loads(op["request_text"]); message=request["messages"][1]; context=json.loads(message["content"])
                    context["ticket"][field]=value; message["content"]=json.dumps(context); op["request_text"]=json.dumps(request)
                    op["request_sha256"]=sha256(op["request_text"].encode()).hexdigest()
                else:
                    op[field]=value
                receipt["response_sha256"]=digest(receipt["response"])
                project_waiting_job(basis,case,job,observed)

    def test_absent_outlet_immutable_scope_and_actual_wait_are_distinct(self):
        basis,case,job,observed=example()
        missing=deepcopy(observed); missing["model_originals"]=[{"http_status":404}]
        self.assertIsNone(project_waiting_job(basis,case,job,missing)["model_outlet"])
        for field,value in (("scope",{}),("experiment_id","neighbor"),("wait_status","DONE"),("candidate_sha","f"*40)):
            with self.subTest(field=field), self.assertRaises(EvidenceError):
                project_waiting_job(basis,case,job,{**observed,field:value})

    def test_response_and_before_identity_do_not_establish_completion(self):
        basis,case,job,observed=example()
        receipt=observed["model_originals"][0]
        receipt["response"]["operation"]["state"]="COMPLETE"
        receipt["response_sha256"]=digest(receipt["response"])
        with self.assertRaisesRegex(EvidenceError,"COMPLETION_UNSUPPORTED"):
            project_waiting_job(basis,case,job,observed)
        for status in (True, None, "200", 600):
            with self.subTest(status=status), self.assertRaisesRegex(EvidenceError,"STATUS_INVALID"):
                project_waiting_job(basis,case,job,{**observed,"model_originals":[{"http_status":status}]})

    def test_binary_reply_can_only_use_one_representation_and_the_saved_byte_digest(self):
        op={"response_text":None,"response_base64":"/wA=","response_sha256":sha256(bytes([255,0])).hexdigest()}
        self.assertEqual(wire_digest(op,"response"),op["response_sha256"])
        for field,value in (("response_text","replacement"),("response_base64","not base64"),("response_sha256","e"*64)):
            with self.subTest(field=field), self.assertRaises(EvidenceError):
                wire_digest({**op,field:value},"response")

    def test_last_poll_has_its_own_named_and_hashed_original(self):
        with TemporaryDirectory() as directory:
            refs=[]
            for seq in (1,2):
                path=Path(directory).resolve()/str(seq)
                raw=json.dumps({"payload":{"seq":seq}}).encode()
                path.write_bytes(raw); path.chmod(0o600)
                refs.append({"label":"business_observation","path":str(path),"sha256":sha256(raw).hexdigest()})
            op={"result":{"seq":2,"wait_status":"WAITING"},"evidence_refs":refs}
            self.assertEqual(last_poll_observation(op),op["result"])
            for changed in (refs[:1],[],[{**refs[-1],"sha256":"d"*64}]):
                with self.subTest(refs=len(changed)), self.assertRaises(EvidenceError):
                    last_poll_observation({**op,"evidence_refs":changed})
