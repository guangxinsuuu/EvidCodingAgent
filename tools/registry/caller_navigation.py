"""为已登记源码中的局部查询返回点定位一跳调用者。仅读已装配的 Git 材料，不扫描工作树。

类型注解和构造器赋值只提供导航。动态派发、运行时替换和业务行为仍需实验观察。
"""
import ast
from collections import Counter
from hashlib import sha256
from pathlib import PurePosixPath

MAX_SOURCES = 12
MAX_HINTS = 12


def _bindings(statement):
    if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
        left, right = statement.targets[0], statement.value
        if isinstance(left, (ast.Tuple, ast.List)) and isinstance(right, (ast.Tuple, ast.List)) and len(left.elts) == len(right.elts):
            return list(zip(left.elts, right.elts))
        return [(left, right)]
    return []


def _receiver(node, receiver):
    return isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == receiver


def _imports(tree, target_path, path, wanted):
    target = PurePosixPath(target_path)
    absolute = target_path.partition("/src/")[2]
    absolute = absolute[:-3].replace("/", ".") if absolute.endswith(".py") else None
    aliases, counts = set(), Counter()
    for item in tree.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            counts[item.name] += 1
        elif isinstance(item, (ast.ImportFrom, ast.Import)):
            for name in item.names:
                local = name.asname or name.name.split(".")[0]
                counts[local] += 1
                if local == "*":
                    return set()
                same = isinstance(item, ast.ImportFrom) and (
                    item.level == 0 and absolute and item.module == absolute or
                    item.level == 1 and item.module == target.stem and PurePosixPath(path).parent == target.parent)
                if same and name.name == wanted:
                    aliases.add(local)
        else:
            for node in ast.walk(item):
                if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                    counts[node.id] += 1
    return {name for name in aliases if counts[name] == 1}


def _injected_fields(cls, types):
    """只接受构造器中一次直接绑定的属性。其他位置出现同名写入就恢复普通代码阅读。"""
    methods = [n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    constructors = [n for n in methods if n.name == "__init__"]
    if len(constructors) != 1 or constructors[0].decorator_list:
        return set()
    init = constructors[0]
    params = [*init.args.posonlyargs, *init.args.args, *init.args.kwonlyargs]
    if not params:
        return set()
    typed = {p.arg for p in params if isinstance(p.annotation, ast.Name) and p.annotation.id in types}
    # 形参被本地重绑时，注解无法说明写入属性的值来自所登记依赖。
    typed -= {n.id for n in ast.walk(init) if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))}
    bound = {left.attr for stmt in init.body for left, right in _bindings(stmt)
             if _receiver(left, params[0].arg) and isinstance(right, ast.Name) and right.id in typed}
    writes = Counter(n.attr for n in ast.walk(cls) if isinstance(n, ast.Attribute) and isinstance(n.ctx, (ast.Store, ast.Del)))
    return {field for field in bound if writes[field] == 1}


def _sites(function, attributes, target_method):
    positional = [*function.args.posonlyargs, *function.args.args]
    if not positional or function.decorator_list:
        return
    receiver = positional[0].arg
    if any(isinstance(n, ast.Name) and n.id == receiver and isinstance(n.ctx, (ast.Store, ast.Del)) for n in ast.walk(function)):
        return
    # 当前切片只导航直接语句中的赋值。复杂嵌套不因同名调用获得可信路径。
    for i, statement in enumerate(function.body):
        pairs = _bindings(statement)
        if len(pairs) != 1:
            continue
        local, value = pairs[0]
        if not (isinstance(local, ast.Name) and isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute)
                and value.func.attr == target_method and _receiver(value.func.value, receiver) and value.func.value.attr in attributes):
            continue
        end = statement.end_lineno
        # 一并引用随后的直接真值返回，让 Agent 自行检查返回值是否透传；不解读返回内容。
        after = function.body[i+1:i+2]
        if (after and isinstance(after[0], ast.If) and isinstance(after[0].test, ast.Name)
                and after[0].test.id == local.id and len(after[0].body) == 1 and isinstance(after[0].body[0], ast.Return)):
            end = after[0].body[0].end_lineno
        yield statement.lineno, min(end, statement.lineno + 15)


def caller_navigation(target_path, side, commit, syntax, materials):
    """只从本侧准确版本的可读材料提出可选 READ 窗口。未找到候选不能排除存在调用者。"""
    targets = {r["scope"] for r in syntax if r.get("returned_query_projection") and r["scope"].count(".") == 1}
    if not targets:
        return []
    sources = [m for m in materials if m.get("kind") == side.upper()+"_SOURCE" and m.get("git_commit") == commit
               and m.get("path", "").endswith(".py") and m["path"] != target_path]
    hints = []
    for m in sources[:MAX_SOURCES]:
        content = m["content"]
        if len(content.encode()) > 96*1024 or sha256(content.encode()).hexdigest() != m["sha256"]:
            continue
        try:
            tree = ast.parse(content)
            if sum(1 for _ in ast.walk(tree)) > 12_000:
                continue
        except (SyntaxError, ValueError, RecursionError, MemoryError):
            continue
        lines = content.split("\n")
        for target in sorted(targets):
            cls_name, method = target.split(".")
            types = _imports(tree, target_path, m["path"], cls_name)
            if not types:
                continue
            classes = [n for n in tree.body if isinstance(n, ast.ClassDef)]
            class_counts = Counter(cls.name for cls in classes)
            for cls in classes:
                if cls.decorator_list or class_counts[cls.name] != 1:
                    continue
                fields = _injected_fields(cls, types)
                if not fields:
                    continue
                funcs = [n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
                names = Counter(fn.name for fn in funcs)
                for fn in funcs:
                    if names[fn.name] != 1:
                        continue
                    for start, end in _sites(fn, fields, method):
                        fragment = "\n".join(lines[start-1:end]).encode()
                        if len(fragment) > 4_096:
                            continue
                        if len(hints) == MAX_HINTS:
                            return hints + [{"status": "CALLSITE_NAVIGATION_LIMIT", "side_with_omissions": side}]
                        hints.append({"kind": "TYPED_CALLSITE_NAVIGATION", "authority": "STATIC_SOURCE_WINDOW_ONLY",
                            "target_scope": target, "source_side": side, "material_ref": m["material_ref"],
                            "git_commit": commit, "source_sha256": m["sha256"], "caller_scope": cls.name+"."+fn.name,
                            "start_line": start, "end_line": end, "fragment_sha256": sha256(fragment).hexdigest()})
    if len(sources) > MAX_SOURCES:
        hints.append({"status": "CALLSITE_NAVIGATION_LIMIT", "side_with_omissions": side})
    return hints
