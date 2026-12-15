"""从封存的 DAO 实验重建供 Verify Agent 读取的有限观察。运行中资源和结论均不由读取端写入。"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from uuid import UUID

from phase_evidence import ROOT,digest,read_private,require
from replay_lookup_component import AREA,git,selection
from replay_lookup_lab import SIDES,STAGES,verdict

HASH=re.compile(r"[0-9a-f]{64}")
HARNESS={"runner_sha256":"replay_lookup_lab.py","probe_sha256":"replay_lookup_probe.py","fixture_sha256":"replay_lookup_fixture.sql"}
FIELDS=("returned_job","new_key_has_no_result","changed_fingerprint_conflicts")


def checked_storage(rows):
    """按安装在两套库中的合成行重算 SQL 指纹，避免把另一工单、写后变化或丢失的对照当作有效观察。"""
    require(isinstance(rows,dict) and set(rows)==set(STAGES),"LOOKUP_STORAGE_RECEIPT_CHANGED")
    for n,stage in enumerate(STAGES,1):
        raw={"jobs":[str(i)*32 for i in range(1,n+1)],"keys":n,"operations":n,"saved_key_job":"1"*32,"saved_operation_job":"1"*32,"outbox_rows":0}
        expected={"present_jobs":["J"+str(i) for i in range(1,n+1)],"saved_key_job":"J1","saved_operation_job":"J1","outbox_rows":0,"row_set_sha256":digest(raw)}
        require(digest(rows[stage])==digest(expected),"LOOKUP_STORAGE_RECEIPT_CHANGED")


def verify_process(side,record,version,identifier):
    """按已固定探针写 stdout 的字段顺序重算原始字节摘要，缺少进程结果时保留未观察状态。"""
    require(isinstance(record,dict) and record.get("container_ref")==digest(identifier),"LOOKUP_PROCESS_RECEIPT_CHANGED")
    if record.get("status")=="UNCONFIRMED":
        require(set(record)=={"status","reason","container_ref"} and record["reason"]=="COMPONENT_PROCESS_FAILED","LOOKUP_PROCESS_RECEIPT_CHANGED")
        return {"side":side,"process_status":"UNCONFIRMED","stages":{}}
    require(set(record)=={"status","container_ref","process_stdout_sha256","stages"} and record["status"]=="OBSERVED" and
            isinstance(record["stages"],dict) and set(record["stages"])==set(STAGES),"LOOKUP_PROCESS_RECEIPT_CHANGED")
    ordered={}
    for stage in STAGES:
        values=record["stages"][stage]
        require(isinstance(values,dict) and set(values)==set(FIELDS) and values["returned_job"] in ("J1","J2","OTHER","NO_ROW") and
                all(type(values[k]) is bool for k in FIELDS[1:]),"LOOKUP_PROCESS_RECEIPT_CHANGED")
        ordered[stage]={k:values[k] for k in FIELDS}
    original=json.dumps({"schema_version":1,"module_sha256":version["method"]["module_sha256"],"stages":ordered}).encode()
    require(sha256(original).hexdigest()==record["process_stdout_sha256"],"LOOKUP_STDOUT_CHANGED")
    return {"side":side,"process_status":"OBSERVED","stages":ordered}


def reconstruct(directory,plan,plan_sha,result_sha):
    """只接受外部固定的计划和终态摘要；每个角色、原容器、读回执、SQL 行集与清理标记均需绑定同一实验。"""
    require(directory.is_dir() and directory.name==plan["trial_id"] and directory.resolve()==directory and
            directory.stat().st_uid==os.getuid() and not directory.stat().st_mode&0o077,"LOOKUP_JOURNAL_UNAVAILABLE")
    def read(name):
        return json.loads(read_private(directory/name,limit=32768))
    require(digest(plan)==plan_sha and digest(read("plan.json"))==plan_sha,"LOOKUP_PLAN_CHANGED")
    terminal=read("result.json")
    require(terminal.pop("result_sha256",None)==result_sha and digest(terminal)==result_sha and terminal["plan_sha256"]==plan_sha and
            terminal["trial_id"]==plan["trial_id"] and terminal["assertion"]==plan["assertion"] and terminal["parent_readback_sha256"]==plan["parent_readback_sha256"] and
            terminal["schema_version"]==1 and terminal["scope"]==plan["scope"] and terminal["full_product_reexecuted"] is False and
            terminal["business_dispatched"] is False and terminal["current_candidate_coverage"]==[] and terminal["release_authorized"] is False and
            all(terminal[s+"_sha"]==plan["versions"][s]["commit"] for s in SIDES),"LOOKUP_RESULT_CHANGED")
    require(read("cleaned.json")=={"trial_id":plan["trial_id"],"result_sha256":result_sha},"LOOKUP_SETTLEMENT_INCOMPLETE")
    before=read("before.json")
    checked_storage(before)
    require(terminal["observed_storage"]==before and terminal["after_sha256"]==terminal["before_sha256"]==digest(before),"LOOKUP_OBSERVER_CHANGED")
    database=read("database.id.json")
    require(set(database)=={"id","image","network"} and HASH.fullmatch(database["id"]) and database["image"]==plan["versions"]["baseline"]["postgres_image_id"] and
            database["network"]=="none","LOOKUP_DATABASE_BINDING_CHANGED")
    ids={database["id"]};sides={}
    require(set(terminal["sides"])==set(SIDES),"LOOKUP_PROCESS_RECEIPT_CHANGED")
    for side in SIDES:
        version=plan["versions"][side];container=read(side+".id.json");receipt=read(side+".result.json")
        require(set(container)=={"id","image","network"} and HASH.fullmatch(container["id"]) and container["id"] not in ids and
                container["image"]==version["product_image_id"] and container["network"]=="container:"+database["id"],"LOOKUP_PRODUCT_BINDING_CHANGED")
        ids.add(container["id"])
        fingerprint=receipt.pop("receipt_sha256",None)
        require(receipt=={"plan_sha256":plan_sha,"side":side,"observation":terminal["sides"][side]} and digest(receipt)==fingerprint,"LOOKUP_PROCESS_RECEIPT_CHANGED")
        sides[side]={**verify_process(side,receipt["observation"],version,container["id"]),"receipt_sha256":fingerprint}
    require(verdict(terminal["sides"])==terminal["component_verdict"],"LOOKUP_TERMINAL_VERDICT_CHANGED")
    # 模型只能取得原规则、两个阶段的数据库与方法返回。终态裁决留在可信侧供独立比对。
    result={"status":"LOOKUP_COMPONENT_ORIGINALS_RECONSTRUCTED","scope":plan["scope"],"trial_id":plan["trial_id"],"parent_run_id":plan["parent_run_id"],
            "parent_readback_sha256":plan["parent_readback_sha256"],"repair_subject_sha256":plan["repair_subject_sha256"],
            "baseline_sha":terminal["baseline_sha"],"candidate_sha":terminal["candidate_sha"],"plan_sha256":plan_sha,"original_result_sha256":result_sha,
            "requirement_ref":plan["requirement_ref"],"assertion":plan["assertion"],"expected_job":plan["expected_job"],
            "storage":before,"sides":sides,"full_product_reexecuted":False,"business_dispatched":False,"release_authorized":False}
    return {**result,"readback_sha256":digest(result)}


def read_original(args):
    plan,*_=selection(args.config,args.permit_reader_dsn_file,args.permit_id,args.parent_sha256)
    require(re.fullmatch(r"[a-f0-9]{40}",args.harness_commit) and all(HASH.fullmatch(v) for v in (args.plan_sha256,args.result_sha256)),"LOOKUP_READBACK_INSTALLATION_INVALID")
    # 已清理的试验按原 Git 对象验证；后续升级本机 Runner 不会改变历史计划，也不能通过这个入口再启动它。
    for key,name in HARNESS.items():
        plan[key]=sha256(git(ROOT,"show",args.harness_commit+":tools/platform-boundary/"+name)).hexdigest()
    return reconstruct(AREA/plan["trial_id"],plan,args.plan_sha256,args.result_sha256)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config",type=Path,required=True)
    parser.add_argument("--permit-reader-dsn-file",type=Path,required=True)
    parser.add_argument("--permit-id",type=UUID,required=True)
    for field in ("parent-sha256","plan-sha256","result-sha256","harness-commit"):parser.add_argument("--"+field,required=True)
    try:print(json.dumps(read_original(parser.parse_args())))
    except Exception as exc:
        print(json.dumps({"status":"LOOKUP_READBACK_UNAVAILABLE","error_code":getattr(exc,"code",type(exc).__name__)}))
        raise SystemExit(2) from None
