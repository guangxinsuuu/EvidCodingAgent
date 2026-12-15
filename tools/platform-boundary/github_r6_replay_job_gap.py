"""读取已关闭客服复验中缺失的首个 Job 观察。只使用原许可、原 HTTP 受理回执和原观察截面。"""
from __future__ import annotations

import argparse
import base64
import binascii
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
from uuid import UUID

from github_r6_replay_case_readback import CASES, read_cases
from github_r6_replay_recovery import bounded_original, scope_for_action
from github_r6_replay_runner import open_installation
from phase_action_settlement import CompletionReader, completed_original
from phase_evidence import digest, read_private, require
from phase_review import SIDES
from saas_r6_post_reevaluation_replay import SCOPE_KEYS


def wire_digest(operation, field):
    """按出口登记的实际字节核对请求或回复。只有正文和摘要同时缺失时才能报告未观察到。"""
    body, expected = operation.get(field + "_text"), operation.get(field + "_sha256")
    binary = operation.get("response_base64") if field == "response" else None
    if binary is not None:
        require(body is None and isinstance(binary, str), "REPLAY_GAP_MODEL_BYTES_CHANGED")
        try:
            raw = base64.b64decode(binary, validate=True)
        except (ValueError, binascii.Error):
            require(False, "REPLAY_GAP_MODEL_BYTES_CHANGED")
        require(sha256(raw).hexdigest() == expected, "REPLAY_GAP_MODEL_BYTES_CHANGED")
        return expected
    if body is None and expected is None:
        return None
    require(isinstance(body, str) and sha256(body.encode()).hexdigest() == expected, "REPLAY_GAP_MODEL_BYTES_CHANGED")
    return expected


def identity_state(raw, model):
    if raw is None:
        return "UNOBSERVED"
    value = json.loads(raw)
    require(isinstance(value, dict), "REPLAY_GAP_MODEL_IDENTITY_INVALID")
    return "MATCHED" if value.get("name") == model["name"] and value.get("digest") == model["digest"] else "DIFFERENT"


def outlet_observation(record, basis, job):
    """分别核对 HTTP 字节、同一工单与推理前后身份。取得 200 的正文只证明收到了回复。"""
    body, model = record["response"], basis["model"]["model"]
    require(record["http_status"] == 200 and record["response_sha256"] == digest(body) and
            body["schema_version"] == 1 and body["authority"] == "LOCAL_MODEL_OUTLET_NOT_BUSINESS_ORACLE" and
            body["deployment_id"] == basis["candidate"]["deployment_id"] and
            (body["model_name"], body["model_digest"]) == (model["name"], model["digest"]), "REPLAY_GAP_OUTLET_SCOPE_CHANGED")
    operation = body["operation"]
    require(operation["operation_id"] == job["job_id"] and operation["state"] in {"DISPATCHED", "UNKNOWN", "COMPLETE", "REJECTED"},
            "REPLAY_GAP_MODEL_OPERATION_CHANGED")
    request_hash, response_hash = wire_digest(operation, "request"), wire_digest(operation, "response")
    require(request_hash is not None, "REPLAY_GAP_MODEL_REQUEST_MISSING")
    request = json.loads(operation["request_text"])
    ticket = json.loads(request["messages"][1]["content"])["ticket"]
    require(request["model"] == model["name"] and ticket["tenant_id"] == job["tenant_id"] and
            ticket["ticket_id"] == job["ticket_id"] and ticket["revision"] == job["ticket_revision"], "REPLAY_GAP_MODEL_TICKET_CHANGED")
    code = operation["upstream_status"]
    require(code is None or type(code) is int and 100 <= code <= 599, "REPLAY_GAP_MODEL_STATUS_INVALID")
    before = identity_state(operation["model_before"], model)
    after = identity_state(operation["model_after"], model)
    if operation["state"] == "COMPLETE":
        require(code == 200 and response_hash is not None and before == after == "MATCHED", "REPLAY_GAP_MODEL_COMPLETION_UNSUPPORTED")
    # 错误原文与模型内容均留在原件。这里只发布经验证的状态、摘要与固定分类。
    return {"state":operation["state"], "upstream_http_status":code, "request_sha256":request_hash, "response_sha256":response_hash,
            "before_identity":before, "after_identity":after,
            "recorded_transport_error":"NAME_RESOLUTION" if operation.get("error_code") == "gaierror" else
            "OTHER_RECORDED" if operation.get("error_code") else None}


def project_waiting_job(basis, case, admitted_job, observation):
    """把原观察的单个截面投影为可读事实。仅在请求、对象与部署归属一致时解读模型回执。"""
    job = observation["result"]["job"]
    scope = {key:case[key] for key in SCOPE_KEYS}
    require(observation["experiment_id"] == basis["experiment_id"] and observation["candidate_sha"] == basis["candidate"]["sut_commit"] and
            observation["deployment_binding"] == basis and observation["scope"] == scope and
            observation["requested_job_id"] == admitted_job == job["job_id"] and job["tenant_id"] == case["tenant_id"] and
            observation["wait_status"] == "WAITING" and job["status"] == observation["job_state"] and
            job["status"] in {"PROCESSING", "QUEUED", "PENDING", "ACCEPTED"}, "REPLAY_GAP_WAITING_JOB_SCOPE_CHANGED")
    observed_at = datetime.fromisoformat(observation["observed_at"])
    require(observed_at.tzinfo is not None, "REPLAY_GAP_OBSERVATION_TIME_REQUIRED")
    originals = observation["model_originals"]
    require(isinstance(originals,list) and len(originals) <= 1, "REPLAY_GAP_AMBIGUOUS_MODEL_OBSERVATION")
    outlet = None
    status = originals[0]["http_status"] if originals else None
    require(not originals or type(status) is int and 100 <= status <= 599, "REPLAY_GAP_MODEL_STATUS_INVALID")
    if status == 200:
        outlet = outlet_observation(originals[0],basis,job)
    return {"job_ref":"job:" + digest([basis["experiment_id"],case["tenant_id"],admitted_job]), "observed_at":observation["observed_at"],
            "case_scope_sha256":digest(scope), "job_state":job["status"], "wait_status":"WAITING", "model_outlet":outlet,
            "model_record_http_status":status}


def last_poll_observation(observed):
    """wait_job 先写每次观察原件，再给最后一次结果附上等待状态。两份记录必须指向同一个截面。"""
    refs = [ref for ref in observed["evidence_refs"] if ref["label"] == "business_observation"]
    require(refs, "REPLAY_GAP_POLL_ORIGINAL_REQUIRED")
    last = refs[-1]
    raw = read_private(Path(last["path"]))
    result = observed["result"]
    require(sha256(raw).hexdigest() == last["sha256"] and json.loads(raw)["payload"] ==
            {key:value for key,value in result.items() if key != "wait_status"}, "REPLAY_GAP_POLL_ORIGINAL_CHANGED")
    return result


def resolve_job_gap(config, reader_file, permit_id, expected_readback, side, label):
    """封存的 B/C 原件 → 已缺失的首 Job 义务 → 同一许可的受理和最后一次有界观察。重读不派发任何操作。"""
    require(side in SIDES and label in CASES and re.fullmatch(r"[0-9a-f]{64}",expected_readback), "REPLAY_GAP_SELECTOR_INVALID")
    pair = read_cases(config,permit_id,reader_file)
    require(pair["readback_sha256"] == expected_readback, "REPLAY_GAP_PARENT_CHANGED")
    result = next(row for row in pair["sides"][side]["observations"] if row["case"] == label)
    require(result["status"] == "INCOMPLETE" and "observe.j1" in result["gaps"], "REPLAY_GAP_NO_OPEN_JOB_OBLIGATION")
    controller = open_installation(config,permit_reader=reader_file)
    reader = CompletionReader(reader_file)
    snapshot = reader.snapshot(permit_id)
    permit = controller.scoped_permit(permit_id)
    require(permit == snapshot["permit"] and permit["status"] == "REVOKED" and permit["binding_digest"] == pair["execution_permit_binding_sha256"],
            "REPLAY_GAP_PERMIT_CHANGED")
    expected = permit["binding"][side]
    directory = Path(controller.phase[side]["directory"])
    experiment = expected["experiment_id"]
    ledger = reader.experiment_snapshot(experiment)
    basis = ledger["experiment"]["configuration"]
    seed = read_private(directory/"native/seed.json")
    require(sha256(seed).hexdigest() == basis["native_seed_sha256"], "REPLAY_GAP_CASE_BINDING_CHANGED")
    case = next(row for row in json.loads(seed)["bindings"]["cases"] if row["label"] == label)
    actions = {a["operation_key"]:a for a in snapshot["actions"] if a["experiment_id"] == experiment and a["purpose"] == "EXECUTE"}
    polls = sorted(key for key in actions if re.fullmatch(re.escape(label) + r"\.observe\.j1\.[1-3]",key))
    require(polls and label + ".submit" in actions and all(actions[key]["status"] == "COMPLETED" for key in polls),
            "REPLAY_GAP_OBSERVATION_UNSETTLED")

    def original(key):
        action = actions[key]
        require(scope_for_action(permit,action) == side and action["status"] == "COMPLETED", "REPLAY_GAP_ACTION_SCOPE_CHANGED")
        receipt = completed_original(ledger,expected,action,directory)
        require(receipt is not None and bounded_original(action,receipt) == action["receipt"], "REPLAY_GAP_RECEIPT_CHANGED")
        return next(row for row in ledger["operations"] if row["operation_key"] == key)

    admitted, observed = original(label+".submit"), original(polls[-1])
    admission, request = admitted["result"], admitted["request"]
    http_refs = [ref for ref in admitted["evidence_refs"] if ref["label"] == "http_receipt"]
    require(len(http_refs) == 1, "REPLAY_GAP_ADMISSION_CHANGED")
    wire = read_private(Path(http_refs[0]["path"]))
    require(sha256(wire).hexdigest() == http_refs[0]["sha256"] and json.loads(wire)["payload"] ==
            {"http_status":admission["status"],"receipt":admission}, "REPLAY_GAP_ADMISSION_CHANGED")
    job = admission["response"]["job_id"]
    require(admitted["request_sent"] is True and admitted["dispatch_count"] == 1 and admission["status"] == 202 and
            admission["path"] == request["path"] == "/integrations/disputes" and request["body"] ==
            {**{k:case[k] for k in ("tenant_id","conversation_id","invoice_id")},"operation_key":experiment+":"+label+":submit"} and
            isinstance(job,str) and re.fullmatch(r"[0-9a-f]{32}",job) and observed["request"] == {"job_id":job}, "REPLAY_GAP_ADMISSION_CHANGED")
    body = {"schema_version":1,"scope":"SEALED_JOB_GAP_AT_ORIGINAL_OBSERVATION", "run_id":pair["run_id"],"permit_id":str(permit_id),
            "parent_readback_sha256":expected_readback,"repair_subject_sha256":pair["repair_subject_sha256"],"side":side,"case":label,
            "baseline_sha":pair["baseline_sha"],"candidate_sha":pair["candidate_sha"],"accepted_plan_binding_sha256":pair["accepted_plan_binding_sha256"],
            "experiment_id":experiment,"version_sha":expected["candidate_sha"],"gap_ref":label+"."+side,"stage":"observe.j1","attempts":len(polls),
            "admission_receipt_sha256":digest(actions[label+".submit"]["receipt"]),"observation_receipt_sha256":digest(actions[polls[-1]]["receipt"]),
            **project_waiting_job(basis,case,job,last_poll_observation(observed)),"paired_verdict":pair["case_verdicts"][label],
            "coverage_updated":False,"release_authorized":False}
    public = {**body,"witness_sha256":digest(body)}
    # 只有独立探针需要真实查询键。MCP 和公开 CLI 通过 read_job_gap 只能取得上面的脱敏观察。
    original = observed["result"]["result"]["job"]
    target = {key:original[key] for key in ("job_id","tenant_id","ticket_id","ticket_revision")}
    return public, {"job":target,"basis":basis,"product_repo":Path(controller.phase[side]["product_repo"])}


def read_job_gap(config, reader_file, permit_id, expected_readback, side, label):
    """从已关闭的许可重建可交给模型的观察，保留私有工单标识和数据库连线的边界。"""
    public, _ = resolve_job_gap(config, reader_file, permit_id, expected_readback, side, label)
    return public


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config",type=Path,required=True)
    parser.add_argument("--permit-reader-dsn-file",type=Path,required=True)
    parser.add_argument("--permit-id",type=UUID,required=True)
    parser.add_argument("--readback-sha256",required=True)
    parser.add_argument("--side",choices=SIDES,required=True)
    parser.add_argument("--case",choices=CASES,required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(read_job_gap(args.config,args.permit_reader_dsn_file,args.permit_id,args.readback_sha256,args.side,args.case)))
    except Exception as error:
        print(json.dumps({"status":"SEALED_JOB_GAP_UNAVAILABLE","error_code":getattr(error,"code",type(error).__name__)}))
        raise SystemExit(2) from None
