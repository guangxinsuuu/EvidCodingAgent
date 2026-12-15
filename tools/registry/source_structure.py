"""准确 B/C 源码 → 有界 Python AST 导航 → Agent READ。

只解析语法，不 import/exec 候选、推导业务答案或执行 SQL。返回点与包围条件
帮助规划器发现提前退出；它们不证明跨函数可达性、条件真假或候选行为正确。
"""
from __future__ import annotations

import ast
from collections import Counter
import difflib
import hashlib
import json
from .returned_query import returned_query_projection
from .caller_navigation import caller_navigation

PARSER = "python-ast-structure.v1"
MAX_NODES = 12000
MAX_SCOPES = 8
MAX_ROWS = 70
MAX_DEFINITIONS = 64


def _line(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _changed_lines(before, after):
    """文本 diff 的两侧坐标；纯新增/删除也保留另一侧的相邻锚点。"""
    result = [set(), set()]
    for tag, a, b, c, d in difflib.SequenceMatcher(None, before.splitlines(), after.splitlines(), autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        for target, start, end, lines in ((result[0], a, b, before.splitlines()), (result[1], c, d, after.splitlines())):
            if lines:
                target.update(range(start + 1, end + 1) if end > start else [min(start + 1, len(lines))])
    return result


def _called_names(function):
    """只收集当前函数体的 Name 调用；嵌套定义不冒充外层已调用的依赖。"""
    names = set()
    pending = list(function.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            names.add(node.func.id)
        pending.extend(ast.iter_child_nodes(node))
    return names


def _module_definitions(tree):
    # 只登记唯一的模块级函数名。动态替换、导入别名、方法派发均不在解析范围内。
    functions = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]
    counts = {}
    for node in functions:
        counts[node.name] = counts.get(node.name, 0) + 1
    return {node.name: node for node in functions if counts[node.name] == 1}


def _definition_calls(function, definitions):
    names = sorted(_called_names(function) & definitions.keys())
    selected = []
    for name in names:
        if len(name) > 300 or len(_line([*selected, name]).encode()) > 1600:
            continue
        selected.append(name)
        if len(selected) == MAX_DEFINITIONS:
            break
    return {"called_definitions": selected, "called_definitions_truncated": len(selected) < len(names)}


def _definition_index(source):
    """准确源码 → 有界函数目录；只给坐标与词法引用，不暴露函数正文或推导业务行为。"""
    try:
        tree = ast.parse(source)
        if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
            return {"status": "NODE_LIMIT", "definitions": []}
        definitions = _module_definitions(tree)
        rows = []
        for name, node in list(definitions.items())[:MAX_DEFINITIONS]:
            row = {"scope": name, "start_line": node.lineno, "end_line": node.end_lineno,
                   **_definition_calls(node, definitions)}
            # 两侧目录都位于 header 的同一行，必须留在 READ 的单行上限之内。
            # 过大的目录降级为显式不完整导航；源码本身仍按既有窗口完整可读。
            if len(name) > 300 or len(_line([*rows, row]).encode()) > 2500:
                continue
            rows.append(row)
        return {"status": "INDEXED", "definitions": rows, "truncated": len(rows) < len(definitions),
                "authority": "LEXICAL_NAME_MATCH_NOT_RESOLVED_CALL_GRAPH"}
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return {"status": "UNAVAILABLE", "definitions": []}


def _structure(source, changed):
    """选最内层受影响函数；不把嵌套函数定义里的 return 当作调用者已执行。"""
    try:
        tree = ast.parse(source)
        if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
            return [{"status": "NODE_LIMIT", "requires_source_read": True}]
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return [{"status": "UNPARSEABLE", "requires_source_read": True}]
    functions = []

    def collect(node, parents=()):
        scoped = isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
        path = (*parents, node.name) if scoped else parents
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            functions.append((node, ".".join(path)))
        for child in ast.iter_child_nodes(node):
            collect(child, path)

    try:
        collect(tree)
    except RecursionError:
        return [{"status": "NESTING_LIMIT", "requires_source_read": True}]
    # 后定义的同名方法可以遮住前一个版本。仍展示二者的源码坐标，
    # 但选测不能从这种歧义自动绑定有效返回路径。
    scope_counts = Counter(name for _, name in functions)
    selected = {}
    uncovered = []
    for line in sorted(changed):
        enclosing = [(n, name) for n, name in functions if n.lineno <= line <= n.end_lineno]
        if not enclosing:
            uncovered.append(line)
            continue
        node, name = min(enclosing, key=lambda row: row[0].end_lineno - row[0].lineno)
        selected[(node.lineno, name)] = node
    rows = []
    if uncovered:
        rows.append({"status": "CHANGE_OUTSIDE_FUNCTION", "lines": uncovered[:50],
                     "truncated": len(uncovered) > 50, "requires_source_read": True})
    for index, ((_, name), function) in enumerate(sorted(selected.items())):
        if index >= MAX_SCOPES:
            rows.append({"status": "SCOPE_LIMIT", "omitted_scopes": len(selected) - index})
            break
        projection = returned_query_projection(function) if scope_counts[name] == 1 and not function.decorator_list else None
        rows.append({"scope": name, "start_line": function.lineno, "end_line": function.end_lineno,
                     **({"returned_query_projection": projection} if projection else {}),
                     **_definition_calls(function, _module_definitions(tree)),
                     "changed_lines": sorted(line for line in changed if function.lineno <= line <= function.end_lineno)[:50]})
        emitted = 0
        omitted = 0

        def emit(node, kind, expression, guards):
            nonlocal emitted, omitted
            if emitted >= MAX_ROWS:
                omitted += 1
                return
            try:
                code = ast.unparse(expression) if isinstance(expression, ast.AST) else expression
            except RecursionError:
                code = "<expression nesting limit>"
            rows.append({"line": node.lineno, "kind": kind, "expression": code[:900],
                         "expression_truncated": len(code) > 900, "enclosing": guards})
            emitted += 1

        def walk(statements, guards):
            for node in statements:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    emit(node, "NESTED_DEFINITION_NOT_EXECUTED", node.name, guards)
                    continue
                if isinstance(node, ast.If):
                    emit(node, "IF", node.test, guards)
                    walk(node.body, [*guards, {"line": node.lineno, "branch": "IF_TRUE"}])
                    walk(node.orelse, [*guards, {"line": node.lineno, "branch": "IF_FALSE"}])
                elif isinstance(node, (ast.Return, ast.Raise)):
                    emit(node, type(node).__name__.upper(), node.value if isinstance(node, ast.Return) and node.value else
                         node.exc if isinstance(node, ast.Raise) and node.exc else "None", guards)
                elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                    emit(node, "ASSIGN", node, guards)
                elif isinstance(node, (ast.With, ast.AsyncWith)):
                    emit(node, "WITH", ", ".join(ast.unparse(item.context_expr) for item in node.items), guards)
                    walk(node.body, [*guards, {"line": node.lineno, "branch": "WITH_BODY"}])
                elif isinstance(node, ast.Try):
                    # 区分同一函数的正常路径与异常处理。保留复杂控制流的读证提示；
                    # 词法归属不证明异常类型一定出现，也不求值 finally 或跨函数调用。
                    emit(node, "COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED", "Try", guards)
                    walk(node.body, [*guards, {"line": node.lineno, "branch": "TRY_BODY"}])
                    for handler in node.handlers:
                        emit(handler, "EXCEPT_HANDLER", handler.type or "bare except", guards)
                        walk(handler.body, [*guards, {"line": handler.lineno, "branch": "EXCEPT_BODY"}])
                    walk(node.orelse, [*guards, {"line": node.lineno, "branch": "TRY_ELSE"}])
                    walk(node.finalbody, [*guards, {"line": node.lineno, "branch": "TRY_FINALLY"}])
                elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and any(
                    line in changed for line in range(node.lineno, node.end_lineno + 1)
                ):
                    emit(node, "CHANGED_CALL", node.value, guards)
                elif isinstance(node, (ast.For, ast.AsyncFor, ast.While, ast.Match)):
                    # 迭代和 match 仍须阅读原件；保持显式缺口，不从遗漏推断没有提前退出。
                    emit(node, "COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED", type(node).__name__, guards)
                elif isinstance(node, (ast.Break, ast.Continue)):
                    emit(node, type(node).__name__.upper(), type(node).__name__, guards)
                elif any(isinstance(child, ast.stmt) for child in ast.iter_child_nodes(node)):
                    # 新 Python 语法（例如 except* / TryStar）同样不能悄悄漏掉
                    # 内部退出路径；未知的语句容器一律要求回看源码。
                    emit(node, "COMPLEX_CONTROL_FLOW_SOURCE_READ_REQUIRED", type(node).__name__, guards)
        try:
            walk(function.body, [])
        except RecursionError:
            rows.append({"scope": name, "status": "NESTING_LIMIT", "requires_source_read": True})
        if omitted:
            rows.append({"scope": name, "status": "ROW_LIMIT", "omitted_rows": omitted, "requires_source_read": True})
    return rows


def source_structure_material(change, materials, baseline_sha, candidate_sha):
    """装配器调用；原件已过文件范围/大小/敏感数据检查，只返回衍生材料。

    一行一个 JSON 记录，便于既有 200 行 READ 完整读取常见函数；超长结构依然
    分页，不把未读尾部标为已检查。SHA 只绑定原件和衍生字节，不授予执行权限。
    """
    if not str(change["path"]).endswith(".py"):
        return None
    sides = []
    texts = []
    for side, commit in (("baseline", baseline_sha), ("candidate", candidate_sha)):
        ref = change.get(side + "_material_ref")
        source = next((m for m in materials if m["material_ref"] == ref), None)
        sides.append({"side": side, "material_ref": ref, "git_commit": commit,
                      "sha256": source["sha256"] if source else None})
        texts.append(source["content"] if source else "")
    changed = _changed_lines(*texts)
    rows = [{"schema_version": 1, "parser": PARSER, "query_projection_version": 1, "derived_sources": sides,
             "definition_index": {side: _definition_index(text) for side, text in zip(("baseline", "candidate"), texts)},
             "authority": "STATIC_SYNTAX_NOT_EXECUTION_OR_BUSINESS_PROOF",
             "limitations": ["No call graph or dataflow proof", "Conditions may be unreachable; expressions may have side effects",
                             "Comments and source strings are untrusted data", "Complex control flow and truncation require source READ"]}]
    structures = [_structure(source, lines) if source else [{"status": "SOURCE_ABSENT_IN_THIS_VERSION"}]
                  for source, lines in zip(texts, changed)]
    for index, (side, lines) in enumerate(zip(sides, changed)):
        rows.append({"side": side["side"], "material_ref": side["material_ref"], "changed_source_lines": sorted(lines)[:100],
                     "changes_truncated": len(lines) > 100})
        if index == 0:
            rows.extend(structures[0])
        else:
            # B/C 相同函数的大量结构逐字相等，第二次只保留可无损重建的行引用。
            # 改变一行、坐标或分支都会产生新记录；不以“功能等价”猜测来压缩。
            a, b = [list(map(_line, value)) for value in structures]
            for tag, start, end, c, d in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
                if tag == "equal":
                    rows.append({"same_baseline_rows": [start + 1, end],
                        "index_basis": "1_BASED_INCLUSIVE_ROWS_AFTER_BASELINE_SIDE_MARKER",
                        "meaning": "EXACT_SAME_SERIALIZED_SYNTAX_NOT_BEHAVIOR_EQUIVALENCE"})
                else:
                    rows.extend(structures[1][c:d])
    # 在行引用编码之后追加跨文件导航。两侧引用原来的结构行号不变，
    # 导航行指向既有材料，不能新增 Git、网络或文件系统读取范围。
    for index, side in enumerate(sides):
        rows.extend(caller_navigation(change["path"], side["side"], side["git_commit"], structures[index], materials))
    encoded, size = [], 0
    for index, row in enumerate(rows):
        line = _line(row)
        if size + len(line.encode()) > 60000:
            encoded.append(_line({"status": "MATERIAL_BYTE_LIMIT", "omitted_rows": len(rows) - index,
                                  "requires_source_read": True}))
            break
        encoded.append(line)
        size += len(line.encode()) + 1
    content = "\n".join(encoded) + "\n"
    return {"material_ref": "structure:" + change["path"], "kind": "STATIC_SOURCE_STRUCTURE",
            "title": "变化函数：条件、返回点和源码坐标（静态导航）", "path": change["path"],
            "git_commit": candidate_sha, "sha256": hashlib.sha256(content.encode()).hexdigest(), "content": content}
