"""真实 TCP → 原生 FastAPI → 业务提交 / 参数指纹 → 注册的 C0/C1 查找方法 → PostgreSQL 临时表。"""
from contextlib import closing, contextmanager, nullcontext
from http.client import HTTPConnection
import json
import secrets
import socket
from threading import Thread
import time
from types import SimpleNamespace

import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
import uvicorn
from fastapi import FastAPI

from phase_evidence import digest, read_private, require
from replay_http_probe_source import CASES
from replay_key_probe import FIXTURE, LookupPort, ProductConflict, ROLES, fingerprint_tables, product_method
from replay_key_probe_plan import MIGRATIONS, STAGES, fingerprint


def command(case):
    """合同要求两个键分别按照各自受理时的请求重放；更换发票保留原键构成指纹冲突对照。"""
    return {"tenant_id":"test-company","conversation_id":20,"invoice_id":"other-invoice" if case=="CONFLICTING_INVOICE" else "test-invoice",
            "operation_key":"alias" if case=="DUPLICATE_INPUT_ALIAS" else "original"}


@contextmanager
def app_server(app):
    """socket 先绑定回环随机端口，再交给 Uvicorn，避免探测端口与实际监听之间的竞态。"""
    with closing(socket.socket()) as listener:
        listener.bind(("127.0.0.1",0))
        server = uvicorn.Server(uvicorn.Config(app,log_level="critical",access_log=False,lifespan="off",timeout_keep_alive=1))
        thread = Thread(target=server.run,kwargs={"sockets":[listener]},daemon=True)
        thread.start()
        try:
            deadline = time.monotonic()+4
            while thread.is_alive() and not server.started and time.monotonic()<deadline:
                time.sleep(.01)
            require(server.started,"HTTP_REPLAY_SERVER_UNAVAILABLE")
            yield listener.getsockname()[1]
        finally:
            server.should_exit = True
            thread.join(5)
            require(not thread.is_alive(),"HTTP_REPLAY_SERVER_STOP_UNCONFIRMED")


def product_service(conn, sql, method, caller, token, budget):
    from genai_support.integrations.http import IntegrationError
    from genai_support.integrations.workflow import DisputeService
    from genai_support.store import StoreError
    trace = {"identities":0,"lookups":[]}
    class IdentityFixture:
        def authenticate(self, value):
            trace["identities"] += 1
            if not secrets.compare_digest(token,value):
                raise IntegrationError("UNAUTHORIZED",401)
            return SimpleNamespace(subject="same-person",tenant_ids=("test-company",))
    class StorePort:
        def operation(self, tenant, key, request_sha):
            port = LookupPort(conn,sql)
            trace["lookups"].append({"request_sha256":request_sha,"queries":port.calls})
            try:
                def bounded_query(query,args):
                    require(budget["remaining"]>0,"HTTP_REPLAY_SELECT_BUDGET_EXHAUSTED")
                    budget["remaining"]-=1
                    return port.execute(query,args)
                query_port=SimpleNamespace(execute=bounded_query)
                return method(SimpleNamespace(_transaction=lambda:nullcontext(query_port)),tenant,key,request_sha)
            except ProductConflict as exc:
                require(exc.args==("OPERATION_KEY_CONFLICT",),"HTTP_REPLAY_UNKNOWN_STORE_ERROR")
                raise StoreError("OPERATION_KEY_CONFLICT") from None
    # 本次验证既有键的受理回复。身份替身只生成一个实验主体；客户和工单绑定、指纹及路由均运行产品代码。
    class ReplayService(DisputeService):
        _submit = caller
        def _clients(self,*_args):
            raise RuntimeError("HTTP_REPLAY_BUSINESS_CONNECTOR_OUT_OF_SCOPE")
    service = object.__new__(ReplayService)
    service.identity,service.store = IdentityFixture(),StorePort()
    service.config={"chatwoot":{"account_id":10},"bindings":{"customers":[{"tenant_id":"test-company","chatwoot_account_id":10,
                    "chatwoot_contact_id":30,"allowed_subjects":["same-person"]}],"cases":[{"tenant_id":"test-company","conversation_id":20}]}}
    return service,trace


def request(port,token,case):
    value=command(case)
    headers={"Content-Type":"application/json","Connection":"close"}
    if case!="NO_AUTH_HEADER":
        headers["Authorization"]="Bearer "+token
    with closing(HTTPConnection("127.0.0.1",port,timeout=4)) as http:
        http.request("POST","/integrations/disputes",json.dumps(value,separators=(",",":")),headers)
        response=http.getresponse()
        require(response.getheader("content-type")=="application/json","HTTP_REPLAY_RESPONSE_INCOMPLETE")
        body=response.read(4097)
        require(len(body)<=4096,"HTTP_REPLAY_RESPONSE_INCOMPLETE")
        return response.status,json.loads(body)


def measure_side(conn,plan,side,stage,before,method,caller,budget):
    from genai_support.integrations.routes import mount_integration_routes
    token=secrets.token_urlsafe(32)
    service,trace=product_service(conn,plan["versions"][side]["query_sha256"],method,caller,token,budget)
    app=FastAPI(docs_url=None,redoc_url=None,openapi_url=None)
    mount_integration_routes(app,service)
    rows=[]
    with app_server(app) as port:
        for case in CASES:
            checks,lookups=trace["identities"],len(trace["lookups"])
            code,body=request(port,token,case)
            require(isinstance(body,dict),"HTTP_REPLAY_RESPONSE_INCOMPLETE")
            if set(body)=={"job_id","reused"} and body["reused"] is True and body["job_id"] in ROLES:
                observed=ROLES[body["job_id"]]
            elif set(body)=={"error_code"} and body["error_code"] in ("OPERATION_KEY_CONFLICT","UNAUTHORIZED"):
                observed=body["error_code"]
            else:
                observed="OTHER_JSON_RESPONSE"
            calls=trace["lookups"][lookups:]
            rows.append({"side":side,"stage":stage,"input":case,"fixture_sha256":before,
                         "request_body_sha256":digest(command(case)),"http_status":code,"observed":observed,"response_sha256":digest(body),
                         "identity_checks":trace["identities"]-checks,"product_lookups":calls})
    return rows


def evaluate(config,plan,methods,callers,migrations,journal):
    dsn=read_private(config["database_file"],limit=8192).decode().strip()
    opts=conninfo_to_dict(dsn)
    require(opts.get("host") in {"localhost","127.0.0.1","::1"} and opts.get("dbname")==config["database_name"] and
            set(opts)<={"host","port","dbname","user","password","sslmode"}, "HTTP_REPLAY_LOCAL_EXPERIMENT_DB_REQUIRED")
    methods={side:product_method(node) for side,node in methods.items()}
    receipts=[]
    with psycopg.connect(dsn,connect_timeout=3,application_name="egap_http_replay",row_factory=dict_row,autocommit=True) as conn:
        with conn.transaction(force_rollback=True):
            conn.execute("SET LOCAL search_path=pg_temp,pg_catalog")
            conn.execute("SET LOCAL statement_timeout='3s'")
            conn.execute("SET LOCAL lock_timeout='500ms'")
            require(len(migrations)==len(MIGRATIONS),"HTTP_REPLAY_SCHEMA_CHANGED")
            for data,pin in zip(migrations,MIGRATIONS.values()):
                require(fingerprint(data)==pin,"HTTP_REPLAY_SCHEMA_CHANGED")
                ddl=data.decode().replace("CREATE SCHEMA IF NOT EXISTS egap_support;","")
                conn.execute(ddl.replace("CREATE TABLE IF NOT EXISTS egap_support.","CREATE TEMP TABLE pg_temp.").replace("egap_support.","pg_temp."))
            health=conn.execute("""SELECT current_database() AS db,current_setting('server_version_num') AS version,
                 COUNT(*) FILTER(WHERE relpersistence <> 't') AS permanent,COUNT(*) FILTER(WHERE relkind='r') AS tables
                 FROM pg_class WHERE relnamespace=pg_my_temp_schema()""").fetchone()
            require(health["db"]==config["database_name"] and health["permanent"]==0 and health["tables"]>=7,"HTTP_REPLAY_TEMPORARY_SCHEMA_REQUIRED")
            for stage in STAGES:
                prior=journal.previous(stage)
                if prior is not None:
                    require(prior["postgres_version_num"]==health["version"],"HTTP_REPLAY_DATABASE_VERSION_CHANGED")
                    receipts.append(prior)
                    continue
                with conn.transaction(force_rollback=True):
                    fixture=FIXTURE.read_bytes()
                    require(fingerprint(fixture)==plan["fixture_sha256"],"HTTP_REPLAY_FIXTURE_CHANGED")
                    sql=fixture.decode().replace("__ORIGINAL_REVISION__","2" if stage==STAGES[1] else "1")
                    conn.execute(sql.replace("__ADD_OTHER_TICKET__","true" if stage==STAGES[2] else "false"))
                    # 实际 HTTP 层的指纹包含 operation_key 和 subject；不能复用方法实验中的占位指纹。
                    for case in CASES[:2]:
                        body=command(case)
                        pin=digest({**body,"subject":"same-person"})
                        for table in ("external_request_keys","external_operations"):
                            conn.execute("UPDATE pg_temp."+table+" SET request_sha256=%s WHERE tenant_id=%s AND operation_key=%s",
                                         (pin,"test-company",body["operation_key"]))
                    before,_=fingerprint_tables(conn)
                    journal.start(stage)
                    rows=[]
                    budget={"remaining":plan["max_product_selects"]//len(STAGES)}
                    for side in ("baseline","candidate"):
                        rows.extend(measure_side(conn,plan,side,stage,before,methods[side],callers[side],budget))
                    after,_=fingerprint_tables(conn)
                    require(after==before,"HTTP_REPLAY_MUTATED_FIXTURE")
                require(conn.execute("SELECT count(*) AS n FROM pg_temp.support_jobs").fetchone()["n"]==0,"HTTP_REPLAY_ROLLBACK_UNKNOWN")
                receipt={"stage":stage,"postgres_version_num":health["version"],"before_sha256":before,"after_sha256":after,"rows":rows}
                journal.finish(stage,receipt)
                receipts.append(receipt)
    return receipts
