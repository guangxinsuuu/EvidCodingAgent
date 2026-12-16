"""封存并执行 C0/C1 的同条件客服 HTTP 重放，按原身份恢复已回滚的阶段。"""
import argparse
import json
from pathlib import Path
import re

from lookup_trial_lifecycle import dispatch_gate, write_once
from phase_evidence import EvidenceError, ROOT, digest, read_private, require
from replay_http_probe_source import CASES, SCOPE, register
from replay_http_probe_runner import command, evaluate
from replay_key_probe import ROLES, StageJournal
from replay_key_probe_plan import STAGES

AREA=ROOT/"artifacts/r6-http-key-probes"
HASH=re.compile(r"[0-9a-f]{64}")
# 业务预期独立于方法实验的实测值。第一笔受理后，后续重评也不应改写原幂等键所绑定的 Job。
EXPECTED={"ORIGINAL_KEY":(202,"J1"),"DUPLICATE_INPUT_ALIAS":(202,"J1"),
          "CONFLICTING_INVOICE":(409,"OPERATION_KEY_CONFLICT"),"NO_AUTH_HEADER":(401,"UNAUTHORIZED")}


def assess(plan, stages):
    """按已登记的阶段、请求和版本检查原件，并从实测返回计算新增偏离、恢复、保持及未分类响应。"""
    require(len(stages)==len(STAGES) and plan["max_http_requests"]==24 and plan["max_product_selects"]==30,"HTTP_REPLAY_SCOPE_CHANGED")
    checks,sql_count,auth_count,lookups,negative=0,0,0,0,0
    pairs,seen,versions=[],set(),set()
    for stage,receipt in zip(STAGES,stages):
        before=receipt["before_sha256"]
        require(receipt["stage"]==stage and isinstance(before,str) and HASH.fullmatch(before) and before==receipt["after_sha256"]
                and before not in seen and len(receipt["rows"])==8 and re.fullmatch(r"[0-9]{6}",receipt["postgres_version_num"]),
                "HTTP_REPLAY_STAGE_RECEIPT_INVALID")
        seen.add(before)
        versions.add(receipt["postgres_version_num"])
        compared={}
        for i,row in enumerate(receipt["rows"]):
            side="baseline" if i<4 else "candidate"
            case=CASES[i%4]
            expected_status,expected_job=EXPECTED[case]
            require((row["stage"],row["side"],row["input"],row["fixture_sha256"])==(stage,side,case,before)
                    and row["request_body_sha256"]==digest(command(case)) and type(row["http_status"]) is int and
                    100<=row["http_status"]<=599 and row["observed"] in {*ROLES.values(),"OPERATION_KEY_CONFLICT","UNAUTHORIZED","OTHER_JSON_RESPONSE"}
                    and HASH.fullmatch(row["response_sha256"]) and type(row["identity_checks"]) is int and row["identity_checks"] in (0,1)
                    and isinstance(row["product_lookups"],list) and len(row["product_lookups"])<=1,"HTTP_REPLAY_ROW_RECEIPT_INVALID")
            actual=row["observed"]
            if actual!="OTHER_JSON_RESPONSE":
                original=next((job for job,role in ROLES.items() if role==actual),None)
                body={"job_id":original,"reused":True} if original else {"error_code":actual}
                require(digest(body)==row["response_sha256"],"HTTP_REPLAY_RESPONSE_IDENTITY_CHANGED")
            for read in row["product_lookups"]:
                q=read["queries"]
                require(read["request_sha256"]==digest({**command(case),"subject":"same-person"}) and 1<=len(q)<=2 and
                        [x["query_sha256"] for x in q]==plan["versions"][side]["query_sha256"][:len(q)] and
                        all(type(x["row_count"]) is int and x["row_count"] in (0,1) for x in q),"HTTP_REPLAY_PRODUCT_LOOKUP_CHANGED")
                sql_count+=len(q)
            checks+=1
            auth_count+=row["identity_checks"]
            lookups+=len(row["product_lookups"])
            # 无身份时还须验证查库次数为零，否则一个碰巧正确的 401 会掩盖越过业务前提的动作。
            matched=(row["http_status"],actual)==(expected_status,expected_job) and (
                not row["product_lookups"] and row["identity_checks"]==0 if case=="NO_AUTH_HEADER" else
                row["identity_checks"]==1 and len(row["product_lookups"])==1)
            if case in CASES[2:]:
                negative+=int(matched)
            arm={"http_status":row["http_status"],"observed":actual,"matched":matched,"receipt_sha256":digest(row)}
            if side=="baseline":
                compared[case]=arm
            else:
                base=compared[case]
                relation=("BOTH_MATCH" if matched else "CANDIDATE_REGRESSION") if base["matched"] else (
                    "CANDIDATE_RECOVERY" if matched else "BOTH_DIVERGE")
                pairs.append({"stage":stage,"input":case,"expected_status":expected_status,"expected":expected_job,
                              "baseline":base,"candidate":arm,"relation":relation})
    require(checks==plan["max_http_requests"] and sql_count<=plan["max_product_selects"] and len(versions)==1,"HTTP_REPLAY_BUDGET_CHANGED")
    return {"http_requests":checks,"identity_fixture_checks":auth_count,"product_lookups":lookups,"product_selects":sql_count,
            "matched_controls":negative,"postgres_version_num":next(iter(versions)),"pairs":pairs}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("command",choices=("plan","run","status"));p.add_argument("--config",required=True,type=Path);p.add_argument("--plan-sha256")
    args=p.parse_args()
    require(args.config.is_absolute(),"HTTP_REPLAY_CONFIG_PATH_REQUIRED")
    cfg=read_private(args.config,limit=8192)
    prior,plan,methods,callers,migrations=register(args.config)
    pin=digest(plan)
    require(args.command=="plan" or pin==args.plan_sha256,"HTTP_REPLAY_PLAN_PIN_REQUIRED")
    directory=AREA/pin
    directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    with dispatch_gate(directory):
        manifest=directory/"plan.private.json"
        if args.command=="plan":
            write_once(manifest,plan)
            return {"status":"HTTP_REPLAY_PLAN_FROZEN","plan_sha256":pin,"source_receipt":plan["parent"]["receipt_ref"],
                    "max_http_requests":plan["max_http_requests"],**SCOPE}
        require(json.loads(read_private(manifest))==plan and read_private(args.config,limit=8192)==cfg,"HTTP_REPLAY_BINDING_CHANGED")
        out=directory/"result.private.json"
        journal=StageJournal(directory,plan)
        if not out.exists():
            if args.command=="status":
                return {"status":"HTTP_REPLAY_INCOMPLETE","plan_sha256":pin,"stages":journal.progress(),**SCOPE}
            stages=evaluate(prior,plan,methods,callers,migrations,journal)
            require(read_private(args.config,limit=8192)==cfg and register(args.config)[1]==plan,"HTTP_REPLAY_BINDING_CHANGED")
            measured={"protocol":plan["protocol"],"plan_sha256":pin,"parent":plan["parent"],"stages":stages,"observation":assess(plan,stages),
                      "stage_rollbacks_confirmed":True,**SCOPE}
            write_once(out,{"result":measured,"result_sha256":digest(measured)})
        saved=json.loads(read_private(out))
        data=saved["result"]
        require(saved["result_sha256"]==digest(data) and data["stage_rollbacks_confirmed"] is True and data["plan_sha256"]==pin
                and data["protocol"]==plan["protocol"] and data["parent"]==plan["parent"] and all(data.get(k)==v for k,v in SCOPE.items())
                and [journal.previous(s) for s in STAGES]==data["stages"] and assess(plan,data["stages"])==data["observation"],
                "HTTP_REPLAY_RESULT_CHANGED")
        return {"status":"MATCHED_HTTP_REPLAY_OBSERVED","plan_sha256":pin,"result_sha256":saved["result_sha256"],
                "source_receipt":plan["parent"]["receipt_ref"],**data["observation"],**SCOPE}


if __name__=="__main__":
    try:
        print(json.dumps(main()))
    except (EvidenceError, OSError, ValueError, RuntimeError, KeyError, TypeError) as exc:
        print(json.dumps({"status":"HTTP_REPLAY_UNAVAILABLE","code":getattr(exc,"code",type(exc).__name__)}))
        raise SystemExit(2)
