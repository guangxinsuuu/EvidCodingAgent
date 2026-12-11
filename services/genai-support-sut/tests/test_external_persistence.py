"""真实PostgreSQL验证外部输入受理与私有备注交付账本。

测试入口 → IntegrationStore.admit → 输入快照/Job/outbox/操作别名事务；
原有Store.complete_job → claim_delivery → finish_delivery验证交付状态转换。
不启动第三方产品，也不把本测试当作跨系统E2E；缺专用DB明确SKIP，不能计为PASS。
"""

from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from contextlib import closing
from copy import deepcopy
from http.client import HTTPConnection
import json
import os
from socket import create_server
from threading import Barrier, Event, Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

import psycopg
from fastapi import FastAPI
from psycopg.rows import dict_row
import uvicorn

from genai_support.business_tools import digest
from genai_support.config import DEFAULT_FIXTURE_PATH
from genai_support.fixtures import load_fixture_bundle
from genai_support.integrations.persistence import ExternalSnapshotTools, IntegrationStore
from genai_support.integrations.routes import mount_integration_routes
from genai_support.integrations.workflow import DisputeService
from genai_support.store import StoreError


TEST_DSN = os.environ.get("EGAP_SUPPORT_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DSN, "requires dedicated real PostgreSQL test database")
class ExternalPersistenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.dsn = TEST_DSN
        # 环境不可达与协议失败分开：只有连接依赖缺失可SKIP，迁移错误必须失败。
        try:
            with psycopg.connect(cls.dsn, connect_timeout=3):
                pass
        except psycopg.OperationalError:
            raise unittest.SkipTest("dedicated PostgreSQL dependency is not ready") from None
        cls.store = IntegrationStore(cls.dsn)
        cls.store.migrate_and_seed(load_fixture_bundle(DEFAULT_FIXTURE_PATH))
        cls.store.migrate()

    def setUp(self) -> None:
        # 每例独立租户/会话，允许与原有Store测试并行，不删除他人实验数据。
        self.tenant = "external-test-" + uuid4().hex
        self.conversation = uuid4().int % 1_000_000_000 + 1
        self.ticket = f"cw:71:{self.conversation}"
        self.context = {
            "source_kind": "CHATWOOT_LAGO",
            "ticket": {"ticket_id": "untrusted-placeholder", "tenant_id": "placeholder", "revision": 77},
            "billing": {"billing_record_id": "lago-invoice:invoice-a"},
            "subscription": {"subscription_id": "lago-sub:subscription-a"},
            "usage": {"units": 0},
        }
        self.receipts = [{"service": "lago", "method": "GET", "path": "/api/v1/invoices/invoice-a",
                          "status": 200, "response_sha256": "a" * 64}]
        self.command = {
            "tenant": self.tenant, "key": "operation-original", "request_sha": digest({"invoice": "invoice-a"}),
            "subject": "synthetic-operator", "account": 71, "conversation": self.conversation,
            "contact": 81, "invoice": "invoice-a", "message_sha": digest({"message": 1}),
            "context": self.context, "receipts": self.receipts,
        }

    def admit(self, **changes):
        return self.store.admit(**{**self.command, **changes})

    def rows(self, sql, arguments=()):
        with psycopg.connect(self.dsn, row_factory=dict_row) as conn:
            return conn.execute(sql, arguments).fetchall()

    def count(self, table: str) -> int:
        # table仅来自下方测试常量；用户输入不参与SQL标识符拼接。
        return self.rows(f"SELECT count(*) AS n FROM egap_support.{table} WHERE tenant_id=%s", (self.tenant,))[0]["n"]

    def complete(self, job: str) -> dict:
        """沿真实Worker完成协议准备可交付Job，不直接SQL伪造DONE。"""
        claim = self.store.claim_job(job, "external-db-test")
        self.assertIsNotNone(claim)
        draft = {"resolution_type": "REFUND_ELIGIBILITY_REVIEW", "ticket_id": claim.ticket_id,
                 "ticket_revision": claim.ticket_revision, "applicable_policy_ref": None,
                 "billing_record_ref": "lago-invoice:invoice-a", "eligibility": "NEEDS_MORE_EVIDENCE",
                 "proposed_action": "REQUEST_INFORMATION", "evidence_refs": ["lago-invoice:invoice-a"],
                 "customer_reply_draft": "真实数据库测试草稿，仍需人工核对资料；未退款。"}
        self.assertTrue(self.store.complete_job(claim, draft))
        return draft

    def concurrent(self, call):
        """同时释放两个真实数据库连接，验证数据库锁而非Python线程锁。"""
        barrier = Barrier(2)

        def invoke(index):
            barrier.wait(timeout=5)
            return call(index)

        with ThreadPoolExecutor(max_workers=2) as executor:
            return list(executor.map(invoke, (0, 1)))

    def test_migration_is_repeatable_and_receipts_are_persistent(self):
        self.store.migrate()
        self.store.observe(self.tenant, self.receipts[0])
        observations = self.rows("SELECT event FROM egap_support.external_api_observations WHERE correlation_id=%s", (self.tenant,))
        self.assertEqual([row["event"] for row in observations], self.receipts)

    def test_acceptance_commits_snapshot_job_outbox_and_operation_together(self):
        original = deepcopy(self.context)
        result = self.admit()
        self.assertFalse(result["reused"])
        reopened = IntegrationStore(self.dsn)
        job = reopened.get_job(self.tenant, result["job_id"])
        self.assertEqual((job["status"], job["ticket_id"], job["ticket_revision"]), ("QUEUED", self.ticket, 1))
        self.assertEqual(self.context, original, "冻结输入不能反向修改调用方快照")
        snapshot = self.rows("SELECT context,source_receipts FROM egap_support.external_inputs WHERE tenant_id=%s", (self.tenant,))[0]
        self.assertEqual(snapshot["context"]["ticket"], {"ticket_id": self.ticket, "tenant_id": self.tenant, "revision": 1})
        self.assertEqual(snapshot["source_receipts"], self.receipts)
        self.assertEqual(self.count("external_operations"), 1)
        self.assertEqual(self.count("external_request_keys"), 1)
        self.assertEqual(self.rows("SELECT count(*) AS n FROM egap_support.support_dispatch_outbox WHERE job_id=%s", (job["job_id"],))[0]["n"], 1)
        self.assertEqual(self.rows("SELECT count(*) AS n FROM egap_support.support_job_events WHERE job_id=%s AND kind='ACCEPTED'", (job["job_id"],))[0]["n"], 1)

    def test_failure_after_outbox_insert_rolls_back_all_acceptance_records(self):
        with patch.object(IntegrationStore, "_event", side_effect=RuntimeError("injected acceptance failure")):
            with self.assertRaisesRegex(RuntimeError, "injected acceptance failure"):
                self.admit()
        for table in ("support_tickets", "external_inputs", "support_jobs", "external_operations", "external_request_keys"):
            with self.subTest(table=table):
                self.assertEqual(self.count(table), 0)
        # outbox以外键关联Job，不能留下没有Job的派发任务。
        orphan_count = self.rows("SELECT count(*) AS n FROM egap_support.support_dispatch_outbox o LEFT JOIN egap_support.support_jobs j USING(job_id) WHERE j.job_id IS NULL")[0]["n"]
        self.assertEqual(orphan_count, 0)

    def test_same_key_concurrent_requests_create_one_job(self):
        results = self.concurrent(lambda _: self.admit())
        self.assertEqual(len({row["job_id"] for row in results}), 1)
        self.assertEqual(sorted(row["reused"] for row in results), [False, True])
        self.assertEqual(self.count("support_jobs"), 1)
        self.assertEqual(self.count("external_inputs"), 1)
        self.assertEqual(self.count("external_operations"), 1)

    def test_same_key_with_different_request_is_rejected_before_revision_changes(self):
        job = self.admit()["job_id"]
        with self.assertRaisesRegex(StoreError, "OPERATION_KEY_CONFLICT"):
            self.admit(request_sha=digest({"invoice": "invoice-b"}), invoice="invoice-b")
        with self.assertRaisesRegex(StoreError, "OPERATION_KEY_CONFLICT"):
            self.store.operation(self.tenant, self.command["key"], "different-request")
        self.assertEqual(self.store.operation(self.tenant, self.command["key"], self.command["request_sha"])["job_id"], job)
        self.assertEqual(self.count("support_jobs"), 1)
        self.assertEqual(self.store.delivery(self.tenant, job)["current_revision"], 1)

    def test_different_keys_same_input_reuse_job_and_alias_cannot_change_request(self):
        original = self.admit()["job_id"]
        alias_sha = digest({"operation": "alias", "invoice": "invoice-a"})
        alias = self.admit(key="operation-alias", request_sha=alias_sha)
        self.assertEqual(alias, {"job_id": original, "reused": True})
        self.assertEqual(self.store.operation(self.tenant, "operation-alias", alias_sha)["job_id"], original)
        self.assertEqual(self.count("support_jobs"), 1)
        self.assertEqual(self.count("external_operations"), 1)
        self.assertEqual(self.count("external_request_keys"), 2)
        with self.assertRaisesRegex(StoreError, "OPERATION_KEY_CONFLICT"):
            self.admit(key="operation-alias", request_sha="changed-alias-request", invoice="invoice-b")
        self.assertEqual(self.count("external_inputs"), 1)

    def test_different_keys_concurrent_same_input_still_create_one_business_job(self):
        results = self.concurrent(lambda index: self.admit(key=f"concurrent-alias-{index}", request_sha=digest({"key": index})))
        self.assertEqual(len({row["job_id"] for row in results}), 1)
        self.assertEqual(sorted(row["reused"] for row in results), [False, True])
        self.assertEqual(self.count("external_operations"), 1)
        self.assertEqual(self.count("external_request_keys"), 2)

    def test_invoice_then_customer_message_changes_increment_revision(self):
        first = self.admit()["job_id"]
        second = self.admit(key="invoice-change", invoice="invoice-b", request_sha="invoice-change")["job_id"]
        third = self.admit(key="message-change", invoice="invoice-b", request_sha="message-change",
                           message_sha=digest({"message": 2}))["job_id"]
        self.assertEqual([self.store.get_job(self.tenant, job)["ticket_revision"] for job in (first, second, third)], [1, 2, 3])
        self.assertEqual(self.store.delivery(self.tenant, first)["current_revision"], 3)
        # 仅下游用量刷新不伪造新的客户操作，既有冻结快照不被悄悄覆盖。
        changed_context = deepcopy(self.context)
        changed_context["usage"]["units"] = 99
        reused = self.admit(key="usage-refresh", invoice="invoice-b", request_sha="usage-refresh",
                            message_sha=digest({"message": 2}), context=changed_context)
        self.assertEqual(reused, {"job_id": third, "reused": True})
        self.assertEqual(self.count("external_inputs"), 3)

    def test_old_completed_job_cannot_claim_delivery_after_input_change(self):
        old = self.admit()["job_id"]
        self.complete(old)
        self.admit(key="changed-invoice", invoice="invoice-b", request_sha="changed-invoice")
        self.assertFalse(self.store.claim_delivery(self.tenant, old))
        self.assertEqual(self.store.delivery(self.tenant, old)["delivery_state"], "PENDING")

    def test_only_one_concurrent_delivery_claim_and_no_unfinished_or_other_tenant_claim(self):
        job = self.admit()["job_id"]
        self.assertFalse(self.store.claim_delivery(self.tenant, job))
        self.complete(job)
        self.assertFalse(self.store.claim_delivery("different-tenant", job))
        claims = self.concurrent(lambda _: self.store.claim_delivery(self.tenant, job))
        self.assertEqual(sorted(claims), [False, True])
        self.assertEqual(self.store.delivery(self.tenant, job)["delivery_state"], "DISPATCHING")
        self.assertFalse(IntegrationStore(self.dsn).claim_delivery(self.tenant, job))

    def test_unknown_is_not_automatically_reclaimed_and_complete_receipt_is_durable(self):
        job = self.admit()["job_id"]
        self.complete(job)
        self.assertTrue(self.store.claim_delivery(self.tenant, job))
        self.store.finish_delivery(self.tenant, job, "UNKNOWN", error="WRITEBACK_RECEIPT_UNKNOWN")
        reopened = IntegrationStore(self.dsn)
        self.assertFalse(reopened.claim_delivery(self.tenant, job))
        self.assertNotIn(job, {row["job_id"] for row in reopened.pending_deliveries()})
        self.assertEqual(reopened.delivery(self.tenant, job)["delivery_state"], "UNKNOWN")
        # 独立对账找到原生消息后可确认COMPLETE；COMPLETE不得被迟到错误覆盖。
        reopened.finish_delivery(self.tenant, job, "COMPLETE", message_id=912345)
        reopened.finish_delivery(self.tenant, job, "UNKNOWN", error="LATE_ERROR")
        row = IntegrationStore(self.dsn).delivery(self.tenant, job)
        self.assertEqual((row["delivery_state"], row["external_message_id"], row["delivery_error"]), ("COMPLETE", 912345, None))
        self.assertFalse(reopened.claim_delivery(self.tenant, job))

    def test_claim_waits_for_ticket_update_and_rechecks_committed_revision(self):
        job = self.admit()["job_id"]
        self.complete(job)
        entered = Event()

        def claim():
            entered.set()
            return self.store.claim_delivery(self.tenant, job)

        # 模拟admit已持工单更新锁。claim必须等事务提交后读新revision；
        # 只在UPDATE...FROM中读取工单快照会错误地绕过此锁取得旧版本资格。
        with ThreadPoolExecutor(max_workers=1) as executor:
            with psycopg.connect(self.dsn) as conn:
                conn.execute("SELECT current_revision FROM egap_support.support_tickets WHERE tenant_id=%s AND ticket_id=%s FOR UPDATE", (self.tenant, self.ticket))
                future = executor.submit(claim)
                self.assertTrue(entered.wait(timeout=5))
                with self.assertRaises(FutureTimeoutError):
                    future.result(timeout=0.2)
                conn.execute("UPDATE egap_support.support_tickets SET current_revision=current_revision+1 WHERE tenant_id=%s AND ticket_id=%s", (self.tenant, self.ticket))
            self.assertFalse(future.result(timeout=5))
        self.assertEqual(self.store.delivery(self.tenant, job)["delivery_state"], "PENDING")

    def test_completion_requires_native_receipt_and_cannot_skip_dispatch(self):
        job = self.admit()["job_id"]
        self.complete(job)
        for invalid in (None, 0, -1, True, "123", 1.5):
            with self.subTest(message_id=invalid):
                with self.assertRaisesRegex(StoreError, "DELIVERY_RECEIPT_REQUIRED"):
                    self.store.finish_delivery(self.tenant, job, "COMPLETE", message_id=invalid)
        self.store.finish_delivery(self.tenant, job, "COMPLETE", message_id=123)
        self.store.finish_delivery(self.tenant, job, "UNKNOWN", error="UNCLAIMED")
        self.assertEqual(self.store.delivery(self.tenant, job)["delivery_state"], "PENDING")
        self.assertTrue(self.store.claim_delivery(self.tenant, job))
        self.store.finish_delivery(self.tenant, job, "COMPLETE", message_id=123)
        self.assertEqual(self.store.delivery(self.tenant, job)["external_message_id"], 123)

    def test_stale_and_failed_terminal_deliveries_cannot_be_revived(self):
        for terminal in ("STALE", "FAILED"):
            with self.subTest(state=terminal):
                job = self.admit(key=terminal, request_sha=terminal, invoice=terminal)["job_id"]
                self.complete(job)
                self.store.finish_delivery(self.tenant, job, terminal, error="EXPECTED_BOUNDARY")
                self.assertFalse(self.store.claim_delivery(self.tenant, job))
                self.store.finish_delivery(self.tenant, job, "COMPLETE", message_id=123)
                self.store.finish_delivery(self.tenant, job, "UNKNOWN", error="LATE_RECONCILIATION")
                row = self.store.delivery(self.tenant, job)
                self.assertEqual((row["delivery_state"], row["external_message_id"], row["delivery_error"]),
                                 (terminal, None, "EXPECTED_BOUNDARY"))

    def test_snapshot_reader_preserves_evidence_and_does_not_fallback(self):
        from genai_support.business_tools import BusinessToolError
        self.admit()
        events = []
        reader = ExternalSnapshotTools(self.dsn, events.append)
        context = reader.collect(self.tenant, self.ticket, 1)
        self.assertEqual(context["billing"], self.context["billing"])
        self.assertEqual(events[0]["source_kind"], "CHATWOOT_LAGO")
        self.assertEqual(events[0]["source_receipt_count"], 1)
        with self.assertRaisesRegex(BusinessToolError, "EXTERNAL_SNAPSHOT_NOT_FOUND"):
            reader.collect("different-tenant", self.ticket, 1)
        self.assertEqual(len(events), 1)

    def refresh(self, parent, context, *, key="explicit-refresh", expected_revision=1, **changes):
        return self.admit(key=key, request_sha=digest({"mode": "REEVALUATE", "parent": parent, "key": key}),
            context=context, parent_job=parent, reevaluation_reason="上游资料更新", expected_revision=expected_revision, **changes)

    def test_explicit_refresh_freezes_new_facts_and_old_request_keeps_old_job(self):
        # J1 已经保存过 OPEN 的商业来源。只用无来源快照，会漏掉更新已有来源字段的回归。
        initial = {**self.context, "commercial_source": {"source_revision": 11, "coverage": {"status": "OPEN"}}}
        old = self.admit(context=initial)["job_id"]
        operation = (self.tenant, self.command["key"], self.command["request_sha"])
        self.assertEqual(self.store.operation(*operation)["job_id"], old)
        old_snapshot = deepcopy(self.rows("SELECT context FROM egap_support.external_inputs WHERE tenant_id=%s", (self.tenant,))[0]["context"])
        context = deepcopy(self.context)
        context["commercial_source"] = {"source_revision": 12, "coverage": {"status": "SEALED"}}
        new = self.refresh(old, context)
        self.assertEqual(new["assessment_status"], "REEVALUATED")
        self.assertNotEqual(old, new["job_id"])
        self.assertEqual(self.store.get_job(self.tenant, new["job_id"])["ticket_revision"], 2)
        row = self.store.delivery(self.tenant, new["job_id"])
        self.assertEqual((row["parent_job_id"], row["reevaluation_reason"]), (old, "上游资料更新"))
        snapshots = self.rows("SELECT context,assessment_source_revision FROM egap_support.external_inputs WHERE tenant_id=%s ORDER BY ticket_revision", (self.tenant,))
        self.assertEqual(snapshots[0]["context"], old_snapshot, "创建 J2 后必须保留 J1 的输入快照")
        self.assertEqual(snapshots[1]["assessment_source_revision"], 12)
        # DisputeService._submit 先走 operation，命中便提前返回。仅重复 admit 会绕过
        # 这条实际路径，也看不到 J2 创建后才发生的旧操作键错绑。
        self.assertEqual(self.store.operation(*operation)["job_id"], old, "普通提交重放须继续指向 J1")
        self.assertEqual(self.admit()["job_id"], old, "原 key 重试必须回原 Job")
        self.assertEqual(self.refresh(old, {**context, "usage": {"units": 999}})["job_id"], new["job_id"], "原刷新 key 不重新读事实")

    def test_http_replay_returns_original_job_after_reevaluation_even_without_sources(self):
        """真实路由 → DisputeService._submit → PostgreSQL 原操作。OIDC 和外部来源在测试边界替换。"""
        body = {"tenant_id": self.tenant, "conversation_id": self.conversation, "invoice_id": self.command["invoice"],
                "operation_key": self.command["key"]}
        subject = self.command["subject"]
        original = {**self.context, "commercial_source": {"source_revision": 11, "coverage": {"status": "OPEN"}}}
        j1 = self.admit(request_sha=digest({**body, "subject": subject}), context=original)["job_id"]
        j2 = self.refresh(j1, {**original, "commercial_source": {"source_revision": 12, "coverage": {"status": "SEALED"}}})
        self.assertEqual(j2["assessment_status"], "REEVALUATED")
        self.assertNotEqual(j2["job_id"], j1)
        service = DisputeService(self.store, {
            "chatwoot": {"base_url": "http://127.0.0.1:58101", "api_token": "test", "account_id": self.command["account"]},
            "lago": {"base_url": "http://127.0.0.1:58102", "api_key": "test"},
            "keycloak": {"issuer": "http://127.0.0.1:58103/realms/test", "client_id": "app", "client_secret": "test"},
            "bindings": {"customers": [{"tenant_id": self.tenant, "chatwoot_account_id": self.command["account"],
                         "chatwoot_contact_id": self.command["contact"], "allowed_subjects": [subject]}],
                         "cases": [{"tenant_id": self.tenant, "conversation_id": self.conversation}]},
        })
        app = FastAPI()
        mount_integration_routes(app, service)
        headers = {"Authorization": "Bearer local-test-identity", "Content-Type": "application/json"}
        identity = SimpleNamespace(subject=subject, tenant_ids=(self.tenant,))
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False, lifespan="off"))
        # 原 key 已有受理回执。即使事实来源暂时无法读取，重放也只依赖原账本。
        with patch.object(service, "authenticate", return_value=identity), \
                patch.object(service, "_clients", side_effect=AssertionError("replay attempted live source reads")) as sources, \
                create_server(("127.0.0.1", 0)) as listener:
            # 使用被测镜像已有的 HTTP Server。测试不引入 httpx 或向外部平台发请求。
            worker = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
            worker.start()
            try:
                with closing(HTTPConnection("127.0.0.1", listener.getsockname()[1], timeout=6)) as client:
                    client.request("POST", "/integrations/disputes", json.dumps(body), headers)
                    response = client.getresponse()
                    self.assertEqual(response.status, 202)
                    self.assertEqual(json.load(response), {"job_id": j1, "reused": True}, "HTTP 重放必须返回 J1 的原受理回执")
                    client.request("POST", "/integrations/disputes", json.dumps({**body, "invoice_id": "invoice-b"}), headers)
                    conflict = client.getresponse()
                    self.assertEqual((conflict.status, json.load(conflict)), (409, {"error_code": "OPERATION_KEY_CONFLICT"}))
            finally:
                server.should_exit = True
                worker.join(6)
            self.assertFalse(worker.is_alive(), "测试只回收本次启动的回环 HTTP 服务")
            sources.assert_not_called()
        self.assertEqual(self.count("support_jobs"), 2)
        self.assertEqual(self.count("external_inputs"), 2)
        snapshots = self.rows("SELECT context #>> '{commercial_source,coverage,status}' AS coverage "
                              "FROM egap_support.external_inputs WHERE tenant_id=%s ORDER BY ticket_revision", (self.tenant,))
        self.assertEqual([row["coverage"] for row in snapshots], ["OPEN", "SEALED"], "HTTP 读取后仍保留 J1 的原快照")
        outbox = self.rows("SELECT count(*) AS n FROM egap_support.support_dispatch_outbox o "
                           "JOIN egap_support.support_jobs j USING(job_id) WHERE j.tenant_id=%s", (self.tenant,))
        self.assertEqual(outbox[0]["n"], 2)
        self.assertEqual(self.count("external_request_keys"), 2)

    def test_refresh_without_new_facts_only_adds_operation_alias(self):
        old = self.admit()["job_id"]
        result = self.refresh(old, self.context)
        self.assertEqual((result["job_id"], result["assessment_status"]), (old, "NO_NEW_FACTS"))
        self.assertEqual(self.count("support_jobs"), 1)
        self.assertEqual(self.count("external_inputs"), 1)

    def test_old_projection_digest_does_not_manufacture_new_business_facts(self):
        old = self.admit()["job_id"]
        with psycopg.connect(self.dsn) as conn:
            conn.execute("UPDATE egap_support.external_inputs SET assessment_facts_sha256=%s WHERE tenant_id=%s", ("old-projection-hash", self.tenant))
        self.assertEqual(self.refresh(old, self.context)["assessment_status"], "NO_NEW_FACTS")
        self.assertEqual(self.count("external_inputs"), 1)

    def test_unrelated_source_revision_and_observation_time_do_not_refresh(self):
        original = {**self.context, "commercial_source": {"source_revision": 1, "contracts": []}, "source_observed_at": "old"}
        old = self.admit(context=original)["job_id"]
        changed = deepcopy(original)
        changed["commercial_source"]["source_revision"] = 9
        changed["source_observed_at"] = "new"
        changed["source_correlation_id"] = "different-observation"
        self.assertEqual(self.refresh(old, changed)["assessment_status"], "NO_NEW_FACTS")

    def test_same_changed_facts_concurrently_create_one_new_assessment(self):
        old = self.admit()["job_id"]
        context = {**self.context, "billing": {**self.context["billing"], "status": "PAID"}}
        results = self.concurrent(lambda index: self.refresh(old, context, key=f"refresh-{index}"))
        self.assertEqual(len({row["job_id"] for row in results}), 1)
        self.assertEqual(sorted(row["reused"] for row in results), [False, True])
        self.assertEqual(self.count("support_jobs"), 2)
        self.assertEqual(self.count("external_inputs"), 2)

    def test_stale_refresh_cannot_overwrite_newer_different_facts(self):
        old = self.admit()["job_id"]
        first = self.refresh(old, {**self.context, "billing": {**self.context["billing"], "status": "PAID"}})["job_id"]
        with self.assertRaisesRegex(StoreError, "ASSESSMENT_REVISION_CONFLICT"):
            self.refresh(old, {**self.context, "billing": {**self.context["billing"], "status": "PAYMENT_UNCONFIRMED"}}, key="stale-read", expected_revision=1)
        self.assertEqual(self.count("support_jobs"), 2)
        self.assertEqual(self.store.delivery(self.tenant, first)["current_revision"], 2)
        self.assertIsNone(self.store.operation(self.tenant, "stale-read", "irrelevant"))

    def test_changed_message_refreshes_even_when_commercial_facts_are_same(self):
        old = self.admit()["job_id"]
        new = self.refresh(old, self.context, message_sha=digest({"message": 2}))
        self.assertFalse(new["reused"])
        self.assertEqual(self.store.get_job(self.tenant, new["job_id"])["ticket_revision"], 2)

    def test_refresh_parent_must_belong_to_same_ticket_and_invoice(self):
        old = self.admit()["job_id"]
        with self.assertRaisesRegex(StoreError, "ASSESSMENT_PARENT_MISMATCH"):
            self.refresh(old, self.context, invoice="different-invoice")
        self.assertEqual(self.count("support_jobs"), 1)


if __name__ == "__main__":
    unittest.main()
