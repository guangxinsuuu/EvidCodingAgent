"""对一个已调查的 R6 Job 读取较晚的客服和 Gateway 状态。两次只读查询独立记账，可恢复，不改变原候选判定。"""
import argparse
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from uuid import UUID

import psycopg
from psycopg import sql

from github_r6_replay_job_gap import resolve_job_gap
from job_gateway_observer import QUERIES, read_service
from native_replay_review_reader import install_file, local_url
from phase_evidence import ROOT, canonical, digest, read_private, require

CAPABILITY = "ORIGINAL_JOB_AND_GATEWAY_V1"
AREA = ROOT/"artifacts/native-job-followups"
ORIGINS = {"OPERATOR_INVESTIGATION","ACCEPTED_AGENT_REQUEST"}


def scoped_graph(entry, original, origin):
    """单 Run 观察身份核对历史 MCP 读取。只有已接收下一读取动作的模型提案能作为 Agent 发起的依据。"""
    run_id = UUID(entry["run_id"])
    schema = "egap_replay_"+run_id.hex
    reader = read_private(Path(entry["review_reader_dsn_file"]),limit=16384).decode().strip()
    require(local_url(reader).username=="qa_replay_"+run_id.hex,"JOB_PROBE_GRAPH_READER_CHANGED")
    with psycopg.connect(reader,connect_timeout=3,options="-c statement_timeout=4000") as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        rights=conn.execute("""SELECT current_user,has_schema_privilege(%s,'CREATE') OR EXISTS(
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE (n.nspname='verify_runtime' OR (n.nspname<>%s AND n.nspname ~ '^egap_replay_[0-9a-f]{32}$'))
            AND c.relkind IN ('r','p','f','v','m') AND has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE'))""",(schema,schema)).fetchone()
        require(rights==("qa_replay_"+run_id.hex,False),"JOB_PROBE_GRAPH_READER_CHANGED")
        scope = sql.Identifier(schema)
        graph = conn.execute(sql.SQL("SELECT bundle,bundle_digest,state FROM {}.review_run WHERE id=%s").format(scope),(run_id,)).fetchone()
        responses = conn.execute(sql.SQL("SELECT operation_id,response,assessment FROM {}.review_responses WHERE run_id=%s LIMIT 2").format(scope),
                                 (run_id,)).fetchall()
    require(graph and digest(graph[0])==graph[1],"JOB_PROBE_GRAPH_CHANGED")
    bundle,_,state = graph
    material = bundle["materials"][0]
    require(origin in ORIGINS and len(bundle["materials"])==1 and material["kind"]=="NATIVE_REPLAY_JOB_GAP_OBSERVATION" and
            json.loads(material["content"])==original and bundle["historical_run_id"]==original["run_id"] and
            bundle["source_bundle_sha256"]==original["parent_readback_sha256"] and bundle["candidate_sha"]==original["candidate_sha"] and
            bundle["authorized_manifest"]["sha256"]==original["witness_sha256"] and state["run_id"]==str(run_id),"JOB_PROBE_GRAPH_CHANGED")
    receipts = state["read_receipts"]
    require(len(receipts)==1,"JOB_PROBE_ORIGINAL_READ_REQUIRED")
    receipt=receipts[0]
    require(re.fullmatch(r"read:[a-f0-9-]{36}",receipt["receipt_ref"]) and receipt["transport"]=="MCP_NATIVE_JOB_GAP" and
            receipt["status"]=="COMPLETED" and receipt["candidate_epoch"]==1 and receipt["material_ref"]==material["material_ref"] and
            receipt["content"]==material["content"] and receipt["start_line"]==receipt["end_line"]==1 and
            receipt["source_sha256"]==receipt["fragment_sha256"]==material["sha256"]==sha256(material["content"].encode()).hexdigest(),
            "JOB_PROBE_ORIGINAL_READ_REQUIRED")
    response_hash=None
    if state["status"]=="PLANNED" and state["stop_reason"]=="EVIDENCE_RESPONSE_PROPOSED":
        require(len(responses)==1,"JOB_PROBE_GRAPH_CHANGED")
        op,response,assessment = responses[0]
        body={k:v for k,v in response.items() if k!="response_sha256"}
        item=response["items"][0]
        outlet=original["model_outlet"]
        expected={"reply_bytes":"RECORDED" if outlet["response_sha256"] is not None else "UNOBSERVED",
                  "after_identity":outlet["after_identity"],"model_result":{"COMPLETE":"CONFIRMED","REJECTED":"REJECTED"}.get(outlet["state"],"UNCONFIRMED"),
                  "next_read":"ORIGINAL_JOB_AND_GATEWAY"}
        require(assessment==expected and response["response_sha256"]==digest(body) and
                response["operation_id"]==op and response["run_id"]==str(run_id) and response["source_bundle_sha256"]==bundle["source_bundle_sha256"] and
                response["candidate_sha"]==bundle["candidate_sha"] and response["request_spec_sha256"]==bundle["request_spec_sha256"] and
                response["qa_acceptance"]=="NOT_EVALUATED" and len(response["items"])==1 and item["association_status"]=="BOUND" and
                item["validated_disposition"]=="PROVIDED" and item["read_receipt_refs"]==[receipt["receipt_ref"]] and
                assessment.get("next_read")=="ORIGINAL_JOB_AND_GATEWAY","JOB_PROBE_NEXT_READ_NOT_ACCEPTED")
        response_hash=response["response_sha256"]
    else:
        require(state["status"]=="STOPPED" and not responses and origin=="OPERATOR_INVESTIGATION","JOB_PROBE_NEXT_READ_NOT_ACCEPTED")
    return {"origin":origin,"diagnostic_run_id":str(run_id),"reading_receipt":receipt["receipt_ref"],"accepted_response_sha256":response_hash}


def installation(path,origin):
    require(path.is_absolute() and path.resolve()==path and path.is_relative_to(ROOT/"artifacts"),"JOB_PROBE_INSTALL_INVALID")
    entry=json.loads(read_private(path,limit=16384))
    require(entry.get("kind")=="WAITING_JOB_QA" and entry["schema_version"]==2 and origin in ORIGINS,"JOB_PROBE_INSTALL_INVALID")
    config=json.loads(read_private(Path(entry["comparison_config_file"]),limit=16384))
    require(config["schema_version"]==3,"JOB_PROBE_INSTALL_INVALID")
    original,target=resolve_job_gap(Path(config["recheck_config_file"]),Path(config["permit_reader_dsn_file"]),UUID(config["permit_id"]),
                                    entry["readback_sha256"],entry["side"],entry["case_label"])
    require(original["witness_sha256"]==entry["expected_witness_sha256"] and original["model_outlet"] is not None,"JOB_PROBE_ORIGINAL_CHANGED")
    attribution=scoped_graph(entry,original,origin)
    return original,target,attribution


def save_once(path,obj):
    data=canonical(obj)
    require(install_file(path,data)==data,"JOB_PROBE_JOURNAL_CONFLICT")


def checked_record(path,request):
    row=json.loads(read_private(path,limit=16384))
    require(row["request"]==request and digest({k:v for k,v in row.items() if k!="sha256"})==row["sha256"],
            "JOB_PROBE_JOURNAL_CONFLICT")
    return row


def service_snapshot(directory,probe,source,read,capture):
    """一次调用最多派发该库的一次 SELECT。断电后旧尝试标为无回执，最多还有一次新截面；已落盘的原件直接重用。"""
    attempts=[]
    query=sha256(QUERIES[source].encode()).hexdigest()
    for n in (1,2):
        request={"probe_id":probe,"source":source,"attempt":n,"query_sha256":query}
        name=directory/(source+"-"+str(n))
        admission=name.with_suffix(".reserved.json")
        receipt=name.with_suffix(".receipt.json")
        if not admission.exists():
            require(not receipt.exists(),"JOB_PROBE_JOURNAL_CONFLICT")
            if not capture:break
            save_once(admission,request)
            try:
                value=read(source)
                require(value["source"]==source and value["query_sha256"]==query,"JOB_PROBE_JOURNAL_CONFLICT")
                result={"request":request,"status":"OBSERVED","observation":value}
            except Exception as exc:
                # 只存稳定错误分类。数据库连接串、客户输入和容器原始错误不得进入调查报告。
                code=getattr(exc,"code",None)
                result={"request":request,"status":"UNAVAILABLE","error_code":code if isinstance(code,str) and
                        re.fullmatch(r"[A-Z][A-Z0-9_]{2,79}",code) else "OBSERVATION_UNAVAILABLE"}
            save_once(receipt,{**result,"sha256":digest(result)})
            attempts.append(checked_record(receipt,request))
            break
        require(json.loads(read_private(admission,limit=16384))==request,"JOB_PROBE_JOURNAL_CONFLICT")
        if not receipt.exists():
            if not capture:
                attempts.append({"request":request,"status":"NO_DURABLE_RECEIPT"})
                break
            interrupted={"request":request,"status":"INTERRUPTED_NO_RECEIPT"}
            save_once(receipt,{**interrupted,"sha256":digest(interrupted)})
        prior=checked_record(receipt,request)
        attempts.append(prior)
        if prior["status"]=="OBSERVED":break
    observation=next((item["observation"] for item in attempts if item["status"]=="OBSERVED"),None)
    return {"attempts":[{k:v for k,v in a.items() if k not in {"observation","request"}} for a in attempts],"observation":observation}


def snapshot(area,original,attribution,read,*,capture):
    """两个来源在同一受限目录中有各自的额度和回执。原模型判断、数据时点、来源归属均不随重启改写。"""
    probe=digest([CAPABILITY,original["witness_sha256"]])
    directory=area/probe
    if capture:directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(directory.is_dir() and directory.resolve()==directory and directory.stat().st_uid==os.getuid() and
            not directory.stat().st_mode & 0o077,"JOB_PROBE_JOURNAL_UNAVAILABLE")
    lock_path=directory/"probe.lock"
    flags=os.O_NOFOLLOW|os.O_NONBLOCK|(os.O_RDWR|os.O_CREAT if capture else os.O_RDONLY)
    with os.fdopen(os.open(lock_path,flags,0o600),"rb") as lock:
        try:
            fcntl.flock(lock, (fcntl.LOCK_EX if capture else fcntl.LOCK_SH)|fcntl.LOCK_NB)
        except BlockingIOError:
            require(False,"JOB_PROBE_IN_PROGRESS")
        binding={"probe_id":probe,"capability":CAPABILITY,"witness_sha256":original["witness_sha256"],"attribution":attribution,
                 "parent_readback_sha256":original["parent_readback_sha256"],"job_ref":original["job_ref"],
                 "version_sha":original["version_sha"],"candidate_sha":original["candidate_sha"],"case":original["case"],"side":original["side"],
                 "historical_observed_at":original["observed_at"]}
        spec=directory/"scope.json"
        if capture:save_once(spec,binding)
        require(json.loads(read_private(spec,limit=16384))==binding,"JOB_PROBE_JOURNAL_CONFLICT")
        services={name:service_snapshot(directory,probe,name,read,capture) for name in QUERIES}
        complete=all(v["observation"] is not None for v in services.values())
        status="OBSERVATIONS_CAPTURED" if complete else "READ_BUDGET_EXHAUSTED" if any(
            v["observation"] is None and len(v["attempts"])==2 and v["attempts"][-1]["status"]!="NO_DURABLE_RECEIPT"
            for v in services.values()) else "OBSERVATIONS_PENDING"
        body={"schema_version":1,"scope":"LATER_READ_OF_ORIGINAL_JOB","status":status,**binding,"services":services,
              "historical_pair_verdict":original["paired_verdict"],"business_dispatched":False,"coverage_updated":False,"release_authorized":False}
        return {**body,"readback_sha256":digest(body)}


def run(source,origin,*,capture):
    original,target,attribution=installation(source,origin)
    return snapshot(AREA,original,attribution,lambda name:read_service(name,target,original["observed_at"]),capture=capture)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",choices=("capture","status"))
    parser.add_argument("--review-source",type=Path,required=True)
    parser.add_argument("--origin",choices=sorted(ORIGINS),required=True)
    args=parser.parse_args()
    try:
        print(json.dumps(run(args.review_source,args.origin,capture=args.command=="capture")))
    except Exception as e:
        print(json.dumps({"status":"JOB_PROBE_UNAVAILABLE","error_code":getattr(e,"code",type(e).__name__)}))
        raise SystemExit(2) from None
