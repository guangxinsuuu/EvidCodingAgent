"""已登记调用前提下的局部表达式屏蔽分析；不是业务 Oracle 或执行证明。

源码只经过 ast.parse，不 import/exec。仅当完整语法变化可定位到同一函数内的
纯表达式，并且每个变化在指定实参下都确定产生同一标量，才标记 MASKED。
UNKNOWN、调用、副作用、变量重赋值、结构改写或来源漂移一律不作排除结论。
"""
from __future__ import annotations

import ast
import hashlib
import json

UNKNOWN = object()
MAX_NODES = 12000
MAX_EXPRESSION_ANCESTORS = 32


def _dump(node):
    return ast.dump(node, include_attributes=False)


def _scalar(value):
    """证明只携带 JSON/JS 都能无损表示的标量；对象真值和大整数不作跨语言推断。"""
    return type(value) in (type(None), bool, str) or type(value) is int and abs(value) <= 2 ** 53 - 1


def _literal(node, bindings):
    """有界三值解释，仅计算无调用的短路前缀；未知表达式绝不由 Python eval 执行。"""
    if isinstance(node, ast.Constant) and _scalar(node.value):
        return node.value
    if isinstance(node, ast.Name):
        value = bindings.get(node.id, UNKNOWN)
        return value if _scalar(value) else UNKNOWN
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        value = _literal(node.operand, bindings)
        return UNKNOWN if value is UNKNOWN else not value
    if isinstance(node, ast.BoolOp):
        value = UNKNOWN
        for operand in node.values:
            value = _literal(operand, bindings)
            if value is UNKNOWN:
                return UNKNOWN
            if isinstance(node.op, ast.And) and not value or isinstance(node.op, ast.Or) and value:
                return value
        return value
    if isinstance(node, ast.Compare) and len(node.ops) == 1:
        left, right = _literal(node.left, bindings), _literal(node.comparators[0], bindings)
        if left is UNKNOWN or right is UNKNOWN:
            return UNKNOWN
        op = node.ops[0]
        # is/is not 只解释 None；字符串/大整数的对象驻留不属于跨进程证据。
        if isinstance(op, (ast.Is, ast.IsNot)) and (left is None or right is None):
            result = left is right
            return not result if isinstance(op, ast.IsNot) else result
        if isinstance(op, (ast.Eq, ast.NotEq)) and type(left) is type(right):
            result = left == right
            return not result if isinstance(op, ast.NotEq) else result
    return UNKNOWN


def _expression_parents(tree):
    """建立语法父边而非执行调用图；边位置用于确认 B/C 是同一表达式槽位。"""
    parents = {}
    for node in ast.walk(tree):
        for field, value in ast.iter_fields(node):
            if isinstance(value, ast.AST):
                parents[id(value)] = (node, field, None)
            elif isinstance(value, list):
                for index, child in enumerate(value):
                    if isinstance(child, ast.AST):
                        parents[id(child)] = (node, field, index)
    return parents


def _equal_contribution(pair, parents, bindings):
    """最小 diff → 有界父表达式 → 首个可证明的相同标量贡献。

    比如修改 `guard and inner` 的 inner，单独看 inner 是未知，但 guard 在两侧
    均为 False 时整个表达式确定相同。只沿相同字段/下标向上，不越过赋值、return
    或 if 等语句边界，也不跨函数。_literal 保留 Python 短路顺序；已执行前缀
    含调用/未知值时不会得到证明，未执行分支中的调用也绝不会被实际调用。
    """
    current = list(pair)
    for depth in range(MAX_EXPRESSION_ANCESTORS + 1):
        values = [_literal(node, bindings) for node in current]
        if all(value is not UNKNOWN for value in values) and type(values[0]) is type(values[1]) and values[0] == values[1]:
            proof = None if depth == 0 else {"kind": "ENCLOSING_EXPRESSION", "ancestor_depth": depth,
                **{side + "_span": {"start_line": node.lineno, "end_line": node.end_lineno}
                   for side, node in zip(("baseline", "candidate"), current)},
                **{side + "_expression": ast.unparse(node)[:700] for side, node in zip(("baseline", "candidate"), current)}}
            return values[0], proof
        up = [mapping.get(id(node)) for mapping, node in zip(parents, current)]
        if not all(edge and isinstance(edge[0], ast.expr) for edge in up) or up[0][1:] != up[1][1:]:
            break
        current = [edge[0] for edge in up]
    return None


def _edits(before, after):
    """收集最小表达式差异；不把换 return/赋值目标/函数签名简化成表达式替换。"""
    if _dump(before) == _dump(after):
        return []
    if isinstance(before, ast.expr) and isinstance(after, ast.expr):
        # 先尝试细化；不同操作符须整体保留比较，不能把无坐标的 Eq 节点当表达式。
        if type(before) is not type(after):
            return [(before, after)]
        result = []
        try:
            for field in before._fields:
                result.extend(_field_edits(getattr(before, field), getattr(after, field)))
            return result
        except ValueError:
            return [(before, after)]
    if type(before) is not type(after):
        raise ValueError("STRUCTURAL_CHANGE")
    result = []
    for field in before._fields:
        result.extend(_field_edits(getattr(before, field), getattr(after, field)))
    return result


def _field_edits(before, after):
    if isinstance(before, ast.AST) and isinstance(after, ast.AST):
        return _edits(before, after)
    if isinstance(before, list) and isinstance(after, list) and len(before) == len(after):
        return [pair for left, right in zip(before, after) for pair in _field_edits(left, right)]
    if type(before) is type(after) and before == after:
        return []
    raise ValueError("STRUCTURAL_CHANGE")


def _function(tree, symbol):
    node = tree
    for part in symbol.split("."):
        matches = [n for n in node.body if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == part]
        if len(matches) != 1:
            raise ValueError("CALLABLE_NOT_UNIQUE")
        node = matches[0]
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        raise ValueError("CALLABLE_MISSING")
    return node


def analyze_expressions(before: str, after: str, symbol: str, profiles: dict) -> dict:
    """所有实际语法差异均须在调用目标中；返回前提、具体源码坐标和未知原因。"""
    try:
        trees = [ast.parse(text) for text in (before, after)]
        if any(sum(1 for _ in ast.walk(tree)) > MAX_NODES for tree in trees):
            raise ValueError("NODE_LIMIT")
        functions = [_function(tree, symbol) for tree in trees]
        # 此版没有跨作用域、异常/循环解释器。尤其嵌套函数的同名实参不能借用
        # 外层调用的 None 前提；import/except/match 的绑定也不能被漏算成稳定变量。
        unsupported = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda,
                       ast.Try, ast.TryStar, ast.Match, ast.For, ast.AsyncFor, ast.While,
                       ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal)
        if any(isinstance(node, unsupported) for function in functions for statement in function.body for node in ast.walk(statement)):
            raise ValueError("UNSUPPORTED_SCOPE_OR_CONTROL_FLOW")
        pairs = _edits(*trees)
        if not pairs or len(pairs) > 16:
            raise ValueError("NO_BOUNDED_EXPRESSION_EDITS")
        # 调用实参只适用于函数体。默认值、注解和装饰器在定义环境中求值，
        # 即使与单行函数体共用 lineno，也不能借用 parent=None 等调用前提。
        # 使用 AST 节点身份而不是源码行范围，避免作用域混淆造成错误排除。
        body_nodes = [{id(node) for statement in function.body for node in ast.walk(statement)}
                      for function in functions]
        if any(id(node) not in allowed for pair in pairs for allowed, node in zip(body_nodes, pair)):
            raise ValueError("CHANGE_OUTSIDE_CALLABLE_BODY")
        parents = [_expression_parents(tree) for tree in trees]
        result = []
        for profile, bindings in profiles.items():
            invalid = False
            for function in functions:
                arguments = {a.arg for a in [*function.args.posonlyargs, *function.args.args, *function.args.kwonlyargs]}
                # 此版不跨赋值追踪实参。甚至未执行分支中的重赋值也降级，避免不健全的值传播。
                invalid |= not set(bindings) <= arguments or any(isinstance(n, ast.Name) and
                    isinstance(n.ctx, (ast.Store, ast.Del)) and n.id in bindings for n in ast.walk(function))
                invalid |= any(isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and
                    n.func.id in {"eval", "exec", "locals", "globals", "vars"} for n in ast.walk(function))
            rows = []
            for left, right in pairs:
                contribution = None if invalid else _equal_contribution((left, right), parents, bindings)
                masked = contribution is not None
                rows.append({"baseline_line": left.lineno, "candidate_line": right.lineno,
                    "baseline_expression": ast.unparse(left)[:700], "candidate_expression": ast.unparse(right)[:700],
                    "status": "MASKED" if masked else "NOT_ESTABLISHED",
                    **({"equal_expression_value": contribution[0],
                        **({"context_proof": contribution[1]} if contribution[1] else {})} if masked else {})})
            result.append({"profile": profile, "argument_bindings": bindings,
                "status": "MASKED" if all(row["status"] == "MASKED" for row in rows) else "NOT_ESTABLISHED",
                "edits": rows, **({"gap": "ARGUMENT_BINDING_NOT_STABLE"} if invalid else {})})
        return {"status": "ANALYZED", "profiles": result}
    except (SyntaxError, ValueError, TypeError, AttributeError, RecursionError, MemoryError) as error:
        return {"status": "NOT_ESTABLISHED", "gap": str(error) if type(error) is ValueError else type(error).__name__, "profiles": []}


def attach_invocation_relevance(structure, change, materials, policy, policy_sha256):
    """装配器在准确 B/C 原件齐备后附加一行；和源码结构一起 READ，不增加隐式工具调用。"""
    if change["path"] != policy["target"]["path"]:
        return
    sources = []
    for side in ("baseline", "candidate"):
        for source_path, expected in policy["caller_source_sha256"].items():
            material = next((m for m in materials if m["material_ref"] == side + ":" + source_path), None)
            if material is None or material["sha256"] != expected:
                return  # 调用方改变就没有已核验的实参前提，不能沿用旧公司接入假设。
            sources.append({"material_ref": material["material_ref"], "sha256": material["sha256"], "git_commit": material["git_commit"]})
    originals = [next((m for m in materials if m["material_ref"] == change.get(side + "_material_ref")), None)
                 for side in ("baseline", "candidate")]
    if not all(originals):
        return
    result = analyze_expressions(*(m["content"] for m in originals), policy["target"]["symbol"], policy["profiles"])
    row = {"kind": "INVOCATION_RELEVANCE", "schema_version": 1, "policy_id": policy["id"], "policy_sha256": policy_sha256,
        "caller_sources": sources, "authority": "CONDITIONAL_EXPRESSION_ANALYSIS_NOT_BUSINESS_VERDICT", **result}
    if len(json.dumps(row, ensure_ascii=False).encode()) > 6000:
        row.update(status="NOT_ESTABLISHED", gap="ANALYSIS_ROW_BYTE_LIMIT", profiles=[])
    structure["content"] += json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    structure["sha256"] = hashlib.sha256(structure["content"].encode()).hexdigest()
