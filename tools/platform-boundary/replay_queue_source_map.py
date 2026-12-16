"""比较队列 CI 检出的代码和受理实验绑定的两份客服源码，只产出静态定位材料。"""
import argparse
import ast
import json
from pathlib import Path
import re
import subprocess

from phase_evidence import ROOT, digest, require
from replay_admission_transactions import register
from replay_key_probe_plan import fingerprint, git

PREFIX = "services/genai-support-sut/"
FILES = (
    "src/genai_support/relay.py", "src/genai_support/worker.py", "src/genai_support/store.py",
    "src/genai_support/protocol.py", "src/genai_support/config.py", "src/genai_support/fixtures.py",
    "src/genai_support/business_tools.py", "src/genai_support/integrations/persistence.py",
    "migrations/001.sql", "migrations/002_integrations.sql", "migrations/003_commercial.sql",
    "pyproject.toml", "uv.lock",
)
METHODS = {
    "src/genai_support/worker.py": {
        "Worker": ("run_once", "_next_message", "_ack_terminal"),
        "GatewayClient": ("__init__", "_request", "resolve"),
    },
    "src/genai_support/integrations/persistence.py": {"IntegrationStore": ("admit", "operation")},
}


def methods(raw, selection):
    """保留语法和默认实参，省略源码行号。缺失或重名的方法不能当作通过的比较。"""
    tree = ast.parse(raw)
    result = {}
    for name, names in selection.items():
        classes = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == name]
        require(len(classes) == 1, "QUEUE_SOURCE_CLASS_UNAVAILABLE")
        for symbol in names:
            nodes = [n for n in classes[0].body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == symbol]
            require(len(nodes) == 1, "QUEUE_SOURCE_METHOD_UNAVAILABLE")
            result[name + "." + symbol] = fingerprint(ast.dump(nodes[0], include_attributes=False).encode())
    return result


def compare(platform_bytes, version_bytes, selection):
    """文件完整字节和关键方法分别核对。同一方法依赖的初始化、配置与环境仍可能不同。"""
    platform_sha, product_sha = fingerprint(platform_bytes), fingerprint(version_bytes)
    result = {"file_matches": platform_sha == product_sha, "platform_sha256": platform_sha, "product_sha256": product_sha}
    if selection:
        left, right = methods(platform_bytes, selection), methods(version_bytes, selection)
        result["methods"] = {name: {"syntax_matches": value == right[name], "platform_sha256": value,
                                    "product_sha256": right[name]} for name, value in left.items()}
    return result


def inspect(config, pin, platform_commit):
    """入口 → 复核已登记的候选和事务计划 → 比较 Git 固定对象。无需连接队列、数据库或模型。"""
    require(config.is_absolute() and re.fullmatch(r"[a-f0-9]{64}", pin) and re.fullmatch(r"[a-f0-9]{40}", platform_commit),
            "QUEUE_SOURCE_IDENTITY_REQUIRED")
    cfg, plan, _, _ = register(config)
    require(digest(plan) == pin and git(ROOT, "rev-parse", platform_commit + "^{commit}").decode().strip() == platform_commit,
            "QUEUE_SOURCE_IDENTITY_CHANGED")
    private_repo = Path(cfg["product_repo"])
    sides = {side: {"commit": plan["versions"][side]["commit"], "files": {}} for side in ("baseline", "candidate")}
    for name in FILES:
        platform_bytes = git(ROOT, "show", platform_commit + ":" + PREFIX + name)
        for side in sides.values():
            product_bytes = git(private_repo, "show", side["commit"] + ":" + name)
            side["files"][name] = compare(platform_bytes, product_bytes, METHODS.get(name))
    result = {"scope": "QUEUE_CODE_COMPARISON", "admission_plan_sha256": pin, "platform_commit": platform_commit,
              "workflow_sha256": fingerprint(git(ROOT, "show", platform_commit + ":.github/workflows/customer-queue-recovery.yml")),
              "test_sha256": fingerprint(git(ROOT, "show", platform_commit + ":" + PREFIX + "tests/test_delivery_integration.py")),
              "sides": sides, "candidate_queue_executed": False, "current_candidate_coverage": [], "final_eligible": False}
    return {"result": result, "result_sha256": digest(result)}


def candidate_impact(envelope):
    """把同一份源码对照投影成选测依据，区分此次改动与两版共同存在的 CI 环境差异。"""
    source = envelope["result"]
    require(envelope["result_sha256"] == digest(source), "QUEUE_SOURCE_MAP_DIGEST_CHANGED")
    baseline, candidate = (source["sides"][s] for s in ("baseline", "candidate"))
    before, after = baseline["files"], candidate["files"]
    require(before.keys() == after.keys(), "QUEUE_SOURCE_FILE_SET_CHANGED")
    changed, methods_changed, shared_drift, outside_methods = [], [], [], []
    for path in sorted(before):
        left, right = before[path], after[path]
        require(left["platform_sha256"] == right["platform_sha256"], "QUEUE_SOURCE_PLATFORM_MISMATCH")
        if left["product_sha256"] == right["product_sha256"]:
            if left["product_sha256"] != left["platform_sha256"]:
                shared_drift.append(path)
            continue
        changed.append(path)
        old, new = left.get("methods", {}), right.get("methods", {})
        require(old.keys() == new.keys(), "QUEUE_SOURCE_METHOD_SET_CHANGED")
        delta = [symbol for symbol in sorted(old) if old[symbol]["product_sha256"] != new[symbol]["product_sha256"]]
        methods_changed.extend({"file": path, "symbol": symbol} for symbol in delta)
        if not delta:
            outside_methods.append(path)
    return {"scope": "QUEUE_CHANGE_IMPACT", "source_map_sha256": envelope["result_sha256"],
            "baseline_sha": baseline["commit"], "candidate_sha": candidate["commit"],
            "compared_file_count": len(before), "changed_files": changed, "changed_tracked_methods": methods_changed,
            "changed_files_without_tracked_method_change": outside_methods, "shared_platform_file_differences": shared_drift,
            "current_candidate_coverage": [], "final_eligible": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--plan-sha256", required=True)
    parser.add_argument("--platform-commit", required=True)
    parser.add_argument("--impact", action="store_true", help="输出 C0→C1 的选测依据，引用原源码对照摘要")
    args = parser.parse_args()
    try:
        original = inspect(args.config, args.plan_sha256, args.platform_commit)
        if args.impact:
            result = candidate_impact(original)
            original = {"impact": result, "impact_sha256": digest(result)}
        print(json.dumps(original, sort_keys=True))
    except (OSError, ValueError, KeyError, SyntaxError, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "QUEUE_SOURCE_COMPARISON_UNAVAILABLE", "code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2)
