"""业务回执读取与执行权限分离，保留原许可和部署摘要。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile

import psycopg
from psycopg.rows import dict_row

from phase_evidence import read_private, require


def load_result_phase(filename, reader_file):
    """用原配置计算许可身份，观察路径沿用同一 schema 校验并换用另行登记的连接。"""
    from phase_review import load_config

    phase = json.loads(read_private(filename, limit=65536))
    require(isinstance(phase, dict) and isinstance(phase.get("experiment_dsn_file"), str),
            "PHASE_REVIEW_CONFIG_INVALID")
    writer = Path(phase["experiment_dsn_file"])
    require(reader_file.is_absolute() and writer.is_absolute() and reader_file != writer,
            "PHASE_RESULT_DISTINCT_READER_REQUIRED")
    # 原执行配置和摘要保留。复用既有校验器时只给它观察者连接的私有路径。
    with tempfile.TemporaryDirectory(prefix="egap-phase-result-") as directory:
        projected = Path(directory).resolve() / "observer.private.json"
        with open(projected, "xt", opener=lambda file, flags: os.open(file, flags, 0o600)) as stream:
            json.dump({**phase, "experiment_dsn_file": str(reader_file)}, stream)
        return phase, load_config(projected, check_resources=False)


class PhasePermitReader:
    """原许可和操作来自同一只读 PG 快照。该身份只能重建结果。"""

    def __init__(self, reader_file):
        self._dsn = read_private(reader_file, limit=16384).decode().strip()

    def snapshot(self, permit_id):
        with psycopg.connect(self._dsn, row_factory=dict_row, connect_timeout=5,
                             application_name="egap_phase_permit_readonly") as conn:
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            conn.execute("SET LOCAL statement_timeout = '5s'")
            allowed = conn.execute("""
                SELECT NOT (
                  has_schema_privilege('phase_review_permits','CREATE') OR
                  has_schema_privilege('independent_phase_ledger','CREATE') OR EXISTS (
                    SELECT 1 FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid=c.relnamespace
                    WHERE n.nspname IN ('phase_review_permits','independent_phase_ledger') AND c.relkind IN ('r','p','f')
                    AND (has_table_privilege(c.oid,'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
                         OR has_any_column_privilege(c.oid,'INSERT, UPDATE'))
                  )
                ) AS reader_only
            """).fetchone()
            require(allowed["reader_only"] is True, "PHASE_RESULT_OBSERVER_WRITE_PRIVILEGE")
            permit = conn.execute("SELECT * FROM phase_review_permits.permits WHERE id=%s", (permit_id,)).fetchone()
            require(permit is not None, "PERMIT_NOT_FOUND")
            actions = conn.execute("SELECT * FROM phase_review_permits.actions WHERE permit_id=%s "
                                   "ORDER BY operation_key LIMIT 513", (permit_id,)).fetchall()
            require(len(actions) <= 512, "PHASE_RESULT_PERMIT_ACTION_LIMIT")
            return {"permit": permit, "actions": actions}
