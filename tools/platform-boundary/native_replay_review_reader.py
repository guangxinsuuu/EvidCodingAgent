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


def install_file(path: Path, data: bytes, *, limit: int = 16_384) -> bytes:
    """先落完整的 0600 文件，再用硬链接独占发布。重复安装读取获胜者，避免换密码或覆盖他人配置。"""
    # 在发布前检查大小。若已有获胜者，同一上限也适用于从磁盘读回的字节。
    require(0 < limit <= 131_072 and len(data) <= limit, "PRIVATE_INSTALL_SIZE_LIMIT")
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
        return read_private(path, limit=limit)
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
    gap = settings.get("schema_version") == 6
    services = settings.get("schema_version") == 7
    lookup = settings.get("schema_version") == 8
    require(settings.get("schema_version") in {3, 4, 5, 6, 7, 8} and re.fullmatch(r"[a-f0-9]{64}", settings["expected_readback_sha256"]),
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
    if gap:
        require(settings["side"] in {"baseline","candidate"} and settings["case_label"] in {"late_usage","post_claim_usage"}
                and re.fullmatch(r"[a-f0-9]{64}",settings["expected_witness_sha256"]), "NATIVE_REVIEW_GAP_SCOPE_INVALID")
        access.update(kind="WAITING_JOB_QA",side=settings["side"],case_label=settings["case_label"],
                      expected_witness_sha256=settings["expected_witness_sha256"])
    if services:
        parent_path=Path(settings["job_review_source_file"])
        require(parent_path.is_absolute() and parent_path.resolve()==parent_path and parent_path.is_relative_to(ROOT/"artifacts"),
                "JOB_FOLLOWUP_QA_PARENT_CHANGED")
        parent=json.loads(read_private(parent_path,limit=16384))
        require(parent.get("kind")=="WAITING_JOB_QA" and all(parent[k]==access[k] for k in
            ("tenant_id","reviewer_actor_id","comparison_config_file","readback_sha256")) and
            settings["probe_origin"] in {"OPERATOR_INVESTIGATION","ACCEPTED_AGENT_REQUEST"} and
            re.fullmatch(r"[a-f0-9]{64}",settings["expected_probe_sha256"]),"JOB_FOLLOWUP_QA_PARENT_CHANGED")
        access.update(kind="ORIGINAL_JOB_SERVICES_QA",job_review_source_file=str(parent_path),expected_probe_sha256=settings["expected_probe_sha256"],
                      probe_origin=settings["probe_origin"])
    if lookup:
        require(all(re.fullmatch(r"[a-f0-9]{64}",settings[k]) for k in ("lookup_plan_sha256","lookup_result_sha256")) and
                re.fullmatch(r"[a-f0-9]{40}",settings["lookup_harness_commit"]),"LOOKUP_QA_INSTALL_INVALID")
        access.update(kind="ORIGINAL_KEY_COMPONENT_QA",lookup_profile="R6_ORIGINAL_KEY_COMPONENT_REVIEW_V1",
                      **{k:settings[k] for k in ("lookup_plan_sha256","lookup_result_sha256","lookup_harness_commit")})
    with psycopg.connect(admin, connect_timeout=4) as conn:
        conn.execute("SET LOCAL lock_timeout='4s'")
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 96513))", (schema,))
        row = conn.execute("SELECT bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=%s", (run_id,)).fetchone()
        scope_name="LOCAL_COMPONENT_OBSERVATION" if lookup else "LOCAL_NATIVE_REPLAY_OBSERVATION"
        manifest_key="lookup_result_sha256" if lookup else "expected_probe_sha256" if services else "expected_witness_sha256" if gap else "expected_readback_sha256"
        require(row and digest(row[0]) == row[1] and row[0].get("scope") == scope_name and
                row[0]["authorized_manifest"]["sha256"] == settings[manifest_key]
                and row[2]["run_id"] == str(run_id),
                "NATIVE_REVIEW_GRAPH_BINDING_CHANGED")
        if gap:
            material = row[0]["materials"][0]
            source = json.loads(material["content"])
            require(row[0]["obligation_id"] == "R6:WAITING_FIRST_JOB" and material["kind"] == "NATIVE_REPLAY_JOB_GAP_OBSERVATION" and
                    source["witness_sha256"] == digest({k:v for k,v in source.items() if k != "witness_sha256"}) == access["expected_witness_sha256"] and
                    source["parent_readback_sha256"] == row[0]["source_bundle_sha256"] == access["readback_sha256"] and
                    (source["side"],source["case"]) == (access["side"],access["case_label"]), "NATIVE_REVIEW_GAP_SCOPE_INVALID")
        if services:
            require(row[0]["historical_run_id"]==parent["run_id"] and row[0]["source_bundle_sha256"]==parent["expected_witness_sha256"] and
                    row[0]["obligation_id"]=="R6:ORIGINAL_JOB_RECONCILIATION" and len(row[0]["materials"])==2 and
                    {m["kind"] for m in row[0]["materials"]}=={"NATIVE_SUPPORT_JOB_SNAPSHOT","NATIVE_GATEWAY_CALL_SNAPSHOT"},
                    "JOB_FOLLOWUP_QA_PARENT_CHANGED")
        if lookup:
            material=row[0]["materials"][0];source=json.loads(material["content"]);readback=source.pop("readback_sha256")
            require(len(row[0]["materials"])==1 and material["kind"]=="ORIGINAL_KEY_COMPONENT_OBSERVATIONS" and
                    row[0]["obligation_id"]=="R6:ORIGINAL_OPERATION_KEY_AFTER_REEVALUATION" and row[0]["reviewed_policy"]["policy_id"]==access["lookup_profile"] and
                    digest(source)==readback==material["provenance"]["evidence_sha256"] and source["parent_run_id"]==row[0]["historical_run_id"] and
                    source["candidate_sha"]==row[0]["candidate_sha"] and source["parent_readback_sha256"]==access["readback_sha256"] and
                    source["plan_sha256"]==access["lookup_plan_sha256"] and source["original_result_sha256"]==access["lookup_result_sha256"],
                    "LOOKUP_QA_INSTALL_INVALID")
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
            # 子审查只公开该 Run 成功操作的限定判断。模型原始输出留在 Runtime 账本；页面独立复核公开字段。
            assessment_field="lookup_assessment" if lookup else "job_followup_assessment" if services else "replay_job_gap_assessment" if gap else None
            columns=sql.SQL(",proposal->'payload'->{} AS assessment").format(sql.Literal(assessment_field)) if assessment_field else sql.SQL("")
            conn.execute(sql.SQL("CREATE VIEW {}.review_responses WITH (security_barrier=true) AS "
                                 "SELECT run_id,id::text AS operation_id,result->'evidence_response' AS response{} FROM verify_runtime.operations "
                                 "WHERE run_id={} AND status='COMPLETED' AND proposal->>'action_kind'='PROPOSE_EVIDENCE_RESPONSE'")
                         .format(scope, columns, sql.Literal(run_id)))
            conn.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(scope, sql.Identifier(role)))
            conn.execute(sql.SQL("GRANT SELECT ON {}.review_run,{}.review_responses TO {}").format(scope, scope, sql.Identifier(role)))

    with psycopg.connect(scoped_dsn, connect_timeout=4) as observer:
        observer.execute("SET TRANSACTION READ ONLY")
        scope = sql.Identifier(schema)
        rows = observer.execute(sql.SQL("SELECT id,bundle_digest FROM {}.review_run LIMIT 2").format(scope)).fetchall()
        require(rows == [(run_id, row[1])] and not observer.execute("""
            SELECT current_user<>%s OR has_schema_privilege(%s,'CREATE') OR EXISTS (
              SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
              WHERE (n.nspname='verify_runtime' OR (n.nspname<>%s AND n.nspname ~ '^egap_replay_[0-9a-f]{32}$'))
              AND c.relkind IN ('r','p','f','v','m')
              AND has_any_column_privilege(c.oid,'SELECT, INSERT, UPDATE')
            )""", (role,schema,schema)).fetchone()[0], "NATIVE_REVIEW_READER_UNSCOPED")
        require(not observer.execute(sql.SQL("SELECT EXISTS (SELECT 1 FROM {}.review_responses WHERE run_id<>%s)").format(scope),
                                     (run_id,)).fetchone()[0], "NATIVE_REVIEW_READER_UNSCOPED")
    expected = json.dumps(access, ensure_ascii=False).encode()
    require(json.loads(install_file(installed, expected)) == access, "NATIVE_REVIEW_ASSIGNMENT_CHANGED")
    return {"status": "RUN_SCOPED_QA_READER_INSTALLED", "run_id": str(run_id), "workbench_source_file": str(installed)}


def link_job_gap(parent_file: Path, child_file: Path):
    """在同一位指定 QA 的父审查下登记调查链接。产出新的安装描述，原审查入口可继续照常使用。"""
    require(all(p.is_absolute() and p.resolve()==p and p.is_relative_to(ROOT/"artifacts") for p in (parent_file, child_file)),
            "NATIVE_REVIEW_GAP_SCOPE_INVALID")
    parent = json.loads(read_private(parent_file,limit=16384))
    child = json.loads(read_private(child_file,limit=16384))
    require(parent.get("schema_version") in {2,3,4,5} and "kind" not in parent and child.get("kind") in {"WAITING_JOB_QA","ORIGINAL_JOB_SERVICES_QA","ORIGINAL_KEY_COMPONENT_QA"} and
            parent["run_id"] != child["run_id"] and all(parent[k]==child[k] for k in
            ("tenant_id","reviewer_actor_id","readback_sha256","comparison_config_file")), "NATIVE_REVIEW_GAP_ASSIGNMENT_CHANGED")
    # 后续记录只能挂到同一父审查里已经分配的原工单，不能靠增加一条目录记录扩大 QA 范围。
    services=child["kind"]=="ORIGINAL_JOB_SERVICES_QA"
    if services:
        require(child["job_review_source_file"] in parent.get("job_gap_review_files",[]),"JOB_FOLLOWUP_QA_PARENT_CHANGED")
    if child["kind"]=="ORIGINAL_KEY_COMPONENT_QA":
        # 组件实验可独立挂到原审查，不要求同一工单先出现等待故障；也不能覆盖其他已分配的实验。
        require(parent.get("lookup_component_file",str(child_file))==str(child_file),"LOOKUP_QA_ASSIGNMENT_CHANGED")
        combined={**parent,"schema_version":5,"lookup_component_file":str(child_file)}
    else:
        field="job_followup_files" if services else "job_gap_review_files"
        files = sorted(set([*parent.get(field,[]),str(child_file)]))
        require(1 <= len(files) <= 4, "NATIVE_REVIEW_GAP_SCOPE_INVALID")
        combined = {**parent,"schema_version":5 if parent.get("lookup_component_file") else 4 if services or parent.get("job_followup_files") else 3,field:files}
    path = parent_file.parent / ("qa-replay-with-jobs-"+digest(combined)+".private.json")
    require(json.loads(install_file(path,json.dumps(combined).encode()))==combined,"NATIVE_REVIEW_ASSIGNMENT_CHANGED")
    return str(path)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--graph-config", type=Path, required=True)
    p.add_argument("--run-id", type=UUID, required=True)
    p.add_argument("--tenant-id", required=True)
    p.add_argument("--reviewer-actor-id", required=True)
    p.add_argument("--postgres-container", help="仅独立本机实验的 PG 容器，可在 Runtime 角色无 CREATEROLE 时建立低权限登录")
    p.add_argument("--parent-review-file",type=Path,help="把本次工单调查关联到同一人已获分配的父审查")
    args = p.parse_args()
    try:
        result = install(args.graph_config, args.run_id, args.tenant_id, args.reviewer_actor_id, args.postgres_container)
        if args.parent_review_file:
            result["parent_workbench_source_file"] = link_job_gap(args.parent_review_file, Path(result["workbench_source_file"]))
        print(json.dumps(result))
    except Exception as error:
        print(json.dumps({"status": "NATIVE_REVIEW_READER_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
