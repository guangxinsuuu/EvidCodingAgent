"""从已安装工具静态摘取测量定义，不导入/执行工具，更不读取候选或评测答案。

开发构建入口 → extract_definition → AST 中的唯一返回映射与所需局部赋值 →
受版本控制的登记件。Runtime 只从登记件固定的安装路径取逐字片段。此视图解释
工具怎样计算观察，不证明哪些输入能到达代码变化，也不给出 B/C 结果。
"""
from __future__ import annotations

import argparse
import ast
from hashlib import sha256
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / "protocols/verify-agent/capabilities/phase-review-plan.v2.json"
OUTPUT = ROOT / "protocols/verify-agent/capabilities/phase-observation-definitions.v1.json"


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def function_nodes(function):
    """不进入嵌套定义；内层 return 不能被误认成外层工具返回。"""
    yield function
    for child in ast.iter_child_nodes(function):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        yield from function_nodes(child)


def free_names(node, bound=frozenset()):
    """保留推导式自己的作用域，不能用其中的同名变量掩盖外面的未知引用。"""
    if isinstance(node, ast.Name):
        return {node.id} if isinstance(node.ctx, ast.Load) and node.id not in bound else set()
    if isinstance(node, ast.Lambda):
        raise ValueError("OBSERVATION_LOCAL_BINDING_UNRESOLVED")
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        names, current = set(), set(bound)
        for generator in node.generators:
            names |= free_names(generator.iter, current)
            current |= {n.id for n in ast.walk(generator.target) if isinstance(n, ast.Name)}
            for condition in generator.ifs:
                names |= free_names(condition, current)
        for value in ((node.key, node.value) if isinstance(node, ast.DictComp) else (node.elt,)):
            names |= free_names(value, current)
        return names
    return set().union(*(free_names(child, bound) for child in ast.iter_child_nodes(node)))


def extract_definition(source, symbol, output_fields):
    """只支持唯一尾部 dict 返回；复杂控制流/重赋值显式拒绝，不能挑有利分支。

    片段是原行范围，不是执行追踪或完整数据流。递归局部引用只用于避免把
    retry/eligibility 这样的变量当成未解释的业务术语；不推导预期结果。
    """
    if len(source.encode()) > 65536:
        raise ValueError("OBSERVATION_SOURCE_TOO_LARGE")
    tree = ast.parse(source)
    functions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == symbol]
    if len(functions) != 1:
        raise ValueError("OBSERVATION_FUNCTION_AMBIGUOUS")
    function = functions[0]
    nodes = list(function_nodes(function))
    returns = [n for n in nodes if isinstance(n, ast.Return)]
    if len(returns) != 1 or returns[0] is not function.body[-1] or not isinstance(returns[0].value, ast.Dict):
        raise ValueError("OBSERVATION_SINGLE_RETURN_MAPPING_REQUIRED")
    returned = returns[0]
    keys = [key.value if isinstance(key, ast.Constant) and isinstance(key.value, str) else None for key in returned.value.keys]
    if None in keys or len(set(keys)) != len(keys) or set(keys) != set(output_fields) or len(keys) > 32:
        raise ValueError("OBSERVATION_OUTPUT_SET_MISMATCH")
    assignments = {n.targets[0].id: n for n in function.body if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)}
    parameters = {n.arg for n in [*function.args.posonlyargs, *function.args.args, *function.args.kwonlyargs]}
    selected = {}

    def dependencies(expression, visiting=frozenset()):
        names = free_names(expression) - parameters
        for name in names:
            assignment = assignments.get(name)
            writes = [n for n in nodes if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id == name]
            if assignment is None or len(writes) != 1 or name in visiting or assignment.lineno >= expression.lineno:
                raise ValueError("OBSERVATION_LOCAL_BINDING_UNRESOLVED")
            if name not in selected:
                selected[name] = assignment
                if len(selected) > 16:
                    raise ValueError("OBSERVATION_DEFINITION_TOO_LARGE")
                dependencies(assignment.value, visiting | {name})

    dependencies(returned.value)
    lines = source.split("\n")
    def excerpt(node, kind, name=None):
        content = "\n".join(lines[node.lineno - 1:node.end_lineno])
        return {"kind": kind, **({"name": name} if name else {}), "start_line": node.lineno,
                "end_line": node.end_lineno, "content_sha256": sha256(content.encode()).hexdigest()}
    excerpts = [excerpt(node, "LOCAL_BINDING", name) for name, node in sorted(selected.items(), key=lambda row: row[1].lineno)]
    excerpts.append(excerpt(returned, "RETURN_MAPPING"))
    if sum(row["end_line"] - row["start_line"] + 1 for row in excerpts) > 40:
        raise ValueError("OBSERVATION_DEFINITION_TOO_LARGE")
    return {"symbol": symbol, "function_start_line": function.lineno, "function_end_line": function.end_lineno,
            "output_fields": keys, "excerpts": excerpts}


def installed_definition():
    """路径只由本仓库安装合同选择；CLI 不接收候选路径或任意函数。"""
    contract = json.loads(CONTRACT.read_text())
    path, symbol = contract["projection"]["path"], contract["projection"]["symbol"]
    source_path = ROOT / path
    if not source_path.resolve().is_relative_to(ROOT) or source_path.is_symlink():
        raise ValueError("OBSERVATION_INSTALLED_SOURCE_REQUIRED")
    source = source_path.read_text()
    source_hash = sha256(source.encode()).hexdigest()
    if source_hash != contract["source_files"].get(path):
        raise ValueError("OBSERVATION_TOOL_SOURCE_DRIFT")
    return {"schema_version": 1, "id": "phase-observation-definitions.v1", "contract_ref": contract["id"],
            "contract_digest": digest(contract), "capability_ref": contract["capability_ref"],
            "source_path": path, "source_sha256": source_hash,
            **extract_definition(source, symbol, [o["field"] for o in contract["outputs"]])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="显式更新安装侧登记件；默认只检查")
    args = parser.parse_args()
    result = installed_definition()
    if args.write:
        OUTPUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    elif json.loads(OUTPUT.read_text()) != result:
        raise ValueError("OBSERVATION_DEFINITION_STALE")
    print(json.dumps({"status": "WRITTEN" if args.write else "MATCHED", "source_sha256": result["source_sha256"]}))


if __name__ == "__main__":
    main()
