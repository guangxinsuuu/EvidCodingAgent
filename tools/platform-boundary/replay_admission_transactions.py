"""用产品原生受理事务生成测试状态，验证 Job、outbox、原申请键与故障后重试的关系。"""
from __future__ import annotations

import argparse
import ast
from contextlib import contextmanager, nullcontext
import json
from pathlib import Path
import re
import subprocess
from types import SimpleNamespace

import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.pq import TransactionStatus
from psycopg.rows import dict_row

from lookup_trial_lifecycle import dispatch_gate, write_once
from phase_evidence import EvidenceError, ROOT, digest, read_private, require
from replay_http_probe_source import MODULES, SUT, install_trusted_sut
from replay_key_probe import LookupPort, StageJournal, product_method
from replay_key_probe_plan import MIGRATIONS, MODULE, fingerprint, git, register as register_methods

STAGE = "OTHER_TICKET_REEVALUATED"
AREA = ROOT / "artifacts/r6-admission-transactions"
LOCAL_MODULE = "81db9382226b4b9dd4d2cb201934a0d367471c6f8787a641ca11974bf92875eb"
COMMON_AST = "fc54263f5f18514f345db8195c97076bf2c6bc99240a2eaf27b4dc3dc276a603"
ORIGIN = {"scope":"NATIVE_ADMISSION_AND_POSTGRES_TRANSACTIONS","requested_by":"ENGINEERING_RECHECK",
          "identity_source":"SYNTHETIC_ADMISSION_CONTEXT","full_service_dispatched":False,
          "current_candidate_coverage":[],"final_eligible":False,"release_authorized":False}
SLOTS = {"AFTER_JOB_INSERT":"INSERT INTO support_jobs(", "AFTER_OUTBOX_INSERT":"INSERT INTO support_dispatch_outbox("}


def common_module(raw):
    """只放行两版均与受信模块一致的受理、事务调用及事实计算。发生变化的查找方法另外审核。"""
    tree = ast.parse(raw)
    cls, = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "IntegrationStore"]
    method, = [n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == "operation"]
    cls.body.remove(method)
    require(fingerprint(ast.dump(tree,include_attributes=False).encode()) == COMMON_AST, "ADMISSION_LOGIC_REQUIRES_REVIEW")


def register(path):
    cfg = json.loads(read_private(path,limit=8192))
    require(isinstance(cfg,dict) and set(cfg)=={"schema_version","method_config","method_file","method_sha256","http_file","http_sha256"}
            and cfg["schema_version"]==1 and all(isinstance(cfg[k],str) and Path(cfg[k]).is_absolute() for k in ("method_config","method_file","http_file"))
            and all(isinstance(cfg[k],str) and re.fullmatch("[a-f0-9]{64}",cfg[k]) for k in ("method_sha256","http_sha256")), "ADMISSION_INSTALLATION_INVALID")
    prior,probe,methods,migrations = register_methods(Path(cfg["method_config"]))
    tool = ROOT / "apps/review-workbench/dist/r6-http-review-handoff.js"
    source = subprocess.run(["node",str(tool),"inspect-admission",cfg["http_file"],cfg["http_sha256"],cfg["method_file"],cfg["method_sha256"]],
                            capture_output=True,stdin=subprocess.DEVNULL,timeout=10)
    require(source.returncode==0 and len(source.stdout)<8192, "ADMISSION_PARENT_UNAVAILABLE")
    parent = json.loads(source.stdout)
    require(parent["kind"]=="R6_ADMISSION_TRANSACTION_INPUT" and parent["http_packet_sha256"]==cfg["http_sha256"] and
            parent["method_packet_sha256"]==cfg["method_sha256"], "ADMISSION_PARENT_CHANGED")
    install_trusted_sut()
    local = (SUT / "genai_support/integrations/persistence.py").read_bytes()
    require(fingerprint(local)==LOCAL_MODULE, "ADMISSION_LOCAL_SOURCE_CHANGED")
    common_module(local)
    for side,v in probe["versions"].items():
        require(parent[side+"_sha"]==v["commit"], "ADMISSION_VERSION_CHANGED")
        common_module(git(Path(prior["product_repo"]),"show",v["commit"]+":"+MODULE))
        for name in ("store.py","business_tools.py"):
            require(fingerprint(git(Path(prior["product_repo"]),"show",v["commit"]+":src/genai_support/"+name))==MODULES[name],
                    "ADMISSION_HELPER_REQUIRES_REVIEW")
    plan={"protocol":"R6_NATIVE_ADMISSION_TX_V1","parent":parent,"database_name":prior["database_name"],
          "versions":probe["versions"],"migrations":MIGRATIONS,"harness_sha256":fingerprint(Path(__file__).read_bytes()),
          "method_harness":probe["harness_sha256"],"common_admission_ast":COMMON_AST,"failure_points":list(SLOTS),
          "expected_job":"J1","max_admissions_per_version":7,"max_lookups_per_version":3,**ORIGIN}
    return prior,plan,methods,migrations


class TransactionFault(Exception):
    """受控事务中断。原数据库回滚完成后才允许开始下一次受理。"""


def counts(conn):
    # 各表独立计数，避免 JOIN 掩盖仅出现一侧的孤儿行。
    tables={"tickets":"support_tickets","jobs":"support_jobs","outbox":"support_dispatch_outbox","events":"support_job_events",
            "keys":"external_request_keys","operations":"external_operations","inputs":"external_inputs"}
    return {key:conn.execute("SELECT count(*) AS n FROM pg_temp."+table).fetchone()["n"] for key,table in tables.items()}


def open_tables(conn,migrations):
    require(len(migrations)==len(MIGRATIONS),"ADMISSION_MIGRATIONS_CHANGED")
    conn.execute("SET search_path TO pg_temp,pg_catalog")
    conn.execute("SET statement_timeout='4s'")
    conn.execute("SET lock_timeout='500ms'")
    for data,pin in zip(migrations,MIGRATIONS.values()):
        require(fingerprint(data)==pin,"ADMISSION_MIGRATIONS_CHANGED")
        ddl=data.decode().replace("CREATE SCHEMA IF NOT EXISTS egap_support;","")
        conn.execute(ddl.replace("CREATE TABLE IF NOT EXISTS egap_support.","CREATE TEMP TABLE pg_temp.").replace("egap_support.","pg_temp."))
    rows=conn.execute("SELECT relpersistence FROM pg_class WHERE relnamespace=pg_my_temp_schema()").fetchall()
    require(rows and all(r["relpersistence"]=="t" for r in rows) and not any(counts(conn).values()),"ADMISSION_TEMP_TABLES_REQUIRED")


def measure_side(conn,plan,side,method,migrations,on_ready=None):
    """同一连接只用于持有临时表。每次受理均是独立顶层事务；模拟丢回复后重新创建产品调用对象。"""
    from genai_support.integrations.persistence import IntegrationStore
    from genai_support.business_tools import digest as product_digest
    open_tables(conn,migrations)
    if on_ready is not None:
        on_ready()
    witnesses,arms,transactions=[],[],[]
    admitted=lookups=0

    def submit(conversation,key,units=0,parent=None,fault=None):
        nonlocal admitted
        admitted+=1
        require(admitted<=plan["max_admissions_per_version"] and conn.info.transaction_status==TransactionStatus.IDLE,"ADMISSION_BUDGET_OR_TX_CHANGED")
        # 此端口不改 SQL 和参数。只在指定写操作已经发生、事务尚未提交时记录现场并抛错。
        class Port:
            def execute(self,sql,args):
                result=conn.execute(sql,args)
                if fault and sql.startswith(SLOTS[fault]):
                    witnesses.append({"point":fault,"inside":counts(conn)})
                    raise TransactionFault(fault)
                return result
        class SessionStore(IntegrationStore):
            @contextmanager
            def _transaction(self):
                xid=None
                try:
                    with conn.transaction():
                        xid=conn.execute("SELECT pg_current_xact_id()::text AS id").fetchone()["id"]
                        yield Port()
                finally:
                    # 在顶层事务退出之后新查询 PostgreSQL 自己的事务状态，不能只依据 Python 正常返回推测已提交。
                    if xid is not None and conn.info.transaction_status==TransactionStatus.IDLE:
                        status=conn.execute("SELECT pg_xact_status(%s::xid8) AS state",(xid,)).fetchone()["state"]
                        inputs={"conversation":conversation,"key":key,"units":units,"reevaluation":parent is not None,"fault":fault}
                        transactions.append({"xid":xid,"state":status,"input_sha256":digest(inputs)})
        sha=product_digest({"tenant_id":"test-company","conversation_id":conversation,"invoice_id":"test-invoice","subject":"same-person"})
        result=object.__new__(SessionStore).admit(tenant="test-company",key=key,request_sha=sha,subject="same-person",account=10,conversation=conversation,
            contact=30,invoice="test-invoice",message_sha="a"*64,context={"ticket":{},"usage":{"charges_usage":[
                {"billable_metric":{"code":"units"},"units":units}]}},receipts=[],parent_job=parent,
            reevaluation_reason="NEW_USAGE" if parent else None,expected_revision=1 if parent else None)
        require(conn.info.transaction_status==TransactionStatus.IDLE,"ADMISSION_COMMIT_UNCONFIRMED")
        return result,sha

    for point in SLOTS:
        try:
            submit(20,"original",fault=point)
        except TransactionFault as error:
            require(error.args==(point,) and witnesses[-1]["point"]==point and conn.info.transaction_status==TransactionStatus.IDLE,
                    "ADMISSION_ROLLBACK_UNCONFIRMED")
            witnesses[-1]["after_rollback"]=counts(conn)
        else:
            raise EvidenceError("ADMISSION_FAULT_NOT_OBSERVED")
    first,request_sha=submit(20,"original")
    require(first["reused"] is False,"ADMISSION_FIRST_NOT_NEW")
    original_job=first["job_id"]
    # 模拟提交已成功、调用方未收到确认。新调用对象仅带原键和请求，原 Job ID 仅供独立观察者对照。
    retry,_=submit(20,"original")
    alias,_=submit(20,"alias")
    frozen=counts(conn)
    role={original_job:"J1"}

    def lookup(stage,key):
        nonlocal lookups
        lookups+=1
        require(lookups<=plan["max_lookups_per_version"],"ADMISSION_LOOKUP_BUDGET")
        port=LookupPort(conn,plan["versions"][side]["query_sha256"])
        with conn.transaction():
            v=method(SimpleNamespace(_transaction=lambda:nullcontext(port)),"test-company",key,request_sha)
        arms.append({"stage":stage,"key":key,"observed":role.get(v["job_id"] if v else None,"UNKNOWN_JOB"),
                     "job_id":v["job_id"] if v else None,"query_receipts":port.calls})
    lookup("BEFORE_OTHER_REEVALUATION","original")
    other,_=submit(21,"other")
    revised,_=submit(21,"other-reevaluate",9,other["job_id"])
    require(other["reused"] is False and revised.get("assessment_status")=="REEVALUATED" and revised.get("parent_job_id")==other["job_id"]
            and len({original_job,other["job_id"],revised["job_id"]})==3,"ADMISSION_REEVALUATION_PRECONDITION")
    role.update({other["job_id"]:"OTHER_J1",revised["job_id"]:"OTHER_J2"})
    lookup(STAGE,"original")
    lookup(STAGE,"alias")
    rows=conn.execute("""SELECT j.job_id,j.ticket_id,j.ticket_revision,j.status,
           count(DISTINCT o.outbox_id) FILTER (WHERE o.dispatched_at IS NULL) AS pending,
           count(DISTINCT e.event_id) FILTER (WHERE e.kind='ACCEPTED') AS accepted
           FROM pg_temp.support_jobs j LEFT JOIN pg_temp.support_dispatch_outbox o USING(job_id)
           LEFT JOIN pg_temp.support_job_events e USING(job_id) GROUP BY 1,2,3,4 ORDER BY 2,3""").fetchall()
    keys=conn.execute("SELECT operation_key,job_id FROM pg_temp.external_request_keys ORDER BY operation_key").fetchall()
    return {"side":side,"commit":plan["versions"][side]["commit"],"postgres_version":conn.info.server_version,
            "witnesses":witnesses,"transactions":transactions,"initial":first,"retry":retry,"alias":alias,"initial_counts":frozen,"final_counts":counts(conn),
            "key_bindings":keys,"rows":rows,"role_by_job":role,"arms":arms,"admissions":admitted,"lookup_count":lookups}


def assess(plan,receipts):
    """从已提交的业务行独立核对每个 Job 的 outbox、ACCEPTED 事件及原键绑定。候选可以真实偏离。"""
    require(len(receipts)==2,"ADMISSION_PAIR_INCOMPLETE")
    pairs=[]
    for side,r in zip(("baseline","candidate"),receipts):
        require(r["side"]==side and r["commit"]==plan["versions"][side]["commit"] and len(r["witnesses"])==2 and
                r["admissions"]==7 and r["lookup_count"]==3 and len(r["arms"])==3 and isinstance(r["postgres_version"],int),
                "ADMISSION_RECEIPT_INVALID")
        tx=r["transactions"]
        require(len(tx)==7 and [t["state"] for t in tx]==["aborted"]*2+["committed"]*5 and
                all(isinstance(t["xid"],str) and re.fullmatch(r"[0-9]{1,20}",t["xid"]) and re.fullmatch(r"[a-f0-9]{64}",t["input_sha256"]) for t in tx)
                and tx[2]["input_sha256"]==tx[3]["input_sha256"],"ADMISSION_TRANSACTION_WITNESS_INVALID")
        for n,(point,w) in enumerate(zip(SLOTS,r["witnesses"])):
            require(w["point"]==point and w["inside"]==dict(tickets=1,jobs=1,outbox=n,events=0,keys=0,operations=0,inputs=1)
                    and w["after_rollback"]==dict(tickets=0,jobs=0,outbox=0,events=0,keys=0,operations=0,inputs=0),"ADMISSION_ROLLBACK_INCOMPLETE")
        original=r["initial"]["job_id"];roles=r["role_by_job"]
        require(r["initial"]=={"job_id":original,"reused":False} and r["retry"]==r["alias"]=={"job_id":original,"reused":True} and
                r["initial_counts"]==dict(tickets=1,jobs=1,outbox=1,events=1,keys=2,operations=1,inputs=1) and
                r["final_counts"]==dict(tickets=2,jobs=3,outbox=3,events=3,keys=4,operations=3,inputs=3),"ADMISSION_IDEMPOTENCY_PRECONDITION")
        require(roles.get(original)=="J1" and len(roles)==3 and sorted(roles.values())==["J1","OTHER_J1","OTHER_J2"] and
                all(re.fullmatch(r"[a-f0-9]{32}",j) for j in roles),"ADMISSION_JOB_ROLES_INVALID")
        require([(roles.get(x["job_id"]),x["ticket_id"],x["ticket_revision"],x["status"],x["pending"],x["accepted"]) for x in r["rows"]]==
                [("J1","cw:10:20",1,"QUEUED",1,1),("OTHER_J1","cw:10:21",1,"QUEUED",1,1),("OTHER_J2","cw:10:21",2,"QUEUED",1,1)],"ADMISSION_OUTBOX_OR_EVENT_MISMATCH")
        require([(x["operation_key"],roles.get(x["job_id"])) for x in r["key_bindings"]]==[("alias","J1"),("original","J1"),("other","OTHER_J1"),("other-reevaluate","OTHER_J2")],
                "ADMISSION_SAVED_KEY_CHANGED")
        observed=[]
        for stage,key,row in zip(("BEFORE_OTHER_REEVALUATION",STAGE,STAGE),("original","original","alias"),r["arms"]):
            result=roles.get(row["job_id"],"UNKNOWN_JOB")
            queries=row["query_receipts"]
            require(row["stage"]==stage and row["key"]==key and row["observed"]==result and 1<=len(queries)<=2 and
                    [q["query_sha256"] for q in queries]==plan["versions"][side]["query_sha256"][:len(queries)] and
                    all(type(q["row_count"]) is int and q["row_count"] in (0,1) for q in queries),"ADMISSION_LOOKUP_CHANGED")
            observed.append(result)
        pairs.append(observed)
    require(receipts[0]["postgres_version"]==receipts[1]["postgres_version"] and
            [x["input_sha256"] for x in receipts[0]["transactions"]]==[x["input_sha256"] for x in receipts[1]["transactions"]]
            and len({x["xid"] for r in receipts for x in r["transactions"]})==14,"ADMISSION_DATABASE_OR_INPUT_CHANGED")
    return {"postgres_version":receipts[0]["postgres_version"],"rollback_checks":4,"committed_transactions":10,"replayed_committed_admissions":2,"jobs_with_single_pending_outbox":6,
            "expected":["J1","J1","J1"],"baseline_observed":pairs[0],"candidate_observed":pairs[1],"admissions":14,"lookups":6}


def run(command,file,pin):
    cfg,plan,methods,migrations=register(file)
    require(command=="plan" or pin==digest(plan),"ADMISSION_PLAN_PIN_REQUIRED")
    pin=digest(plan);directory=AREA/pin;directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    out=directory/"result.private.json"
    with dispatch_gate(directory):
        write_once(directory/"plan.private.json",plan)
        if command=="plan":
            return {"status":"ADMISSION_TX_REGISTERED","plan_sha256":pin,**ORIGIN}
        receipts=[];progress={}
        for side in ("baseline","candidate"):
            folder=directory/side;folder.mkdir(mode=0o700,exist_ok=True)
            journal=StageJournal(folder,{"plan_sha256":pin,"side":side,"commit":plan["versions"][side]["commit"]})
            progress[side]=journal.progress()[STAGE]
            if command=="status" and progress[side]!="COMPLETED":
                continue
            receipt=journal.previous(STAGE)
            if receipt is None:
                require(command=="run" and register(file)[1]==plan,"ADMISSION_SOURCE_CHANGED")
                dsn=read_private(cfg["database_file"],limit=8192).decode().strip()
                opt=conninfo_to_dict(dsn)
                require(opt.get("host") in {"localhost","127.0.0.1","::1"} and opt.get("dbname")==plan["database_name"]
                        and set(opt)<={"host","port","dbname","user","password","sslmode"},"ADMISSION_EXPERIMENT_DB_REQUIRED")
                # 连接和建临时表失败可以重试；第一个产品事务开始后，缺回执须对账。两侧各用原身份和独立预算。
                with psycopg.connect(dsn,connect_timeout=3,autocommit=True,row_factory=dict_row,application_name="egap_admission_tx") as conn:
                    receipt=measure_side(conn,plan,side,product_method(methods[side]),migrations,lambda:journal.start(STAGE))
                require(register(file)[1]==plan,"ADMISSION_SOURCE_CHANGED")
                journal.finish(STAGE,receipt)
            receipts.append(receipt)
        if len(receipts)!=2 or command=="status" and not out.exists():
            require(command=="status","ADMISSION_PAIR_INCOMPLETE")
            return {"status":"READY_TO_SEAL" if len(receipts)==2 else "ADMISSION_TX_INCOMPLETE","plan_sha256":pin,"sides":progress,**ORIGIN}
        observed=assess(plan,receipts)
        result={"plan_sha256":pin,"parent":plan["parent"],"receipts":receipts,"observed":observed,**ORIGIN}
        if command=="run":write_once(out,{"result":result,"result_sha256":digest(result)})
        require(json.loads(read_private(out))=={"result":result,"result_sha256":digest(result)},"ADMISSION_RESULT_CHANGED")
        return {"status":"ADMISSION_TX_OBSERVED","plan_sha256":pin,"result_sha256":digest(result),**observed,**ORIGIN}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",choices=("plan","run","status"));parser.add_argument("--config",required=True,type=Path);parser.add_argument("--plan-sha256")
    args=parser.parse_args()
    try:
        require(args.config.is_absolute(),"ADMISSION_CONFIG_PATH_REQUIRED")
        print(json.dumps(run(args.command,args.config,args.plan_sha256)))
    except (OSError,ValueError,RuntimeError,KeyError,TypeError,psycopg.Error) as error:
        print(json.dumps({"status":"ADMISSION_TX_UNAVAILABLE","code":getattr(error,"code",type(error).__name__)}))
        raise SystemExit(2)
