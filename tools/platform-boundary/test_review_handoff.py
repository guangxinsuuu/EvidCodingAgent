"""交接读取边界；业务计划的重编译与拒绝由真实 PG/TS 集成测试另行验证。"""
from datetime import datetime, timezone
from unittest import TestCase
from unittest.mock import MagicMock, patch
from pathlib import Path
from uuid import UUID

import psycopg
import review_handoff as handoff


class ReviewHandoffTests(TestCase):
    def connection(self, *, operations=(), calls=(), missing=False):
        conn = MagicMock()
        answers = [MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock()]
        answers[2].fetchone.return_value = None if missing else {"id": UUID(int=1), "state": {}}
        answers[3].fetchall.return_value = list(operations)
        answers[4].fetchall.return_value = list(calls)
        answers[5].fetchone.return_value = {"at": datetime(2026, 12, 4, tzinfo=timezone.utc)}
        conn.execute.side_effect = answers
        conn.__enter__.return_value = conn
        return conn

    def test_consistent_snapshot_is_readonly_parameterized_and_excludes_credentials(self):
        conn = self.connection()
        run_id = str(UUID(int=1))
        with patch.object(psycopg, "connect", return_value=conn):
            result = handoff.read_review_snapshot("test-private-dsn", run_id)
        self.assertEqual(result["run"]["id"], run_id)
        statements = [call.args[0] for call in conn.execute.call_args_list]
        self.assertEqual(statements[0], "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        self.assertFalse(any("token_hash" in sql or "request_text" in sql for sql in statements))
        self.assertTrue(all(sql.startswith(("SET ", "SELECT ")) for sql in statements))
        for call in conn.execute.call_args_list[2:5]:
            self.assertEqual(call.args[1], (run_id,))
        self.assertNotIn("test-private-dsn", str(result))

    def test_missing_and_oversized_histories_cannot_become_partial_handoffs(self):
        for conn, code in ((self.connection(missing=True), "RUN_NOT_FOUND"),
                           (self.connection(operations=[{}] * 257), "HISTORY_LIMIT"),
                           (self.connection(calls=[{}] * 129), "HISTORY_LIMIT")):
            with self.subTest(code=code), patch.object(psycopg, "connect", return_value=conn):
                with self.assertRaisesRegex(handoff.EvidenceError, code):
                    handoff.read_review_snapshot("test", str(UUID(int=1)))

    def test_wrong_target_revision_rejected_before_database_or_validator(self):
        with patch.object(handoff, "read_private") as read:
            with self.assertRaisesRegex(handoff.EvidenceError, "REVISION_REQUIRED"):
                handoff.load_handoff(None, str(UUID(int=1)), "main", "b" * 40)
            read.assert_not_called()

    def test_source_rejection_has_no_cached_or_partial_handoff_fallback(self):
        response = MagicMock(returncode=2, stdout='{"error_code":"SOURCE_ACCESS_UNAVAILABLE"}')
        with patch.object(handoff.subprocess, "run", return_value=response) as run:
            with self.assertRaisesRegex(handoff.EvidenceError, "SOURCE_ACCESS_UNAVAILABLE"):
                handoff.validate_snapshot({}, {}, [Path("/private/reader.json")])
        self.assertEqual(run.call_count, 1)
        self.assertIn('"source_config_files": ["/private/reader.json"]', run.call_args.kwargs["input"])
        with patch.object(handoff.subprocess, "run") as run:
            with self.assertRaisesRegex(handoff.EvidenceError, "SOURCE_READER_LIMIT"):
                handoff.validate_snapshot({}, {}, [Path("/private/reader.json")] * 5)
            run.assert_not_called()
