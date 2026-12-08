"""从冻结源码证明首次提交确知绕过修改的条件，输入前提由真实 Runner 现场核对。"""
from __future__ import annotations

import ast
import hashlib
import json
from pathlib import Path

from .invocation_relevance import (
    MAX_NODES,
    _edits,
    _equal_contribution,
    _expression_parents,
    _function,
)

POLICY_PATH = "protocols/verify-agent/capabilities/phase-fresh-submit.v1.json"
POLICY_ROOT = Path(__file__).resolve().parents[2]


def policy():
    """调用方不能从模型提案指定策略文件。"""
    path = POLICY_ROOT / POLICY_PATH
    if path.resolve() != path:
        raise ValueError("FRESH_SUBMIT_POLICY_PATH_INVALID")
    return json.loads(path.read_text(encoding="utf-8"))


def _lookup_prefix(function):
    """将事务入口到唯一 snapshot SELECT 为止的语法作为一件已审查原件。

    摘要固定目标表、租户/工单/版本键，以及 SELECT 前的全部语句。提前插入、调用
    或重新绑定 snapshot 的候选不能继承先前的数据库空态解释。
    """
    transactions = [stmt for stmt in function.body if isinstance(stmt, ast.With)]
    snapshots = [node for node in ast.walk(function)
                 if isinstance(node, ast.Name) and node.id == "snapshot" and isinstance(node.ctx, (ast.Store, ast.Del))]
    if len(transactions) != 1 or len(snapshots) != 1:
        raise ValueError("SNAPSHOT_SCOPE_NOT_STABLE")
    transaction = transactions[0]
    lookup = next((stmt for stmt in transaction.body if isinstance(stmt, ast.Assign)
                   and len(stmt.targets) == 1 and stmt.targets[0] is snapshots[0]), None)
    if lookup is None:
        raise ValueError("SNAPSHOT_LOOKUP_NOT_DIRECT")
    position = transaction.body.index(lookup)
    prefix = ast.Module(body=[*function.body[:function.body.index(transaction)],
        ast.With(items=transaction.items, body=transaction.body[:position + 1])], type_ignores=[])
    return prefix, transaction.body[position + 1:]


def _sha_ast(tree):
    return hashlib.sha256(ast.dump(tree, include_attributes=False).encode()).hexdigest()


def analyze_fresh_submit(before, after, symbol, expected_lookup):
    """只消费精确 B/C 源码与安装侧 lookup 摘要，返回下游布尔短路的条件证明。

    snapshot=None 只适用于受信空态观察之后的第一次提交。源码预处理不会执行候选，
    不推断历史工单、同键重试或显式重评的本地状态。
    """
    try:
        trees = [ast.parse(text) for text in (before, after)]
        if any(sum(1 for _ in ast.walk(tree)) > MAX_NODES for tree in trees):
            return None
        functions = [_function(tree, symbol) for tree in trees]
        prefixes, suffixes = zip(*(_lookup_prefix(function) for function in functions))
        if any(_sha_ast(prefix) != expected_lookup for prefix in prefixes):
            return None
        for function in functions:
            # 作用域重绑定和动态名称访问均退回原调用分析，不能借局部假设证明。
            if any(isinstance(node, (ast.Global, ast.Nonlocal)) or (
                isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
                and node.func.id in {"exec", "eval", "locals", "globals", "vars"}
            ) for stmt in function.body for node in ast.walk(stmt)):
                return None
        allowed = [{id(node) for stmt in suffix for node in ast.walk(stmt)} for suffix in suffixes]
        pairs = _edits(*trees)
        if not pairs or len(pairs) > 16 or any(
            id(node) not in scope for pair in pairs for node, scope in zip(pair, allowed)
        ):
            return None
        parents = [_expression_parents(tree) for tree in trees]
        proof = []
        for pair in pairs:
            # 未知前缀不得化简。返回值为 None 表示两边都到达已知为空的短路值。
            contribution = _equal_contribution(pair, parents, {"snapshot": None})
            if contribution is None or contribution[0] is not None:
                return None
            context = contribution[1]
            proof.append({side + "_span": context[side + "_span"] if context else
                          {"start_line": node.lineno, "end_line": node.end_lineno}
                          for side, node in zip(("baseline", "candidate"), pair)})
        return proof
    except (SyntaxError, ValueError, TypeError, AttributeError, RecursionError, MemoryError):
        return None


def attach_fresh_submit_relevance(structure, change, materials, invocation_policy):
    """v1 调用者校验成功后才加入条件证明。受信输入仍经原结构 READ 开放。"""
    last = json.loads(structure["content"].rstrip("\n").rsplit("\n", 1)[-1])
    record = policy()
    if (last.get("kind") != "INVOCATION_RELEVANCE" or last.get("status") != "ANALYZED"
            or last.get("policy_id") != record["invocation_policy_ref"] or record["invocation_policy_ref"] != invocation_policy["id"]
            or change["path"] != invocation_policy["target"]["path"]):
        return
    sources = [next(m for m in materials if m["material_ref"] == change[side + "_material_ref"])
               for side in ("baseline", "candidate")]
    spans = analyze_fresh_submit(*(row["content"] for row in sources),
        invocation_policy["target"]["symbol"], record["lookup_prefix_sha256"])
    if spans is None:
        return
    row = {"kind": "FRESH_SUBMIT_RELEVANCE", "schema_version": 1, "policy_ref": record["id"],
           "precondition": record["precondition"], "lookup_prefix_sha256": record["lookup_prefix_sha256"],
           "sources": [{key: source[key] for key in ("material_ref", "sha256", "git_commit")} for source in sources],
           "masked_spans": spans}
    structure["content"] += json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    structure["sha256"] = hashlib.sha256(structure["content"].encode()).hexdigest()
