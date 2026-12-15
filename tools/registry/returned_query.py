"""从受限 Python AST 提取“读原记录 → 可选字段覆盖 → 返回同一记录”的源码事实。

release_assembler 通过 source_structure 调用这里。不执行候选代码或 SQL。只接受可
逐项核对的局部语法，遇到额外调用、分支、动态 SQL 或未知绑定便保留源码调查缺口。
"""
import ast
import re


def _name(node):
    return node.id if isinstance(node, ast.Name) else None


def _field(node, owner):
    if isinstance(node, ast.Subscript) and _name(node.value) == owner and isinstance(node.slice, ast.Constant):
        key = node.slice.value
        if isinstance(key, str) and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]{0,63}", key):
            return key


def _fetch(statement, connection, parameters, original=None):
    """解析同一连接上的常量 SELECT 与参数来源，名字统一映射到形参与原记录字段。"""
    if not isinstance(statement, ast.Assign) or len(statement.targets) != 1 or not _name(statement.targets[0]):
        return None
    result = statement.value
    if not (isinstance(result, ast.Call) and not result.args and not result.keywords
            and isinstance(result.func, ast.Attribute) and result.func.attr == "fetchone"):
        return None
    call = result.func.value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "execute"
            and _name(call.func.value) == connection and not call.keywords and len(call.args) == 2
            and isinstance(call.args[0], ast.Constant) and isinstance(call.args[1], (ast.Tuple, ast.List))):
        return None
    sql = call.args[0].value
    if not (isinstance(sql, str) and len(sql) <= 768 and re.fullmatch(r"[a-zA-Z0-9_.*\s(),%=]+", sql)
            and re.match(r"\s*select\s", sql, re.I)):
        return None
    args = []
    for value in call.args[1].elts:
        name = _name(value)
        if name in parameters:
            args.append(f"param:{parameters.index(name)}")
        elif original and _field(value, original):
            args.append("original:" + _field(value, original))
        else:
            return None
    tokens = re.findall(r"%s|[a-z_][a-z_0-9]*|[0-9]+|[^\s]", sql.lower())
    if len(tokens) > 125 or tokens.count("%s") != len(args):
        return None
    return _name(statement.targets[0]), {"sql_tokens": tokens, "arguments": args, "line": statement.lineno}


def _present(test, original):
    return _name(test) == original or (
        isinstance(test, ast.Compare) and _name(test.left) == original and len(test.ops) == 1
        and isinstance(test.ops[0], ast.IsNot) and isinstance(test.comparators[0], ast.Constant)
        and test.comparators[0].value is None)


def _guard(test, original, parameters):
    """仅接收原记录存在及其字段与参数的等值比较，常量假条件和任意函数均不构成来源。"""
    terms = test.values if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And) else [test]
    if not terms or not _present(terms[0], original):
        return None
    guards = ["original_present"]
    for term in terms[1:]:
        if not isinstance(term, ast.Compare) or len(term.ops) != 1 or not isinstance(term.ops[0], (ast.Eq, ast.NotEq)):
            return None
        key, value = _field(term.left, original), _name(term.comparators[0])
        if not key or value not in parameters:
            return None
        guards.append([key, "equals" if isinstance(term.ops[0], ast.Eq) else "differs", parameters.index(value)])
    return guards


def returned_query_projection(function):
    """识别同一记录的唯一返回路径及直接写回；只产生实验选测依据，不推断任何执行结果。"""
    body = function.body
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        body = body[1:]
    if len(body) != 1 or not isinstance(body[0], ast.With) or len(body[0].items) != 1:
        return None
    block = body[0]
    conn = _name(block.items[0].optional_vars)
    statements = block.body
    params = [arg.arg for arg in (*function.args.posonlyargs, *function.args.args, *function.args.kwonlyargs)]
    if not conn or conn in params or not 2 <= len(statements) <= 4 or not isinstance(statements[-1], ast.Return):
        return None
    seed = _fetch(statements[0], conn, params)
    if not seed or seed[0] in [conn, *params] or _name(statements[-1].value) != seed[0]:
        return None
    original, query = seed
    facts = {"lookup": query, "return_line": statements[-1].lineno, "exit_guards": []}
    for branch in statements[1:-1]:
        if not isinstance(branch, ast.If) or branch.orelse:
            return None
        guard = _guard(branch.test, original, params)
        if not guard:
            return None
        if len(branch.body) == 1 and isinstance(branch.body[0], ast.Raise) and "override" not in facts:
            facts["exit_guards"].append(guard)
            continue
        if len(branch.body) != 2 or "override" in facts:
            return None
        source = _fetch(branch.body[0], conn, params, original)
        check = branch.body[1]
        if not source or source[0] in [original, conn, *params] or not isinstance(check, ast.If) or check.orelse or len(check.body) != 1:
            return None
        put = check.body[0]
        if not _present(check.test, source[0]) or not isinstance(put, ast.Assign) or len(put.targets) != 1:
            return None
        target, copied = _field(put.targets[0], original), _field(put.value, source[0])
        if not target or not copied:
            return None
        facts["override"] = {"lookup": source[1], "guard": guard, "stored_field": target,
                             "source_field": copied, "assignment_line": put.lineno}
    return facts
