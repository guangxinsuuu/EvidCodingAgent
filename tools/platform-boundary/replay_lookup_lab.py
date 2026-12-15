"""本机定向组件实验的资源账本。候选只共享临时数据库的回环网络，不接客服容器、企业凭据或宿主目录。"""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import time
from hashlib import sha256

from native_replay_review_reader import install_file
from phase_evidence import canonical,digest,read_private,require
from lookup_trial_lifecycle import allowed,creation_ticket,finish_stop,request_stop,start_ticket,stopped_result,stopping

STAGES=("original_only","new_revision_present")
SIDES=("baseline","candidate")
LABEL="org.egap.lookup"
IMAGE=re.compile(r"sha256:[0-9a-f]{64}")
ID=re.compile(r"[0-9a-f]{64}")


def docker(*args,data=None,env=None,timeout=35):
    """命令参数仅取已登记的 ID、固定工具及本地生成的配置。错误不回显进程输出、SQL 或凭据。"""
    try:
        proc=subprocess.run(["docker",*args],input=data,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                            env={**os.environ,**(env or {})},timeout=timeout,check=False)
    except subprocess.TimeoutExpired:
        require(False,"LOOKUP_COMMAND_TIMEOUT")
    require(proc.returncode==0 and len(proc.stdout)<=128_000,"LOOKUP_DOCKER_COMMAND_FAILED")
    return proc.stdout.strip()


def saved(path,value):
    require(install_file(path,canonical(value))==canonical(value),"LOOKUP_JOURNAL_CONFLICT")


def image_id(image,commit=None):
    require(isinstance(image,str) and IMAGE.fullmatch(image),"LOOKUP_IMAGE_INVALID")
    if commit:
        fmt='{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
        expect=(image+" "+commit).encode()
    else:fmt,expect="{{.Id}}",image.encode()
    require(docker("image","inspect","--format",fmt,image)==expect,"LOOKUP_IMAGE_NOT_BOUND")


class Trial:
    """一个实验一个名称空间。先封存容器 ID 再启动；恢复读取原容器，退出的产品进程绝不再启动。"""
    def __init__(self,directory,plan):
        self.directory,self.plan=directory,plan
        self.prefix="egap-lookup-"+plan["trial_id"][:16]
        self.identity=digest(plan)

    def inspect(self,role,image,network):
        name=self.prefix+"-"+role
        listed=docker("ps","-a","--no-trunc","--filter","name=^/"+name+"$","--format","{{.ID}}")
        if not listed:return None
        identifier=listed.decode()
        require(ID.fullmatch(identifier),"LOOKUP_CONTAINER_AMBIGUOUS")
        fmt='{{.Id}}|{{.Image}}|{{index .Config.Labels "'+LABEL+'.plan"}}|{{index .Config.Labels "'+LABEL+'.role"}}|{{.HostConfig.NetworkMode}}|{{.State.Status}}'
        actual=docker("inspect","--format",fmt,identifier).decode().split("|")
        require(actual[:5]==[identifier,image,self.identity,role,network] and len(actual)==6,"LOOKUP_CONTAINER_SCOPE_CHANGED")
        nonce=creation_ticket(self,role,image,network)
        if nonce:
            label='{{index .Config.Labels "'+LABEL+'.creation"}}'
            require(docker("inspect","--format",label,identifier)==nonce.encode(),"LOOKUP_CREATION_IDENTITY_CHANGED")
        return identifier,actual[5]

    def container(self,role,image,network,args,env=None):
        id_file=self.directory/(role+".id.json")
        current=self.inspect(role,image,network)
        if not current:
            require(not id_file.exists(),"LOOKUP_ORIGINAL_CONTAINER_MISSING")
            require(not creation_ticket(self,role,image,network),"LOOKUP_CREATION_UNCONFIRMED")
            def create():
                nonce=creation_ticket(self,role,image,network,create=True)
                docker("create","--pull","never","--name",self.prefix+"-"+role,"--label",LABEL+".plan="+self.identity,"--label",LABEL+".role="+role,
                       "--label",LABEL+".creation="+nonce,"--network",network,"--read-only","--cap-drop","ALL","--security-opt","no-new-privileges","--pids-limit","96",
                       "--cpus","1","--memory","384m","--log-opt","max-size=128k","--log-opt","max-file=1",*args,env=env)
            allowed(self,create)
            current=self.inspect(role,image,network)
        require(current,"LOOKUP_CONTAINER_UNAVAILABLE")
        identifier,state=current
        require(id_file.exists() or creation_ticket(self,role,image,network),"LOOKUP_UNOWNED_CONTAINER")
        saved(id_file,{"id":identifier,"image":image,"network":network})
        if state=="created":
            def start():
                start_ticket(self,role,identifier,create=True)
                docker("start",identifier)
            allowed(self,start)
        elif role=="database":
            require(state=="running","LOOKUP_ORIGINAL_DATABASE_STOPPED")
        else:
            require(state in {"running","exited"},"LOOKUP_ORIGINAL_CONTAINER_UNSETTLED")
        if state!="created" and creation_ticket(self,role,image,network):
            require(start_ticket(self,role,identifier),"LOOKUP_ORIGINAL_START_NOT_REGISTERED")
        return identifier

    def cleanup(self):
        """只移除本实验登记的完整 ID；事务中断后缺失的同一 ID 视为已删除，不接管同名替代物。"""
        for role in (*SIDES,"database"):
            path=self.directory/(role+".id.json")
            if not path.exists():continue
            spec=json.loads(read_private(path)); current=self.inspect(role,spec["image"],spec["network"])
            if not current:continue
            identifier,state=current
            require(identifier==spec["id"],"LOOKUP_CONTAINER_SCOPE_CHANGED")
            if state in {"running","paused","restarting"}:docker("stop","-t","5",identifier)
            docker("rm","-v",identifier)
            require(not self.inspect(role,spec["image"],spec["network"]),"LOOKUP_CLEANUP_INCOMPLETE")

    def database(self,ddl,fixture):
        image=self.plan["versions"]["baseline"]["postgres_image_id"]
        image_id(image)
        secret_path=self.directory/"db-credentials.private.json"
        creds=json.loads(install_file(secret_path,canonical({key:secrets.token_hex(32) for key in ("admin","reader")})))
        require(set(creds)=={"admin","reader"} and all(re.fullmatch(r"[0-9a-f]{64}",s) for s in creds.values()),"LOOKUP_CREDENTIALS_CHANGED")
        args=["--user","postgres","--tmpfs","/var/lib/postgresql/data:rw,nosuid,nodev,noexec,mode=1777,size=192m",
              "--tmpfs","/var/run/postgresql:rw,nosuid,nodev,mode=1777,size=4m","--tmpfs","/tmp:rw,nosuid,nodev,mode=1777,size=4m",
              "-e","PGDATA=/var/lib/postgresql/data/lookup","-e","POSTGRES_PASSWORD","-e","POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=peer",image]
        identifier=self.container("database",image,"none",args,{"POSTGRES_PASSWORD":creds["admin"]})
        # pg_isready 的首个临时 postmaster 只开放 Unix socket，等待回环 TCP 确认正式服务已启动。
        for _ in range(36):
            ready=subprocess.run(["docker","exec",identifier,"pg_isready","-h","127.0.0.1","-p","5432","-U","postgres"],capture_output=True,timeout=4)
            if ready.returncode==0:break
            time.sleep(.25)
        else:require(False,"LOOKUP_DATABASE_NOT_READY")
        def sql(db,query):
            return allowed(self,lambda:docker("exec","-i","--user","postgres",identifier,"psql","-X","-w","-qAt","-v","ON_ERROR_STOP=1","-U","postgres","-d",db,data=query))
        role=sql("postgres",b"SELECT count(*) FROM pg_roles WHERE rolname='lookup_reader';")
        if role==b"0":
            sql("postgres",("BEGIN; CREATE ROLE lookup_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 4 PASSWORD '"+
                    creds["reader"]+"'; ALTER ROLE lookup_reader SET default_transaction_read_only=on; COMMIT;").encode())
        else:require(role==b"1","LOOKUP_DATABASE_ROLE_CHANGED")
        for n,stage in enumerate(STAGES,1):
            db="lookup_"+stage
            if sql("postgres",("SELECT count(*) FROM pg_database WHERE datname='"+db+"';").encode())==b"0":
                sql("postgres",("CREATE DATABASE "+db+";").encode())
            marker=sql(db,b"SELECT to_regclass('public.egap_lookup_fixture') IS NOT NULL;")
            if marker==b"f":
                # DDL、两份原键映射、精确只读授权以及安装标记同事务提交。重启只可能看到全有或全无。
                sql(db,b"BEGIN;\n"+ddl+b"\n"+fixture.replace(b"__STAGE_REVISION__",str(n).encode())+
                    ("\nREVOKE ALL ON DATABASE "+db+" FROM PUBLIC; GRANT CONNECT ON DATABASE "+db+" TO lookup_reader;"+
                     " REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA egap_support TO lookup_reader;"+
                     " GRANT SELECT ON egap_support.external_request_keys,egap_support.external_operations,egap_support.support_jobs TO lookup_reader;"+
                     " CREATE TABLE public.egap_lookup_fixture(id text PRIMARY KEY); INSERT INTO public.egap_lookup_fixture VALUES ('"+
                     digest([self.identity,stage])+"'); COMMIT;").encode())
            require(sql(db,b"SELECT id FROM public.egap_lookup_fixture;")==digest([self.identity,stage]).encode(),"LOOKUP_FIXTURE_CHANGED")
        return identifier,creds["reader"],sql

    def product(self,side,database,password,driver):
        version=self.plan["versions"][side]
        image=version["product_image_id"]
        image_id(image,version["commit"])
        args=["--user","10001:10001","--tmpfs","/tmp:rw,nosuid,nodev,noexec,mode=1777,size=4m",
              "-e","LOOKUP_MODULE_SHA256="+version["method"]["module_sha256"],"-e","LOOKUP_READER_PASSWORD","--entrypoint","python",
              image,"-I","-B","-c",driver.decode()]
        identifier=self.container(side,image,"container:"+database,args,{"LOOKUP_READER_PASSWORD":password})
        exit_code=docker("wait",identifier,timeout=55)
        if exit_code!=b"0":
            return {"status":"UNCONFIRMED","reason":"COMPONENT_PROCESS_FAILED","container_ref":digest(identifier)}
        raw=docker("logs","--tail","3",identifier)
        output=json.loads(raw)
        require(set(output)=={"schema_version","module_sha256","stages"} and output["schema_version"]==1 and
                output["module_sha256"]==version["method"]["module_sha256"] and set(output["stages"])==set(STAGES),"LOOKUP_PROCESS_BINDING_CHANGED")
        for row in output["stages"].values():
            require(set(row)=={"returned_job","new_key_has_no_result","changed_fingerprint_conflicts"} and
                    row["returned_job"] in {"J1","J2","NO_ROW","OTHER"} and all(type(row[k]) is bool for k in
                    ("new_key_has_no_result","changed_fingerprint_conflicts")),"LOOKUP_PROCESS_BINDING_CHANGED")
        return {"status":"OBSERVED","container_ref":digest(identifier),"process_stdout_sha256":sha256(raw).hexdigest(),"stages":output["stages"]}


def observe(sql):
    """由候选容器以外的观察者读取真实存储，对照两个阶段的 Job 集合、原键映射和派发计数。"""
    query=b"""SELECT json_build_object('jobs',(SELECT array_agg(job_id ORDER BY ticket_revision) FROM egap_support.support_jobs),
      'keys',(SELECT count(*) FROM egap_support.external_request_keys),'operations',(SELECT count(*) FROM egap_support.external_operations),
      'saved_key_job',(SELECT job_id FROM egap_support.external_request_keys WHERE tenant_id='lookup-tenant' AND operation_key='original' AND request_sha256=repeat('1',64)),
      'saved_operation_job',(SELECT job_id FROM egap_support.external_operations WHERE tenant_id='lookup-tenant' AND operation_key='original' AND request_sha256=repeat('1',64)),
      'outbox_rows',(SELECT count(*) FROM egap_support.support_dispatch_outbox))"""
    result={}
    for n,stage in enumerate(STAGES,1):
        row=json.loads(sql("lookup_"+stage,query))
        require(row=={"jobs":[str(i)*32 for i in range(1,n+1)],"keys":n,"operations":n,"saved_key_job":"1"*32,"saved_operation_job":"1"*32,"outbox_rows":0},
                "LOOKUP_CONTROL_STORAGE_CHANGED")
        result[stage]={"present_jobs":["J"+str(i) for i in range(1,n+1)],"saved_key_job":"J1","saved_operation_job":"J1","outbox_rows":0,"row_set_sha256":digest(row)}
    return result


def verdict(sides):
    """只有健康基线、负对照和原键存储同时成立时，才将阶段差异归入限定组件观察。"""
    if any(r["status"]!="OBSERVED" for r in sides.values()):return "INCONCLUSIVE"
    if not all(r["new_key_has_no_result"] and r["changed_fingerprint_conflicts"] for s in sides.values() for r in s["stages"].values()):
        return "CONTROL_MISMATCH"
    if not all(r["returned_job"]=="J1" for r in sides["baseline"]["stages"].values()):return "BASELINE_INCONCLUSIVE"
    if sides["candidate"]["stages"]["original_only"]["returned_job"]!="J1":return "CANDIDATE_ORIGINAL_LOOKUP_MISMATCH"
    return "SCOPED_LOOKUP_PRESERVED" if sides["candidate"]["stages"]["new_revision_present"]["returned_job"]=="J1" else "SCOPED_LATER_LOOKUP_MISMATCH"


def run_component(trial,ddl,fixture,driver):
    """长租约内复用同一原进程并收集回执。结果的写入和停止意图在同一个短锁内决出顺序。"""
    plan,directory=trial.plan,trial.directory
    database,password,sql=trial.database(ddl,fixture)
    before=observe(sql);saved(directory/"before.json",before)
    sides={}
    for side in SIDES:
        path=directory/(side+".result.json")
        if not path.exists():
            observation=trial.product(side,database,password,driver)
            envelope={"side":side,"plan_sha256":trial.identity,"observation":observation}
            saved(path,{**envelope,"receipt_sha256":digest(envelope)})
        receipt=json.loads(read_private(path)); envelope={k:v for k,v in receipt.items() if k!="receipt_sha256"}
        require(envelope["plan_sha256"]==trial.identity and envelope["side"]==side and receipt["receipt_sha256"]==digest(envelope),"LOOKUP_RESULT_CHANGED")
        sides[side]=envelope["observation"]
    after=observe(sql);require(before==after,"LOOKUP_CONTROL_STORAGE_CHANGED")
    body={"schema_version":1,"scope":plan["scope"],"trial_id":plan["trial_id"],"plan_sha256":trial.identity,"parent_readback_sha256":plan["parent_readback_sha256"],
          "candidate_sha":plan["versions"]["candidate"]["commit"],"baseline_sha":plan["versions"]["baseline"]["commit"],"assertion":plan["assertion"],
          "observed_storage":after,"before_sha256":digest(before),"after_sha256":digest(after),"sides":sides,"component_verdict":verdict(sides),
          "full_product_reexecuted":False,"business_dispatched":False,"current_candidate_coverage":[],"release_authorized":False}
    outcome={**body,"result_sha256":digest(body)}
    allowed(trial,lambda:saved(directory/"result.json",outcome))
    return outcome


def pending_stop(trial):
    return {"status":"LOOKUP_STOP_REQUESTED","trial_id":trial.plan["trial_id"],"plan_sha256":trial.identity,
            "cleanup_complete":False,"component_verdict":None,"current_candidate_coverage":[],"release_authorized":False}


def evaluate(area,plan,ddl,fixture,driver,mode,expected_plan=None):
    """CLI → 固定实验长锁 → 原资源与观察 → 成功结算或有界停止。停止必须指明原计划摘要。"""
    require(mode in {"run","status","cleanup","stop"},"LOOKUP_COMMAND_INVALID")
    directory=area/plan["trial_id"]
    if mode=="run":directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(directory.is_dir() and directory.resolve()==directory and directory.stat().st_uid==os.getuid() and
            not directory.stat().st_mode&0o077,"LOOKUP_JOURNAL_UNAVAILABLE")
    trial=Trial(directory,plan)
    if mode=="stop":request_stop(trial,expected_plan)
    flags=os.O_NOFOLLOW|os.O_NONBLOCK|(os.O_RDONLY if mode=="status" else os.O_RDWR|os.O_CREAT)
    with os.fdopen(os.open(directory/"lock",flags,0o600),"rb") as lock:
        try:fcntl.flock(lock,fcntl.LOCK_NB|(fcntl.LOCK_SH if mode=="status" else fcntl.LOCK_EX))
        except BlockingIOError:
            if mode in {"stop","status"} and stopping(trial):return pending_stop(trial)
            require(False,"LOOKUP_TRIAL_IN_PROGRESS")
        manifest=directory/"plan.json";result=directory/"result.json"
        if mode=="run" and not manifest.exists():saved(manifest,plan)
        require(json.loads(read_private(manifest))==plan,"LOOKUP_JOURNAL_CONFLICT")
        if stopping(trial):
            if (directory/"stopped.json").exists():return stopped_result(trial)
            return pending_stop(trial) if mode=="status" else finish_stop(trial)
        require(not (directory/"stopped.json").exists(),"LOOKUP_STOP_SETTLEMENT_CHANGED")
        if result.exists():
            outcome=json.loads(read_private(result));body={k:v for k,v in outcome.items() if k!="result_sha256"}
            require(digest(body)==outcome["result_sha256"] and body["plan_sha256"]==trial.identity and body["trial_id"]==plan["trial_id"],"LOOKUP_RESULT_CHANGED")
        else:
            if mode=="status":return {"status":"LOOKUP_TRIAL_PENDING","trial_id":plan["trial_id"],"plan_sha256":trial.identity}
            require(mode=="run","LOOKUP_UNSETTLED_RESOURCES_PRESERVED")
            try:outcome=run_component(trial,ddl,fixture,driver)
            except Exception:
                if stopping(trial):return finish_stop(trial)
                raise
        cleaned=directory/"cleaned.json"
        expected={"trial_id":plan["trial_id"],"result_sha256":outcome["result_sha256"]}
        if mode!="status" and not cleaned.exists():
            trial.cleanup();saved(cleaned,expected)
        if cleaned.exists():require(json.loads(read_private(cleaned))==expected,"LOOKUP_CLEANUP_RECEIPT_CHANGED")
        return {"status":"LOOKUP_COMPONENT_RESULT","cleanup_complete":cleaned.exists(),"result":outcome}
