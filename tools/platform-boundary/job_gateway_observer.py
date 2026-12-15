"""从已验证的历史工单派生只读查询。两个业务库各有自己的观察时间，调用者不能传入 SQL 或选择主机。"""
from datetime import datetime
from hashlib import sha256
import json
import re

from phase_evidence import digest, read_private, require
# phase_observe 提供现有的、仅使用实验观察身份的产品数据库连接。
from phase_observe import connect
from observe_product import bind_deployment, command
import product


SUPPORT = """
SELECT statement_timestamp() AS observed_at, j.job_id,j.tenant_id,j.ticket_id,j.ticket_revision,
       j.status,j.updated_at,j.draft IS NOT NULL AS has_draft,
       j.lease_owner='awaiting-reconciliation' AS awaits_reconciliation,
       a.outcome AS attempt_state, o.outbox_id IS NOT NULL AS outbox_present, o.dispatched_at
FROM (SELECT 1) AS clock
LEFT JOIN egap_support.support_jobs j ON j.job_id=%s AND j.tenant_id=%s AND j.ticket_id=%s AND j.ticket_revision=%s
LEFT JOIN egap_support.support_dispatch_outbox o ON o.job_id=j.job_id
LEFT JOIN egap_support.support_job_attempts a ON a.job_id=j.job_id AND a.attempt_id=j.current_attempt_id
"""
GATEWAY = """
SELECT statement_timestamp() AS observed_at,c.job_id,c.request_body,c.request_sha256,c.config_sha256,c.execution_mode,
       c.state,c.updated_at,c.draft IS NOT NULL AS has_draft,c.receipt IS NOT NULL AS has_receipt
FROM (SELECT 1) AS clock LEFT JOIN egap_gateway.calls c ON c.job_id=%s AND c.request_body->>'tenant_id'=%s
       AND c.request_body->>'ticket_id'=%s AND c.request_body->'ticket_revision'=to_jsonb(%s::bigint)
"""
QUERIES = {"support":SUPPORT, "gateway":GATEWAY}
KEYS = ("job_id","tenant_id","ticket_id","ticket_revision")


def live_binding(target):
    """重新核对容器、Git 对象、实际镜像和 SQL 端口。使用独立部署的只读 observer，无需刷新部署回执。"""
    basis = target["basis"]
    frozen = basis["candidate"]
    directory = product.registered_directory(frozen["deployment_id"])
    manifest = (directory/"manifest.json").read_bytes()
    require(sha256(manifest).hexdigest()==basis["deployment_manifest_sha256"],"JOB_PROBE_DEPLOYMENT_CHANGED")
    installed = json.loads(manifest)
    receipt = json.loads((directory/"deployment-receipt.json").read_bytes())
    require(all(receipt[k]==installed[k] for k in ("deployment_id","product_revision","product_image_id","infrastructure","compose_sha256")),
            "JOB_PROBE_DEPLOYMENT_CHANGED")
    actual = bind_deployment(receipt,target["product_repo"])
    require(all(actual[k]==v for k,v in frozen.items()),"JOB_PROBE_DEPLOYMENT_CHANGED")
    database = [c for c in receipt["containers"] if c["role"]=="database"]
    require(len(database)==1 and re.fullmatch(r"[0-9a-f]{64}",database[0]["container_id"]), "JOB_PROBE_DATABASE_CHANGED")
    identity = database[0]["container_id"]
    # inspect 只输出核验所需的标识。数据库容器环境变量中可能有口令，不能写到原件。
    fmt = '{{.Id}} {{.Image}} {{.State.Running}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}'
    observed = command(["docker","inspect","--format",fmt,identity]).split()
    require(observed==[identity,installed["infrastructure"]["postgres_image_id"],"true",frozen["deployment_id"],"database"],
            "JOB_PROBE_DATABASE_CHANGED")
    observer = json.loads(read_private(directory/"observer.private.json",limit=16384))
    require(observer["deployment_id"]==frozen["deployment_id"] and observer["username"]=="support_observer" and
            set(observer["databases"])==set(QUERIES) and observer["scope"]=="THIS_SYNTHETIC_DEPLOYMENT_ONLY","JOB_PROBE_READER_DENIED")
    return receipt,observer,identity


def timestamp(value):
    require(isinstance(value,datetime) and value.tzinfo is not None,"JOB_PROBE_TIMESTAMP_INVALID")
    return value.isoformat()


def project(source, job, row, historical_at):
    """校验归属后才发布状态。空查询只说明在该读取时点与范围内没有看见记录。"""
    at=timestamp(row["observed_at"])
    require(row["observed_at"]>=datetime.fromisoformat(historical_at),"JOB_PROBE_TIMESTAMP_INVALID")
    if row["job_id"] is None:
        return {"observed_at":at,"presence":"NOT_VISIBLE_IN_SCOPE"}
    require(row["job_id"]==job["job_id"] and row["updated_at"]<=row["observed_at"] and type(row["has_draft"]) is bool,"JOB_PROBE_SCOPE_CHANGED")
    common={"observed_at":at,"presence":"FOUND","updated_at":timestamp(row["updated_at"]),"has_draft":row["has_draft"]}
    if source=="support":
        require(all(row[k]==job[k] for k in KEYS) and row["status"] in {"QUEUED","PROCESSING","DONE","FAILED"} and
                row["attempt_state"] in {None,"RUNNING","SUCCEEDED","FAILED","UNKNOWN","STALE"} and
                (row["awaits_reconciliation"] is None or type(row["awaits_reconciliation"]) is bool) and
                type(row["outbox_present"]) is bool,"JOB_PROBE_SCOPE_CHANGED")
        return {**common,"state":row["status"],"attempt_state":row["attempt_state"],"awaits_reconciliation":row["awaits_reconciliation"] is True,
                "outbox":"DISPATCHED" if row["dispatched_at"] else "PENDING" if row["outbox_present"] else "NOT_VISIBLE_IN_SCOPE"}
    require(source=="gateway" and row["request_body"]==job and row["request_sha256"]==digest(job) and
            re.fullmatch(r"[0-9a-f]{64}",row["config_sha256"]) and row["execution_mode"]=="LIVE_MODEL" and
            row["state"] in {"STARTED","COMPLETE","FAILED","UNKNOWN"} and type(row["has_receipt"]) is bool,"JOB_PROBE_SCOPE_CHANGED")
    return {**common,"state":row["state"],"has_gateway_receipt":row["has_receipt"],"request_sha256":row["request_sha256"],
            "configuration_sha256":row["config_sha256"]}


def read_service(source, target, historical_at):
    """每次仅执行登记的精确查询。pre/post 核对同一部署，每个 DB 的时点由其自身生成。"""
    require(source in QUERIES,"JOB_PROBE_SOURCE_INVALID")
    receipt,observer,container = live_binding(target)
    with connect(receipt,observer,source) as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        role = conn.execute("""SELECT current_user AS role,current_database() AS db,current_setting('transaction_read_only') AS ro,
            EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname=%s AND c.relkind IN ('r','p','v','f') AND
              (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_any_column_privilege(c.oid,'INSERT,UPDATE'))) AS writable""",
            ("egap_"+source,)).fetchone()
        require(role=={"role":"support_observer","db":source,"ro":"on","writable":False},"JOB_PROBE_READER_DENIED")
        rows=conn.execute(QUERIES[source],tuple(target["job"][k] for k in KEYS)).fetchall()
    require(len(rows)==1,"JOB_PROBE_AMBIGUOUS_ROW")
    require(live_binding(target)[2]==container,"JOB_PROBE_DATABASE_CHANGED")
    return {"source":source,"database_container_sha256":digest(container),"query_sha256":sha256(QUERIES[source].encode()).hexdigest(),
            **project(source,target["job"],rows[0],historical_at)}
