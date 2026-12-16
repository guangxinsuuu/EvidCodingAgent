"""R6 同输入复验：在临时 PostgreSQL 产品表上调用两份已登记的真实查找方法，登记回执后回滚。"""
from __future__ import annotations

import argparse
import ast
from contextlib import nullcontext
import json
import os
from pathlib import Path
from types import CodeType, FunctionType, SimpleNamespace

import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row

from lookup_trial_lifecycle import dispatch_gate, write_once
from phase_evidence import ROOT, digest, read_private, require
from replay_key_probe_plan import EXPECTED, KEYS, MIGRATIONS, STAGES, fingerprint, register, reviewed_method

AREA = ROOT / "artifacts/r6-key-probes"
FIXTURE = Path(__file__).with_name("replay_key_probe_fixture.sql")
ROLES = {str(n)*32: label for n, label in enumerate(("J1", "J2", "OTHER_J1", "OTHER_J2"), 1)}
CASES = (("original", "1"*64), ("alias", "1"*64), ("missing", "3"*64), ("original", "9"*64))


class ProductConflict(Exception):
    """同形的产品领域异常。只接受已审核方法中精确的冲突码。"""


class LookupPort:
    """把产品限制在两个已审核 SELECT、固定租户和完整参数上。原件保存查询指纹和行数。"""
    def __init__(self, conn, registered):
        self.conn, self.registered, self.calls = conn, registered, []

    def execute(self, query, args):
        index = len(self.calls)
        identity = fingerprint(query.encode())
        require(index < len(self.registered) and identity == self.registered[index] and isinstance(args, tuple)
                and len(args) == 2 and args[0] == "test-company", "R6_KEY_PROBE_QUERY_OUT_OF_SCOPE")
        rows = self.conn.execute(query, args).fetchmany(2)
        require(len(rows) <= 1, "R6_KEY_PROBE_AMBIGUOUS_QUERY")
        self.calls.append({"query_sha256": identity, "row_count": len(rows)})
        return SimpleNamespace(fetchone=lambda: dict(rows[0]) if rows else None)


def product_method(node):
    """只编译完整语法摘要已审核的方法；不加载候选模块、构造器或模块级代码。方法只得到 LookupPort。"""
    checked, _ = reviewed_method(("class IntegrationStore:\n" + "\n".join("    "+s for s in ast.unparse(node).splitlines())).encode())
    module = compile(ast.fix_missing_locations(ast.Module(body=[checked], type_ignores=[])), "<reviewed-product-method>", "exec")
    functions = [code for code in module.co_consts if isinstance(code, CodeType) and code.co_name == "operation"]
    require(len(functions) == 1, "R6_KEY_PROBE_METHOD_IDENTITY_CHANGED")
    return FunctionType(functions[0], {"__builtins__": {}, "StoreError": ProductConflict})


def fingerprint_tables(conn):
    """独立读取各表的确定性行集，同时验证无 outbox 派发和两种原键共同指向 J1。"""
    columns = {"support_jobs": "tenant_id,ticket_id,ticket_revision,job_id", "support_tickets": "tenant_id,ticket_id,current_revision",
               "external_request_keys": "tenant_id,operation_key,request_sha256,job_id", "external_operations": "tenant_id,operation_key,job_id"}
    snapshot = {t: conn.execute("SELECT "+fields+" FROM pg_temp."+t+" ORDER BY "+fields).fetchall() for t, fields in columns.items()}
    outbox = conn.execute("SELECT count(*) AS n FROM pg_temp.support_dispatch_outbox").fetchone()["n"]
    saved = {r["operation_key"]:r["job_id"] for r in snapshot["external_request_keys"]}
    require(outbox == 0 and saved.get("original") == saved.get("alias") == "1"*32 and
            "alias" not in {r["operation_key"] for r in snapshot["external_operations"]}, "R6_KEY_PROBE_CONTROL_CHANGED")
    return digest(snapshot), saved


class StageJournal:
    """每阶段共享同一预算。已经回滚并封存的阶段可以恢复；开始后缺回执的阶段不自动再执行。"""
    def __init__(self, directory, plan):
        self.directory, self.pin = directory, digest(plan)

    def previous(self, stage):
        require(stage in STAGES, "R6_KEY_PROBE_STAGE_INVALID")
        identity = {"plan_sha256":self.pin,"stage":stage}
        started = self.directory / (stage+".started.private.json")
        complete = self.directory / (stage+".complete.private.json")
        if complete.exists():
            packet = json.loads(read_private(complete))
            require(json.loads(read_private(started))==identity and packet["identity"]==identity and
                    packet["receipt_sha256"]==digest([identity,packet["receipt"]]),"R6_KEY_PROBE_STAGE_RECEIPT_CHANGED")
            return packet["receipt"]
        require(not started.exists(), "R6_KEY_PROBE_STAGE_RECEIPT_UNKNOWN")
        return None

    def start(self, stage):
        # 准备临时表及核对 Oracle 不消耗产品调用预算。紧靠第一个方法调用再登记派发边界。
        require(self.previous(stage) is None, "R6_KEY_PROBE_STAGE_ALREADY_COMPLETED")
        write_once(self.directory/(stage+".started.private.json"),{"plan_sha256":self.pin,"stage":stage})

    def finish(self, stage, receipt):
        identity = {"plan_sha256":self.pin,"stage":stage}
        require(json.loads(read_private(self.directory/(stage+".started.private.json")))==identity,"R6_KEY_PROBE_START_ABSENT")
        write_once(self.directory/(stage+".complete.private.json"),
                   {"identity":identity,"receipt":receipt,"receipt_sha256":digest([identity,receipt])})

    def progress(self):
        return {s:("COMPLETED" if (self.directory/(s+".complete.private.json")).exists() else
                   "OUTCOME_UNKNOWN" if (self.directory/(s+".started.private.json")).exists() else "NOT_STARTED") for s in STAGES}


def evaluate(config, plan, methods, migrations, journal):
    dsn = read_private(config["database_file"], limit=8192).decode().strip()
    settings = conninfo_to_dict(dsn)
    require(settings.get("host") in {"localhost", "127.0.0.1", "::1"} and settings.get("dbname") == config["database_name"]
            and set(settings) <= {"host","port","dbname","user","password","sslmode"}, "R6_KEY_PROBE_LOCAL_EXPERIMENT_DB_REQUIRED")
    functions = {s:product_method(methods[s]) for s in ("baseline","candidate")}
    sql_fixture = FIXTURE.read_text()
    require(fingerprint(sql_fixture.encode()) == plan["harness_sha256"][FIXTURE.name] and len(migrations) == len(MIGRATIONS),
            "R6_KEY_PROBE_BINDING_CHANGED")
    rows, observations = [], []
    with psycopg.connect(dsn, connect_timeout=3, application_name="egap_key_probe", row_factory=dict_row, autocommit=True) as conn:
        with conn.transaction(force_rollback=True):
            conn.execute("SET LOCAL search_path=pg_temp,pg_catalog")
            conn.execute("SET LOCAL lock_timeout='500ms'")
            conn.execute("SET LOCAL statement_timeout='3s'")
            for raw, expected in zip(migrations, MIGRATIONS.values()):
                require(fingerprint(raw) == expected, "R6_KEY_PROBE_SCHEMA_REQUIRES_REVIEW")
                # 保留原迁移的列、索引与约束，但只在当前连接的临时表中执行。
                ddl = raw.decode().replace("CREATE SCHEMA IF NOT EXISTS egap_support;", "")
                ddl = ddl.replace("CREATE TABLE IF NOT EXISTS egap_support.", "CREATE TEMP TABLE pg_temp.").replace("egap_support.", "pg_temp.")
                conn.execute(ddl)
            health = conn.execute("""SELECT current_database() AS db, current_setting('server_version_num') AS version,
                COUNT(*) FILTER (WHERE relpersistence <> 't') AS permanent,COUNT(*) FILTER (WHERE relkind='r') AS tables
                FROM pg_class WHERE relnamespace=pg_my_temp_schema()""").fetchone()
            require(health["db"] == config["database_name"] and health["permanent"] == 0 and health["tables"] >= 7,
                    "R6_KEY_PROBE_TEMPORARY_SCHEMA_REQUIRED")
            for stage in STAGES:
                cached = journal.previous(stage)
                if cached is not None:
                    require(cached["postgres_version_num"]==health["version"],"R6_KEY_PROBE_SERVER_VERSION_CHANGED")
                    rows.extend(cached["rows"]);observations.append(cached["observation"])
                    continue
                offset = len(rows)
                # 每个阶段使用同一连接的新保存点，回滚后下一组从相同空态开始。两版共读这一份夹具。
                with conn.transaction(force_rollback=True):
                    conn.execute(sql_fixture.replace("__ORIGINAL_REVISION__", "2" if stage == STAGES[1] else "1")
                                 .replace("__ADD_OTHER_TICKET__", "true" if stage == STAGES[2] else "false"))
                    before, saved = fingerprint_tables(conn)
                    journal.start(stage)
                    for side, method in functions.items():
                        for label, (key, request_hash), expected in zip(KEYS, CASES, EXPECTED):
                            port = LookupPort(conn, plan["versions"][side]["query_sha256"])
                            store = SimpleNamespace(_transaction=lambda: nullcontext(port))
                            try:
                                actual = method(store, "test-company", key, request_hash)
                                observed = "NO_ROW" if actual is None else ROLES.get(actual.get("job_id"))
                            except ProductConflict as exc:
                                require(exc.args == ("OPERATION_KEY_CONFLICT",), "R6_KEY_PROBE_CONFLICT_CHANGED")
                                observed = "CONFLICT"
                            require(observed in {*ROLES.values(),"NO_ROW","CONFLICT"} and len(port.calls) == (2 if key in saved and label!=KEYS[3] else 1),
                                    "R6_KEY_PROBE_RETURN_NOT_OBSERVED")
                            rows.append({"stage":stage,"side":side,"input":label,"expected":expected,"observed":observed,
                                         "queries":port.calls,"fixture_sha256":before,"matched":observed==expected})
                    after, _ = fingerprint_tables(conn)
                    require(before == after, "R6_KEY_PROBE_FIXTURE_MUTATED")
                    observations.append({"stage":stage,"before_sha256":before,"after_sha256":after})
                require(conn.execute("SELECT count(*) AS n FROM pg_temp.support_jobs").fetchone()["n"]==0,"R6_KEY_PROBE_ROLLBACK_UNCONFIRMED")
                journal.finish(stage,{"postgres_version_num":health["version"],"rows":rows[offset:],"observation":observations[-1]})
        # 在同一会话验证事务确实回滚；无需删除数据库、角色或共享资源。
        require(conn.execute("SELECT to_regclass('pg_temp.support_jobs') IS NULL AS gone").fetchone()["gone"],
                "R6_KEY_PROBE_ROLLBACK_UNCONFIRMED")
    measured={"protocol":plan["protocol"],"scope":plan["scope"],"plan_sha256":digest(plan),"source":plan["source"],
            "versions":plan["versions"],"postgres_version_num":health["version"],"rows":rows,"fixture_observations":observations,
            "rollback_confirmed":True,"full_service_dispatched":False,"current_candidate_coverage":[],"final_eligible":False,"release_authorized":False}
    validate_readback(plan,measured)
    return measured


def validate_readback(plan, measured):
    """核对全部动作的坐标、产品语句、对应独立快照及预算。结果可为保持或反例。"""
    require(all(measured[k]==plan[k] for k in ("protocol","scope","source","versions","full_service_dispatched",
            "current_candidate_coverage","final_eligible","release_authorized")) and measured["plan_sha256"]==digest(plan) and
            measured["rollback_confirmed"] is True and len(measured["rows"])==plan["max_method_calls"]==24 and
            len(measured["fixture_observations"])==3, "R6_KEY_PROBE_RESULT_CHANGED")
    rows=iter(measured["rows"])
    total=0
    for stage,obs in zip(STAGES,measured["fixture_observations"]):
        require(obs["stage"]==stage and obs["before_sha256"]==obs["after_sha256"] and len(obs["before_sha256"])==64,
                "R6_KEY_PROBE_FIXTURE_MUTATED")
        for side in ("baseline","candidate"):
            for i,label in enumerate(KEYS):
                r=next(rows);queries=r["queries"];wanted=plan["versions"][side]["query_sha256"][:2 if i<2 else 1]
                require((r["stage"],r["side"],r["input"],r["expected"],r["fixture_sha256"])==
                        (stage,side,label,EXPECTED[i],obs["before_sha256"]) and r["observed"] in {*ROLES.values(),"NO_ROW","CONFLICT"} and
                        r["matched"] is (r["expected"]==r["observed"]) and [q["query_sha256"] for q in queries]==wanted and
                        all(type(q["row_count"]) is int and q["row_count"] in (0,1) for q in queries) and
                        queries[0]["row_count"]==(0 if label=="ABSENT_KEY" else 1),"R6_KEY_PROBE_ACTION_RECEIPT_CHANGED")
                total+=len(queries)
    require(total==plan["max_product_selects"]==36,"R6_KEY_PROBE_BUDGET_OR_COVERAGE_CHANGED")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("plan","run","status")); parser.add_argument("--config",required=True,type=Path)
    parser.add_argument("--plan-sha256"); args = parser.parse_args()
    require(args.config.is_absolute(), "R6_KEY_PROBE_CONFIG_PATH_REQUIRED")
    original = read_private(args.config,limit=8192)
    config, plan, methods, migrations = register(args.config)
    pin = digest(plan)
    require(args.command=="plan" or pin==args.plan_sha256,"R6_KEY_PROBE_PLAN_PIN_REQUIRED")
    directory=AREA/pin
    directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    with dispatch_gate(directory):
        manifest=directory/"plan.private.json";result=directory/"result.private.json"
        if args.command=="plan":
            write_once(manifest,plan)
            return {"status":"KEY_PROBE_PLAN_FROZEN","plan_sha256":pin,"source_receipt":plan["source"]["receipt_ref"],
                    "method_calls_authorized_for_component":plan["max_method_calls"],"full_service_dispatched":False}
        require(json.loads(read_private(manifest))==plan and original==read_private(args.config,limit=8192),"R6_KEY_PROBE_BINDING_CHANGED")
        journal=StageJournal(directory,plan)
        if not result.exists():
            if args.command=="status":
                return {"status":"KEY_PROBE_INCOMPLETE","plan_sha256":pin,"stages":journal.progress(),"final_eligible":False}
            measured=evaluate(config,plan,methods,migrations,journal)
            # 原件晚于阶段提交时，重启只从已回滚的阶段收据组装；丢失回执按 UNKNOWN 保留。
            require(original==read_private(args.config,limit=8192) and register(args.config)[1]==plan,"R6_KEY_PROBE_BINDING_CHANGED")
            write_once(result,{"result":measured,"result_sha256":digest(measured)})
        packet=json.loads(read_private(result,limit=131072));r=packet["result"]
        require(packet["result_sha256"]==digest(r),"R6_KEY_PROBE_RESULT_CHANGED")
        validate_readback(plan,r)
        return {"status":"KEY_PROBE_SETTLED","plan_sha256":pin,"result_sha256":packet["result_sha256"],"method_calls":len(r["rows"]),
                "product_selects":sum(len(row["queries"]) for row in r["rows"]),"rollback_confirmed":r["rollback_confirmed"],
                "full_service_dispatched":False,"current_candidate_coverage":[],"final_eligible":False}


if __name__=="__main__":
    try:
        os.umask(0o077)
        print(json.dumps(main()))
    except Exception as exc:
        print(json.dumps({"status":"KEY_PROBE_UNAVAILABLE","code":getattr(exc,"code",type(exc).__name__)}))
        raise SystemExit(2) from None
