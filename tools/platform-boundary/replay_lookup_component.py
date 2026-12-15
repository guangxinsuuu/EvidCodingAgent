"""为 R6 的原键查找做定向组件实验。在独立的合成数据库中运行已封存的 B/C1 镜像，不派发原业务许可。"""
import argparse
import ast
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

from github_r6_replay_case_readback import read_cases
from github_r6_replay_runner import open_installation
from phase_evidence import ROOT, digest, read_private, require
from replay_lookup_lab import evaluate

CAPABILITY="saas.original-key.lookup-component.v1"
MODULE="src/genai_support/integrations/persistence.py"
MIGRATIONS=("migrations/001.sql","migrations/002_integrations.sql","migrations/003_commercial.sql")
POLICY=ROOT/"protocols/verify-agent/assertions/saas-post-reevaluation-replay.v1.json"
AREA=ROOT/"artifacts/r6-lookup-components"


def git(repo,*args):
    proc=subprocess.run(["git","-C",str(repo),*args],stdin=subprocess.DEVNULL,capture_output=True,timeout=10,check=False)
    require(proc.returncode==0 and len(proc.stdout)<512_000,"LOOKUP_SOURCE_NOT_BOUND")
    return proc.stdout


def method_source(content):
    """比较方法体的语法变化。注释或格式改动不会触发 SQL 实验；不依赖重构前的变量名或某段 SQL 文本。"""
    cls=[node for node in ast.parse(content).body if isinstance(node,ast.ClassDef) and node.name=="IntegrationStore"]
    require(len(cls)==1,"LOOKUP_METHOD_UNAVAILABLE")
    methods=[node for node in cls[0].body if isinstance(node,ast.FunctionDef) and node.name=="operation"]
    require(len(methods)==1,"LOOKUP_METHOD_UNAVAILABLE")
    method=methods[0];args=method.args
    require(not args.vararg and not args.kwarg and not args.kwonlyargs and not args.posonlyargs and
            [a.arg for a in args.args]==["self","tenant","key","request_sha"],"LOOKUP_SIGNATURE_CHANGED")
    return {"syntax_sha256":sha256(ast.dump(method,include_attributes=False).encode()).hexdigest(),
            "module_sha256":sha256(content).hexdigest(),"first_line":method.lineno,"last_line":method.end_lineno}


def selection(config,reader,permit_id,expected):
    """通过原许可、审批、Git 树和定版条款选择实验。历史 HTTP 结果只作为调查起点，不能填入新实验结果。"""
    require(re.fullmatch(r"[a-f0-9]{64}",expected),"LOOKUP_PARENT_REQUIRED")
    pair=read_cases(config,permit_id,reader)
    require(pair["readback_sha256"]==expected and pair["execution_permission_now"]=="REVOKED","LOOKUP_PARENT_CHANGED")
    controller=open_installation(config,permit_reader=reader)
    retained=controller.subject["retained_obligation"];assertion=retained["acceptance_assertion"]
    policy=json.loads(POLICY.read_bytes())
    require(retained["requirement_ref"]==policy["requirement_ref"]=="R6" and digest(policy)==assertion["policy_digest"] and
            assertion["source_fragment_sha256"]==policy["source_fragment_sha256"] and assertion["expected_value"]==retained["expected_value"]=="true" and
            assertion["id"]==policy["assertion"]["id"]==retained["obligation_ref"] and assertion["observation_field"]=="original_job_reused" and
            assertion["authority_scope"]=="LOCAL_CALIBRATION","LOOKUP_RULE_UNBOUND")
    repo=Path(controller.phase["candidate"]["product_repo"])
    versions={}; contents={}
    for name,version in (("baseline",controller.candidates["baseline"]),("repair_input",controller.custody["repair_input"]),("candidate",controller.candidates["candidate"])):
        commit=version["commit"]
        require(re.fullmatch(r"[0-9a-f]{40}",commit) and git(repo,"rev-parse",commit+"^{tree}").decode().strip()==version["tree"],
                "LOOKUP_SOURCE_NOT_BOUND")
        content=git(repo,"show",commit+":"+MODULE)
        migrations={path:git(repo,"show",commit+":"+path) for path in MIGRATIONS}
        if contents:
            require(migrations==contents,"LOOKUP_SCHEMA_CHANGE_REQUIRES_ANOTHER_EXPERIMENT")
        contents=migrations
        versions[name]={"commit":commit,"tree":version["tree"],"method":method_source(content)}
        if name!="repair_input":
            phase=controller.phase[name]
            basis=json.loads(read_private(Path(phase["directory"])/"candidate-binding.json"))["basis"]
            deployment=ROOT/"artifacts/product-deployments"/phase["deployment"]
            manifest=read_private(deployment/"manifest.json")
            require(sha256(manifest).hexdigest()==basis["deployment_manifest_sha256"] and basis["candidate"]["sut_commit"]==commit and
                    basis["candidate"]["sut_tree"]==version["tree"] and basis["experiment_id"]==Path(phase["directory"]).name and
                    pair["sides"][name]["trial_id"]=="r6-replay-"+digest([basis["experiment_id"],basis])[:24],"LOOKUP_DEPLOYMENT_CHANGED")
            frozen=json.loads(manifest)
            require(frozen["deployment_id"]==basis["candidate"]["deployment_id"] and frozen["product_image_id"]==basis["candidate"]["sut_image_id"],"LOOKUP_DEPLOYMENT_CHANGED")
            versions[name].update(product_image_id=frozen["product_image_id"],postgres_image_id=frozen["infrastructure"]["postgres_image_id"])
    require(versions["candidate"]["postgres_image_id"]==versions["baseline"]["postgres_image_id"],"LOOKUP_DATABASE_VERSION_CHANGED")
    changed=[name for name in ("baseline","repair_input") if versions[name]["method"]["syntax_sha256"]!=versions["candidate"]["method"]["syntax_sha256"]]
    require(changed,"LOOKUP_NO_RELEVANT_METHOD_CHANGE")
    fixture=Path(__file__).with_name("replay_lookup_fixture.sql")
    driver=Path(__file__).with_name("replay_lookup_probe.py")
    trial=digest([CAPABILITY,pair["repair_subject_sha256"],retained["obligation_ref"]])
    plan={"schema_version":1,"scope":"ISOLATED_SYNTHETIC_POSTGRES_COMPONENT","capability":CAPABILITY,"trial_id":trial,"parent_run_id":pair["run_id"],
          "parent_readback_sha256":expected,"repair_subject_sha256":pair["repair_subject_sha256"],"requirement_ref":"R6","assertion":assertion,
          "versions":versions,"module":MODULE,"method":"IntegrationStore.operation","changed_against":changed,
          "stages":["original_only","new_revision_present"],"roles":["baseline","candidate"],"factors_held_constant":["tenant","ticket","operation_key","request_fingerprint","stored_original_job"],
          "preserved_controls":["new_key_has_no_result","changed_fingerprint_conflicts"],"expected_job":"J1",
          "migrations_sha256":{p:sha256(raw).hexdigest() for p,raw in contents.items()},"fixture_sha256":sha256(fixture.read_bytes()).hexdigest(),
          "probe_sha256":sha256(driver.read_bytes()).hexdigest(),"runner_sha256":sha256(Path(__file__).with_name("replay_lookup_lab.py").read_bytes()).hexdigest(),
          "budget":{"databases":2,"product_processes":2,"lookup_calls_per_stage":3},"business_dispatch":False,"current_candidate_coverage":[],"release_authorized":False}
    return plan,b"\n".join(contents.values()),fixture.read_bytes(),driver.read_bytes()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",choices=("plan","run","status","cleanup"))
    parser.add_argument("--config",type=Path,required=True)
    parser.add_argument("--permit-reader-dsn-file",type=Path,required=True)
    parser.add_argument("--permit-id",type=UUID,required=True)
    parser.add_argument("--readback-sha256",required=True)
    args=parser.parse_args()
    try:
        os.umask(0o077)
        plan,ddl,fixture,driver=selection(args.config,args.permit_reader_dsn_file,args.permit_id,args.readback_sha256)
        result={"status":"LOOKUP_COMPONENT_SELECTED","plan":plan,"plan_sha256":digest(plan)} if args.command=="plan" else evaluate(AREA,plan,ddl,fixture,driver,args.command)
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"status":"LOOKUP_COMPONENT_UNAVAILABLE","error_code":getattr(exc,"code",type(exc).__name__)}))
        raise SystemExit(2) from None
