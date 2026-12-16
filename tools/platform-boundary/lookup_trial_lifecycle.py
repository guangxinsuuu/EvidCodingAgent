"""组件实验的停止协议。短锁排列派发、停止与封存，长锁只负责一个实验的执行和清理。"""
from contextlib import contextmanager
import fcntl
import json
import os
import re
import secrets
import stat
import time

from native_replay_review_reader import install_file
from phase_evidence import canonical,digest,read_private,require

HEX=re.compile(r"[a-f0-9]{64}")
ROLES=("database","baseline","candidate")


def write_once(path,value):
    """凭据仍有独立的 16 KiB 上限。试验回执可包含多组 HTTP 实测，写回比较必须容纳同一份规范字节。"""
    data=canonical(value)
    require(install_file(path,data,limit=131_072)==data,"LOOKUP_JOURNAL_CONFLICT")


def read(path):
    return json.loads(read_private(path,limit=32_768))


@contextmanager
def dispatch_gate(directory):
    """Docker 创建/启动和终态提交各自只占用一个短锁。停止成功登记后，新的副作用不会越过它。"""
    fd=os.open(directory/"dispatch.lock",os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    with os.fdopen(fd,"rb") as stream:
        st=os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,"LOOKUP_GATE_UNAVAILABLE")
        deadline=time.monotonic()+6
        while True:
            try:fcntl.flock(stream,fcntl.LOCK_EX|fcntl.LOCK_NB);break
            except BlockingIOError:
                require(time.monotonic()<deadline,"LOOKUP_DISPATCH_GATE_BUSY");time.sleep(.04)
        yield


def intent_value(trial):
    return {"schema_version":1,"intent":"STOP_ORIGINAL_TRIAL","plan_sha256":trial.identity,"trial_id":trial.plan["trial_id"]}


def stopping(trial):
    path=trial.directory/"stop-intent.json"
    if not path.exists():return False
    require(read(path)==intent_value(trial),"LOOKUP_STOP_INTENT_CHANGED")
    return True


def allowed(trial,operation):
    with dispatch_gate(trial.directory):
        require(not stopping(trial),"LOOKUP_TRIAL_STOP_REQUESTED")
        return operation()


def request_stop(trial,expected):
    require(expected==trial.identity,"LOOKUP_STOP_REQUIRES_EXACT_PLAN")
    require(read(trial.directory/"plan.json")==trial.plan,"LOOKUP_JOURNAL_CONFLICT")
    with dispatch_gate(trial.directory):
        # 成功结果与停止登记有唯一顺序。已封存的试验只会返回原结果。
        if not (trial.directory/"result.json").exists():
            write_once(trial.directory/"stop-intent.json",intent_value(trial))


def creation_ticket(trial,role,image,network,create=False):
    """先记不可猜的创建标记，再调用 Docker；进程丢在 create 回执之前也能认回唯一原容器。"""
    require(role in ROLES,"LOOKUP_ROLE_INVALID")
    path=trial.directory/(role+".creation.json")
    identity={"plan_sha256":trial.identity,"role":role,"image":image,"network":network}
    if create:
        value=json.loads(install_file(path,canonical({**identity,"nonce":secrets.token_hex(32)})))
    elif path.exists():value=read(path)
    else:return None
    require(isinstance(value,dict) and set(value)=={*identity,"nonce"} and all(value[k]==v for k,v in identity.items()) and
            isinstance(value["nonce"],str) and HEX.fullmatch(value["nonce"]),"LOOKUP_CREATION_IDENTITY_CHANGED")
    return value["nonce"]


def start_ticket(trial,role,identifier,create=False):
    """在 docker start 前登记唯一派发；若已登记而容器仍为 created，重启只能查原容器或停止。"""
    path=trial.directory/(role+".start.json")
    expected={"plan_sha256":trial.identity,"role":role,"container_ref":digest(identifier)}
    if path.exists():
        require(read(path)==expected,"LOOKUP_START_IDENTITY_CHANGED")
        require(not create,"LOOKUP_START_UNCONFIRMED")
        return True
    if create:write_once(path,expected)
    return create


def resource_inventory(trial):
    """清理前先封存观察。进程曾启动且没有可验回执时记 UNKNOWN，避免停止被误当成未执行。"""
    inventory={};database_id=None
    for role in ROLES:
        is_db=role=="database";version=trial.plan["versions"]["baseline" if is_db else role]
        image=version["postgres_image_id" if is_db else "product_image_id"]
        identifier_path=trial.directory/(role+".id.json");creation_path=trial.directory/(role+".creation.json")
        binding=read(identifier_path) if identifier_path.exists() else None
        network="none" if is_db else "container:"+database_id if database_id else None
        if network is None:
            require(binding is None and not creation_path.exists(),"LOOKUP_DATABASE_BINDING_UNAVAILABLE")
            inventory[role]={"resource":"NO_ISSUE_RECORDED","result":"NOT_DISPATCHED"};continue
        nonce=creation_ticket(trial,role,image,network)
        if binding:
            require(set(binding)=={"id","image","network"} and HEX.fullmatch(binding["id"]) and binding["image"]==image and binding["network"]==network,
                    "LOOKUP_CONTAINER_SCOPE_CHANGED")
        current=trial.inspect(role,image,network)
        if current:
            identifier,state=current
            require(state in {"created","running","exited","dead","paused","restarting"} and (binding and binding["id"]==identifier or not binding and nonce),
                    "LOOKUP_UNOWNED_CONTAINER")
            if not binding:write_once(identifier_path,{"id":identifier,"image":image,"network":network})
        else:identifier,state=(binding["id"] if binding else None),"MISSING"
        if is_db:database_id=identifier
        receipt_path=trial.directory/(role+".result.json")
        dispatched=start_ticket(trial,role,identifier) if identifier else False
        item={"resource":state.upper() if binding or nonce or current else "NO_ISSUE_RECORDED",
              "result":"UNKNOWN" if dispatched or (binding or nonce or current) and state!="created" else "NOT_DISPATCHED"}
        if is_db:item["result"]="INFRASTRUCTURE_ONLY"
        if identifier:item["container_ref"]=digest(identifier)
        if not is_db and receipt_path.exists():
            receipt=read(receipt_path); fingerprint=receipt.pop("receipt_sha256",None)
            require(identifier and receipt["plan_sha256"]==trial.identity and receipt["side"]==role and digest(receipt)==fingerprint and
                    receipt["observation"]["container_ref"]==digest(identifier),"LOOKUP_PROCESS_RECEIPT_CHANGED")
            item.update(result="PRIOR_PROCESS_RECEIPT",receipt_sha256=fingerprint)
        inventory[role]=item
    return inventory


def stopped_result(trial):
    result=read(trial.directory/"stopped.json");body={k:v for k,v in result.items() if k!="stop_sha256"}
    capture=read(trial.directory/"stop-resources.json")
    require(stopping(trial) and body=={"status":"LOOKUP_TRIAL_STOPPED","trial_id":trial.plan["trial_id"],"plan_sha256":trial.identity,
            "resources":capture["resources"],"resources_sha256":digest(capture),"cleanup_complete":True,"component_verdict":None,
            "current_candidate_coverage":[],"release_authorized":False} and capture["trial_id"]==trial.plan["trial_id"] and capture["plan_sha256"]==trial.identity and
            result["stop_sha256"]==digest(body) and not (trial.directory/"result.json").exists(),"LOOKUP_STOP_SETTLEMENT_CHANGED")
    return result


def finish_stop(trial):
    """长锁所有者保存清理前截面，再清理登记资源。清理中崩溃会复用同一截面和已有回执。"""
    path=trial.directory/"stop-resources.json"
    require(stopping(trial) and not (trial.directory/"result.json").exists(),"LOOKUP_STOP_SETTLEMENT_CHANGED")
    if (trial.directory/"stopped.json").exists():return stopped_result(trial)
    if not path.exists():
        write_once(path,{"trial_id":trial.plan["trial_id"],"plan_sha256":trial.identity,"resources":resource_inventory(trial)})
    capture=read(path)
    require(capture["trial_id"]==trial.plan["trial_id"] and capture["plan_sha256"]==trial.identity and set(capture["resources"])==set(ROLES),
            "LOOKUP_STOP_SETTLEMENT_CHANGED")
    # 重试清理前重新核对每个登记 id。若名称如今指向其他容器，宁可等待操作员处理也不删除它。
    for role,item in capture["resources"].items():
        binding=trial.directory/(role+".id.json")
        require((binding.exists() and digest(read(binding)["id"])==item.get("container_ref")) or
                (not binding.exists() and "container_ref" not in item),"LOOKUP_STOP_RESOURCE_CHANGED")
    trial.cleanup()
    body={"status":"LOOKUP_TRIAL_STOPPED","trial_id":trial.plan["trial_id"],"plan_sha256":trial.identity,"resources":capture["resources"],
          "resources_sha256":digest(capture),"cleanup_complete":True,"component_verdict":None,"current_candidate_coverage":[],"release_authorized":False}
    write_once(trial.directory/"stopped.json",{**body,"stop_sha256":digest(body)})
    return stopped_result(trial)
