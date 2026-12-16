"""把已登记的同输入方法实验交给真实客服 HTTP 路由。只装载本次审核的函数，不导入候选包。"""
import ast
from functools import partial
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import re
import subprocess
import sys
from types import CodeType, FunctionType

from phase_evidence import ROOT, digest, read_private, require
from replay_key_probe_plan import git, register as register_methods

SUT = ROOT / "services/genai-support-sut/src"
# 当前仓库受信的 FastAPI 装配与两份产品 Git 对象逐字节相同。工作流其余路径可以不同，
# 因此从各自冻结版本取完整 _submit 语法，运行时只放行已有键的复用或冲突分支。
MODULES = {"integrations/routes.py": "280f1faddd72c452bd7afce2e85b9daf6604ddb8239531ca0a15cba7c7b1e37e",
           "server.py": "e17e5f96fa57de0b990dfc3c5f0fb121dbc70c5dc7e0ed68ef111f2af12e3aac",
           "store.py": "0a42a7ac7fe614865b2ab70c2fbfdde82f8f435da17d2f82fb401c0975ad85c0",
           "business_tools.py": "847cdc06f88b9cb82f2f0c7828e609850bf1c1503283792f3e6db008497e5667"}
WORKFLOW = "integrations/workflow.py"
SUBMIT_AST = "b1bbdfee40229e0dcde72e4728179f9b0358a9d8af4a2c4d9754627215c566d9"
VERSIONS = {"fastapi": "0.162.0", "uvicorn": "0.54.0", "psycopg": "3.3.8", "starlette": "1.10.0"}
CASES = ("ORIGINAL_KEY", "DUPLICATE_INPUT_ALIAS", "CONFLICTING_INVOICE", "NO_AUTH_HEADER")
SCOPE = {"scope": "PRODUCT_HTTP_REPLAY_WITH_TEST_IDENTITY", "identity_source": "INJECTED_TEST_IDENTITY",
         "full_service_dispatched": False, "current_candidate_coverage": [], "final_eligible": False, "release_authorized": False}


def selected(raw, cls, method):
    """按所属类取唯一的顶层方法，拒绝同名的嵌套函数、装饰器及来源的变化。"""
    classes = [n for n in ast.parse(raw).body if isinstance(n, ast.ClassDef) and n.name == cls]
    require(len(classes) == 1, "HTTP_REPLAY_CLASS_CHANGED")
    nodes = [n for n in classes[0].body if isinstance(n, ast.FunctionDef) and n.name == method and not n.decorator_list]
    require(len(nodes) == 1, "HTTP_REPLAY_METHOD_CHANGED")
    return nodes[0]


def syntax(node):
    return sha256(ast.dump(node, include_attributes=False).encode()).hexdigest()


def native_caller(raw):
    """产品路由调用此函数。已登记的完整函数体只持有指纹计算、身份错误以及终止外部调用的能力。"""
    node = selected(raw, "DisputeService", "_submit")
    require(syntax(node) == SUBMIT_AST, "HTTP_REPLAY_CALLER_NOT_REVIEWED")
    module = compile(ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[])), "<registered-replay-ingress>", "exec")
    code = next(c for c in module.co_consts if isinstance(c, CodeType) and c.co_name == "_submit")
    from genai_support.business_tools import digest as request_digest
    from genai_support.integrations.http import IntegrationError
    def outside():
        raise RuntimeError("HTTP_REPLAY_NEW_ADMISSION_OUT_OF_SCOPE")
    caller = FunctionType(code, {"__builtins__": {"any": any}, "digest": request_digest, "IntegrationError": IntegrationError, "uuid4": outside})
    caller.__kwdefaults__ = {arg.arg: None for arg in node.args.kwonlyargs}
    return caller


def install_trusted_sut():
    root = SUT / "genai_support"
    for path, pin in MODULES.items():
        require(sha256((root/path).read_bytes()).hexdigest() == pin, "HTTP_REPLAY_TRUSTED_ROUTE_CHANGED")
    require(all(version(dep) == expected for dep, expected in VERSIONS.items()), "HTTP_REPLAY_DEPENDENCY_CHANGED")
    if str(SUT) not in sys.path:
        sys.path.insert(0,str(SUT))


def register(file):
    """从封存 MCP 回执回溯方法实验和 Git 树，固定 HTTP 画像、代码、依赖及预算。准备阶段不建立连接。"""
    config = json.loads(read_private(file, limit=8192))
    require(set(config) == {"schema_version","method_config_file","handoff_file","handoff_sha256"} and config["schema_version"] == 1
            and all(isinstance(config[k],str) and Path(config[k]).is_absolute() for k in ("method_config_file","handoff_file"))
            and re.fullmatch(r"[a-f0-9]{64}",config["handoff_sha256"]), "HTTP_REPLAY_INSTALLATION_INVALID")
    prior, plan, methods, migrations = register_methods(Path(config["method_config_file"]))
    worker = ROOT / "apps/review-workbench/dist/r6-key-probe-handoff.js"
    take = subprocess.run(["node",str(worker),"inspect-http",config["handoff_file"],config["handoff_sha256"]],
                          stdin=subprocess.DEVNULL,capture_output=True,timeout=10)
    require(take.returncode == 0 and len(take.stdout)<8192,"HTTP_REPLAY_GRAPH_RECEIPT_UNAVAILABLE")
    origin = json.loads(take.stdout)
    require(origin["kind"] == "R6_HTTP_REPLAY_EXPERIMENT_INPUT" and origin["packet_sha256"]==config["handoff_sha256"]
            and origin["method_plan_sha256"]==digest(plan) and origin["plan_run_id"]==plan["source"]["plan_run_id"]
            and origin["plan_binding_sha256"]==plan["source"]["plan_binding_sha256"] and
            origin["history_packet_sha256"]==plan["source"]["packet_sha256"], "HTTP_REPLAY_PARENT_CHANGED")
    install_trusted_sut()
    root = SUT/"genai_support"
    witness, callers = {}, {}
    for side in ("baseline","candidate"):
        v = plan["versions"][side]
        require(origin[side] == {k:v[k] for k in ("commit","tree","method_sha256")}, "HTTP_REPLAY_VERSION_CHANGED")
        blob = partial(git,Path(prior["product_repo"]),"show")
        source = lambda path: blob(v["commit"]+":src/genai_support/"+path)
        require(all(sha256(source(p)).hexdigest()==h for p,h in MODULES.items()),"HTTP_REPLAY_ROUTE_NOT_REVIEWED")
        raw, local = source(WORKFLOW), (root/WORKFLOW).read_bytes()
        shared = {name:syntax(selected(raw,"DisputeService",name)) for name in ("submit","authenticate","_binding")}
        require(all(syntax(selected(local,"DisputeService",name))==pin for name,pin in shared.items()), "HTTP_REPLAY_CALL_CHAIN_CHANGED")
        callers[side] = native_caller(raw)
        witness[side] = {**v,"workflow_module_sha256":sha256(raw).hexdigest(),"submit_ast_sha256":SUBMIT_AST,"shared_methods":shared}
    harness={name:sha256(Path(__file__).with_name(name).read_bytes()).hexdigest() for name in
             ("replay_http_probe.py","replay_http_probe_source.py","replay_http_probe_runner.py")}
    return prior, {"protocol":"R6_MATCHED_HTTP_REPLAY_V1",**SCOPE,"parent":origin,"versions":witness,"route_modules":MODULES,
                   "dependencies":VERSIONS,"harness_sha256":harness,"database_name":prior["database_name"],"cases":list(CASES),
                   "fixture_sha256":plan["harness_sha256"]["replay_key_probe_fixture.sql"],
                   "stages":plan["stages"],"route":"POST /integrations/disputes","max_http_requests":24,"max_product_selects":30}, methods, callers, migrations
