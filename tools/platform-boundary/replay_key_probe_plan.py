"""把已核验的 C0/C1 历史补件转成同输入组件实验。只读取 Git 对象，准备阶段不接触业务库。"""
from __future__ import annotations

import ast
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from phase_evidence import ROOT, digest, read_private, require

MODULE = "src/genai_support/integrations/persistence.py"
MIGRATIONS = {
    "migrations/001.sql": "4c8809a47bd4124c67d961a167e16e158912e48e331e0b348cead4ae9943dd5c",
    "migrations/002_integrations.sql": "faf0a76f3bbb5a9c2b3bf62e9a9f6fbf7fe676181b936df14dbe67ad9284904d",
    "migrations/003_commercial.sql": "4521ffb9342a5a2c79644eb5f82397aa62c292df7b8959a25582d9f4804d98cd",
}
SAVED_KEY_QUERY = "3a5b994ee25ca509ed3e68fae1bc67bf5c12b3472bf4720e1e6c570eb7016718"
# 受审的是完整方法语法，包括参数绑定、冲突处理及行映射。只看 SQL 前缀不能授权执行候选代码。
REVIEWED_METHODS = {
    "31e9717d6cfc5b254870babe9e4de2d61ca31695db2d018a38cc0307de6ea8ab": "b5f1232928016ef5de97649f100026d3cc2231b140e3df369301d66eba1acf23",
    "18d7878ed15b117bf6119feb46ef9fab3a067d9823c8578211faac88f407b00e": "77a8c354fb5039c1dd9fec664c8e43b2f3170aafedec32a13a78ae0c000985e2",
}
STAGES = ("ORIGINAL_ONLY", "SAME_TICKET_REEVALUATED", "OTHER_TICKET_REEVALUATED")
KEYS = ("ORIGINAL_KEY", "DUPLICATE_INPUT_ALIAS", "ABSENT_KEY", "CONFLICTING_FINGERPRINT")
EXPECTED = ("J1", "J1", "NO_ROW", "CONFLICT")
JS = ROOT / "apps/review-workbench/dist/r6-history-handoff.js"


def fingerprint(data):
    return sha256(data).hexdigest()


def git(repo, *args):
    result = subprocess.run(["git", "--no-replace-objects", "-C", str(repo), *args], capture_output=True,
                            stdin=subprocess.DEVNULL, timeout=8, check=False)
    require(result.returncode == 0 and len(result.stdout) < 512_000, "R6_KEY_PROBE_GIT_OBJECT_UNAVAILABLE")
    return result.stdout


def reviewed_method(content):
    """只提取 IntegrationStore.operation。新增调用、装饰器或不同的 SQL 都要重新登记探针能力。"""
    classes = [n for n in ast.parse(content).body if isinstance(n, ast.ClassDef) and n.name == "IntegrationStore"]
    require(len(classes) == 1, "R6_KEY_PROBE_METHOD_IDENTITY_CHANGED")
    methods = [n for n in classes[0].body if isinstance(n, ast.FunctionDef) and n.name == "operation"]
    require(len(methods) == 1, "R6_KEY_PROBE_METHOD_IDENTITY_CHANGED")
    method = methods[0]
    syntax = fingerprint(ast.dump(method, include_attributes=False).encode())
    require(syntax in REVIEWED_METHODS, "R6_KEY_PROBE_METHOD_NOT_REVIEWED")
    statements = [n.args[0].value for n in ast.walk(method)
                  if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "execute"]
    hashes = [fingerprint(q.encode()) for q in statements]
    require(hashes == [SAVED_KEY_QUERY, REVIEWED_METHODS[syntax]], "R6_KEY_PROBE_SQL_CHANGED")
    return method, {"method_sha256": syntax, "module_sha256": fingerprint(content), "query_sha256": hashes}


def register(filename):
    """验证私有安装、已封存的 Graph 回执、双侧树与真实迁移。返回的公开计划不含 SQL 或凭据。"""
    config = json.loads(read_private(filename, limit=8192))
    require(isinstance(config, dict) and set(config) == {"schema_version", "history_file", "history_sha256", "product_repo",
            "database_file", "database_name"} and config["schema_version"] == 1 and
            all(isinstance(config[k], str) and Path(config[k]).is_absolute() for k in ("history_file", "product_repo", "database_file")) and
            re.fullmatch(r"[a-f0-9]{64}", config["history_sha256"]) and re.fullmatch(r"egap_[a-z0-9_]{2,45}", config["database_name"]),
            "R6_KEY_PROBE_INSTALLATION_INVALID")
    projected = subprocess.run(["node", str(JS), "inspect-pair", config["history_file"], config["history_sha256"]],
                               capture_output=True, stdin=subprocess.DEVNULL, timeout=10, check=False)
    require(projected.returncode == 0 and len(projected.stdout) < 8192, "R6_KEY_PROBE_HISTORY_NOT_BOUND")
    source = json.loads(projected.stdout)
    require(source["kind"] == "R6_HISTORY_QUERY_PROBE_INPUT" and source["packet_sha256"] == config["history_sha256"] and
            source["requires_paired_service_recheck"] is True, "R6_KEY_PROBE_HISTORY_NOT_BOUND")
    repo = Path(config["product_repo"])
    versions, methods, migrations = {}, {}, []
    for side in ("baseline", "candidate"):
        version = source[side]
        commit = version["commit"]
        require(re.fullmatch(r"[a-f0-9]{40}", commit) and git(repo, "rev-parse", commit + "^{tree}").decode().strip() == version["tree"],
                "R6_KEY_PROBE_GIT_TREE_CHANGED")
        methods[side], registration = reviewed_method(git(repo, "show", commit + ":" + MODULE))
        versions[side] = {**version, **registration}
        ddl = [git(repo, "show", commit + ":" + path) for path in MIGRATIONS]
        require([fingerprint(raw) for raw in ddl] == list(MIGRATIONS.values()), "R6_KEY_PROBE_SCHEMA_REQUIRES_REVIEW")
        migrations = ddl
    require(versions["baseline"]["method_sha256"] != versions["candidate"]["method_sha256"], "R6_KEY_PROBE_NO_METHOD_CHANGE")
    harness = {name: fingerprint(Path(__file__).with_name(name).read_bytes()) for name in
               ("replay_key_probe.py", "replay_key_probe_plan.py", "replay_key_probe_fixture.sql")}
    plan = {"protocol": "R6_SAME_INPUT_KEY_LOOKUP_V1", "source": source, "versions": versions, "migrations_sha256": MIGRATIONS,
            "harness_sha256": harness, "method": "IntegrationStore.operation", "stages": list(STAGES), "inputs": list(KEYS),
            "expected_by_input": dict(zip(KEYS, EXPECTED)), "database_name": config["database_name"],
            "max_method_calls": 24, "max_product_selects": 36, "input_scope": "ONE_SYNTHETIC_TENANT",
            "scope": "PRODUCT_METHOD_AND_POSTGRES_ONLY", "full_service_dispatched": False, "current_candidate_coverage": [],
            "final_eligible": False, "release_authorized": False}
    return config, plan, methods, migrations
