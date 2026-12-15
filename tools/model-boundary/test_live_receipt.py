"""按需在已构建的模型出口镜像内执行。一张合成工单最多发起一次本地推理，两次通过 HTTP 重读。

启动者设置 EGAP_TEST_OUTLET_MODEL、EGAP_TEST_OUTLET_MODEL_DIGEST。其余身份和凭据仅在本测试内生成。
故障只注入第一次推理后的 tags 读取；原推理和下一次权重核对都使用生产 LocalProvider。
"""
import http.client
import json
import os
import secrets
import socket
import tempfile
import threading
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

from proxy import LocalProvider, Outlet, digest, encode, handler, parse


class FirstPostIdentityReadUnavailable(LocalProvider):
    def __init__(self):
        self.posts = 0
        self.injected = False

    def request(self, method, path, raw=None, **limits):
        if method == "POST":
            self.posts += 1
            if self.posts > 1:
                raise AssertionError("LIVE_CALL_BUDGET_EXCEEDED")
        elif self.posts and not self.injected:
            self.injected = True
            raise socket.gaierror("injected after the actual provider response")
        return super().request(method, path, raw, **limits)


@contextmanager
def serving(outlet):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler(outlet)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join(3)


def request(port, method, path, token, operation, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=110)
    try:
        conn.request(method, path, body, {"Authorization":"Bearer " + token, "Content-Type":"application/json",
                                         "X-EGAP-Model-Operation":operation})
        result = conn.getresponse()
        return result.status, result.read()
    finally:
        conn.close()


@unittest.skipUnless(os.environ.get("EGAP_TEST_OUTLET_MODEL"), "requires an explicitly selected local model outlet image")
class LiveOutletRecovery(unittest.TestCase):
    def test_reply_bytes_and_second_identity_check_survive_a_server_restart(self):
        model = os.environ["EGAP_TEST_OUTLET_MODEL"]
        config = {"deployment_id":"evid-sut-" + uuid4().hex[:12], "model_name":model,
                  "model_digest":os.environ["EGAP_TEST_OUTLET_MODEL_DIGEST"], "max_calls":1, "max_output_tokens":128,
                  "product_token":secrets.token_urlsafe(32), "observer_token":secrets.token_urlsafe(32),
                  "expires_at":(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat()}
        schema = {"type":"object","properties":{"received":{"type":"boolean"}},"required":["received"],"additionalProperties":False}
        body = encode({"model":model,"stream":False,"temperature":0,"max_tokens":32,
                       "response_format":{"type":"json_schema","json_schema":{"name":"operational_receipt","schema":schema}},
                       "messages":[{"role":"system","content":"Acknowledge synthetic receipt requests in JSON."},
                                   {"role":"user","content":"A synthetic test receipt has arrived. Acknowledge receipt."}]})
        operation = uuid4().hex
        provider = FirstPostIdentityReadUnavailable()
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / "calls.sqlite"
            def post(port):
                return request(port,"POST","/v1/chat/completions",config["product_token"],operation,body)
            with serving(Outlet(config,db,provider=provider)) as port:
                first = post(port)
                self.assertEqual(first[0],200)
                self.assertEqual(post(port),first)
            restored = Outlet(config,db,provider=provider)
            restored.recover()
            with serving(restored) as port:
                self.assertEqual(post(port),first)
                status, original = request(port,"GET","/v1/operations/"+operation,config["observer_token"],operation)
        self.assertEqual(status,200)
        evidence = parse(original)
        record = evidence["operation"]
        self.assertEqual(record["state"],"COMPLETE")
        self.assertEqual((record["request_sha256"],record["response_sha256"]), (digest(body),digest(first[1])))
        self.assertEqual([row["outcome"] for row in record["post_identity_checks"]],["TRANSIENT_FAILURE","MATCHED"])
        self.assertEqual(parse(record["model_after"])["digest"],config["model_digest"])
        self.assertEqual((provider.posts,evidence["budget"]["reserved_calls"]),(1,1))
        print(json.dumps({"scope":"ISOLATED_LIVE_MODEL_OUTLET_RECOVERY","model":model,"digest":config["model_digest"],
              "provider_posts":provider.posts,"reserved_calls":evidence["budget"]["reserved_calls"],"replays":2,
              "identity_checks":[i["outcome"] for i in record["post_identity_checks"]],
              "response_sha256":record["response_sha256"],"identical_replies":True,"final_eligible":False}),flush=True)


if __name__ == "__main__":
    unittest.main()
