"""类型和接收者绑定、原 Git 侧和精确源码范围共同决定可读导航。"""
from hashlib import sha256
import unittest
from tools.registry.caller_navigation import caller_navigation

TARGET = "services/example/src/orders/store.py"
FILE = "services/example/src/orders/service.py"
COMMIT = "b"*40
CALLER = """from .store import Ledger as DB

class Service:
    def __init__(self, db: DB, options):
        self.ledger, self.options = db, options

    def process(self, key):
        original = self.ledger.lookup(key)
        if original:
            return {"job": original["id"]}
        return self.fetch_new(key)
"""


class CallerNavigationTests(unittest.TestCase):
    def locate(self, content=CALLER, **fields):
        material = {"kind":"CANDIDATE_SOURCE", "path":FILE, "material_ref":"candidate:"+FILE,
                    "git_commit":COMMIT, "sha256":sha256(content.encode()).hexdigest(), "content":content, **fields}
        return caller_navigation(TARGET, "candidate", COMMIT,
            [{"scope":"Ledger.lookup", "returned_query_projection":{"lookup":{}}}], [material])

    def test_call_and_direct_return_are_linked_to_exact_git_source(self):
        for text in (CALLER, CALLER.replace("from .store","from orders.store")):
            [hint] = self.locate(text)
            self.assertEqual((hint["caller_scope"],hint["target_scope"],hint["start_line"],hint["end_line"]),("Service.process","Ledger.lookup",8,10))
            self.assertEqual(hint["fragment_sha256"],sha256("\n".join(text.split("\n")[7:10]).encode()).hexdigest())
            self.assertEqual(hint["authority"],"STATIC_SOURCE_WINDOW_ONLY")

    def test_unresolved_receivers_and_other_sources_do_not_get_a_window(self):
        cases = [CALLER.replace(".store","other.store"), CALLER.replace("db: DB","db"),
                 CALLER.replace("self.ledger.lookup","self.other.lookup"), CALLER+"\nDB = Alternative\n",
                 CALLER.replace("original = self.","self.ledger = other\n        original = self."),
                 CALLER.replace("self.ledger,","db = other\n        self.ledger,"),
                 CALLER+"    def process(self, key):\n        return None\n",
                 CALLER.replace("        original = self.ledger.lookup(key)","        def nested():\n            original = self.ledger.lookup(key)"),
                 CALLER.replace("original = self.ledger.lookup(key)",'message = "self.ledger.lookup(key)"')]
        for text in cases:
            with self.subTest(text=text):
                self.assertEqual(self.locate(text),[])
        for fields in ({"git_commit":"a"*40},{"sha256":"0"*64},{"kind":"BASELINE_SOURCE"}):
            self.assertEqual(self.locate(**fields),[])
