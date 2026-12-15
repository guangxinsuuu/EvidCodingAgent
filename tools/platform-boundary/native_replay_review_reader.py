"""为本机 QA 工作台安装单个原生复核 Run 的 PostgreSQL 只读视图与访问身份。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import subprocess
from urllib.parse import quote, urlsplit, urlunsplit
from uuid import UUID

import psycopg
from psycopg import sql

from phase_evidence import ROOT, digest, read_private, require


def install_file(path: Path, data: bytes) -> bytes:
    """先落完整的 0600 文件，再用硬链接独占发布。重复安装读取获胜者，避免换密码或覆盖他人配置。"""
    fd, raw = tempfile.mkstemp(dir=path.parent, prefix=".review-install-")
    stage = Path(raw)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        try:
            os.link(stage, path)
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        except FileExistsError:
            pass
        return read_private(path, limit=16384)
    finally:
        stage.unlink(missing_ok=True)


def local_url(value):
    parsed = urlsplit(value)
    require(parsed.scheme in {"postgres", "postgresql"} and parsed.hostname == "127.0.0.1" and parsed.port and
            parsed.path not in {"", "/"} and not parsed.query and not parsed.fragment, "NATIVE_REVIEW_LOCAL_DATABASE_REQUIRED")
    return parsed


def install(config: Path, run_id: UUID, tenant: str, reviewer: str, postgres_container: str | None = None):
    """受信安装器验证已登记的 Graph 与原件摘要。浏览器拿到的身份只可查询该 Run 的两个视图。"""
    require(config.is_absolute() and config.resolve() == config and config.is_relative_to(ROOT / "artifacts") and
            all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", field) for field in (tenant, reviewer)), "NATIVE_REVIEW_SCOPE_INVALID")
    settings = json.loads(read_private(config, limit=16384))
    require(settings.get("schema_version") in {3, 4} and re.fullmatch(r"[a-f0-9]{64}", settings["expected_readback_sha256"]),
            "NATIVE_REVIEW_GRAPH_INSTALL_REQUIRED")
    admin = read_private(Path(settings["runtime_ledger_dsn_file"]), limit=16384).decode().strip()
    database = local_url(admin)
    schema = "egap_replay_" + run_id.hex
    role = "qa_replay_" + run_id.hex
    folder = config.parent
    credential = folder / (role + ".private")
    installed = folder / (role + ".private.json")
    access = {"schema_version": 2, "run_id": str(run_id), "readback_sha256": settings["expected_readback_sha256"],
              "tenant_id": tenant, "reviewer_actor_id": reviewer, "comparison_config_file": settings["comparison_config_file"],
              "review_reader_dsn_file": str(credential)}
    with psycopg.connect(admin, connect_timeout=4) as conn:
        conn.execute("SET LOCAL lock_timeout='4s'")
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 96513))", (schema,))
        row = conn.execute("SELECT bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=%s", (run_id,)).fetchone()
        require(row and digest(row[0]) == row[1] and row[0].get("scope") == "LOCAL_NATIVE_REPLAY_OBSERVATION" and
                row[0]["authorized_manifest"]["sha256"] == settings["expected_readback_sha256"] and row[2]["run_id"] == str(run_id),
                "NATIVE_REVIEW_GRAPH_BINDING_CHANGED")
        exists_role, exists_schema = conn.execute("SELECT to_regrole(%s) IS NOT NULL,to_regnamespace(%s) IS NOT NULL",
                                                   (role, schema)).fetchone()
        require((not exists_schema or exists_role) and (not exists_role or credential.is_file()), "NATIVE_REVIEW_INSTALL_CONFLICT")
        if installed.exists():
            require(json.loads(read_private(installed, limit=16384)) == access, "NATIVE_REVIEW_ASSIGNMENT_CHANGED")
        # 凭据先封存。事务提交后，即使进程在写工作台配置之前退出也能用同一角色恢复。
        fresh = urlunsplit((database.scheme, f"{role}:{quote(secrets.token_urlsafe(32), safe='')}@127.0.0.1:{database.port}",
                            database.path, "", ""))
        scoped_dsn = install_file(credential, fresh.encode()).decode().strip()
        reader = local_url(scoped_dsn)
        require(reader.username == role and reader.password and reader.port == database.port and reader.path == database.path,
                "NATIVE_REVIEW_READER_IDENTITY_CHANGED")
        if not exists_role:
            create = sql.SQL("CREATE ROLE {} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD {}").format(
                sql.Identifier(role), sql.Literal(reader.password))
            if postgres_container is None:
                conn.execute(create)
            else:
                # 仅显式选择本机 PG 容器时使用其本机身份创建登录，Runtime 连接继续只负责自己数据库里的视图。
                require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,62}", postgres_container) and
                        re.fullmatch(r"/[a-zA-Z0-9_]+", database.path), "NATIVE_REVIEW_POSTGRES_SCOPE_INVALID")
                port = subprocess.run(["docker", "port", postgres_container, "5432/tcp"], capture_output=True, text=True, timeout=5, check=True)
                require(port.stdout.strip() == f"127.0.0.1:{database.port}", "NATIVE_REVIEW_POSTGRES_SCOPE_INVALID")
                command = ["docker", "exec", "-i", postgres_container, "sh", "-c",
                           'exec psql -X -w -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"', "psql", database.path[1:]]
                # 密码只经 stdin 输入数据库；输出和异常均不包含语句或连接信息。
                created = subprocess.run(command, input=create.as_string(conn)+";", capture_output=True, text=True, timeout=10)
                require(created.returncode == 0, "NATIVE_REVIEW_READER_CREATE_FAILED")
        if not exists_schema:
            if exists_role:
                with psycopg.connect(scoped_dsn, connect_timeout=4) as existing:
                    require(existing.execute("SELECT current_user").fetchone()[0] == role, "NATIVE_REVIEW_READER_IDENTITY_CHANGED")
            scope = sql.Identifier(schema)
            conn.execute(sql.SQL("CREATE SCHEMA {}").format(scope))
            conn.execute(sql.SQL("CREATE VIEW {}.review_run WITH (security_barrier=true) AS "
                                 "SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id={}").format(scope, sql.Literal(run_id)))
            conn.execute(sql.SQL("CREATE VIEW {}.review_responses WITH (security_barrier=true) AS "
                                 "SELECT run_id,id::text AS operation_id,result->'evidence_response' AS response FROM verify_runtime.operations "
                                 "WHERE run_id={} AND status='COMPLETED' AND proposal->>'action_kind'='PROPOSE_EVIDENCE_RESPONSE'")
                         .format(scope, sql.Literal(run_id)))
            conn.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(scope, sql.Identifier(role)))
            conn.execute(sql.SQL("GRANT SELECT ON {}.review_run,{}.review_responses TO {}").format(scope, scope, sql.Identifier(role)))

    with psycopg.connect(scoped_dsn, connect_timeout=4) as observer:
        observer.execute("SET TRANSACTION READ ONLY")
        scope = sql.Identifier(schema)
        rows = observer.execute(sql.SQL("SELECT id,bundle_digest FROM {}.review_run LIMIT 2").format(scope)).fetchall()
        require(rows == [(run_id, row[1])] and not observer.execute("""
            SELECT has_schema_privilege(%s,'CREATE') OR EXISTS (
              SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
              WHERE n.nspname='verify_runtime' AND c.relkind IN ('r','p','f','v','m')
              AND has_any_column_privilege(c.oid,'SELECT, INSERT, UPDATE')
            )""", (schema,)).fetchone()[0], "NATIVE_REVIEW_READER_UNSCOPED")
        require(not observer.execute(sql.SQL("SELECT EXISTS (SELECT 1 FROM {}.review_responses WHERE run_id<>%s)").format(scope),
                                     (run_id,)).fetchone()[0], "NATIVE_REVIEW_READER_UNSCOPED")
    expected = json.dumps(access, ensure_ascii=False).encode()
    require(json.loads(install_file(installed, expected)) == access, "NATIVE_REVIEW_ASSIGNMENT_CHANGED")
    return {"status": "RUN_SCOPED_QA_READER_INSTALLED", "run_id": str(run_id), "workbench_source_file": str(installed)}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--graph-config", type=Path, required=True)
    p.add_argument("--run-id", type=UUID, required=True)
    p.add_argument("--tenant-id", required=True)
    p.add_argument("--reviewer-actor-id", required=True)
    p.add_argument("--postgres-container", help="仅独立本机实验的 PG 容器，可在 Runtime 角色无 CREATEROLE 时建立低权限登录")
    args = p.parse_args()
    try:
        print(json.dumps(install(args.graph_config, args.run_id, args.tenant_id, args.reviewer_actor_id, args.postgres_container)))
    except Exception as error:
        print(json.dumps({"status": "NATIVE_REVIEW_READER_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
