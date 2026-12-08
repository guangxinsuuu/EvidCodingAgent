"""已审查客服准入分支的静态预测，只从真实 B/C 源码和安装侧输入计算。"""
from __future__ import annotations

import ast
import hashlib
import json
from enum import Enum, auto

from .fresh_submit_relevance import POLICY_ROOT
from .invocation_relevance import MAX_NODES, UNKNOWN, _function, _scalar

ASSETS = POLICY_ROOT / "protocols/verify-agent/capabilities"


class _Identity(Enum):
    """不模拟实际摘要和 Job ID，只保留同一性与非空性。"""

    PARENT = auto()
    SAME_MESSAGE_AND_INVOICE = auto()
    OPEN_FACTS = auto()
    SEALED_FACTS = auto()


def _json_digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def _installed(name):
    path = ASSETS / name
    if path.resolve() != path:
        raise ValueError("ADMISSION_EFFECT_ASSET_PATH_INVALID")
    return json.loads(path.read_text(encoding="utf-8"))


def _guards(source, symbol, record):
    """批准的骨架保留整模块。只将两处赋值的 RHS 置空，查询、早退、父 Job 与辅助函数均须一致。"""
    tree = ast.parse(source)
    if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
        return None
    admit = _function(tree, symbol)
    transaction, = (node for node in admit.body if isinstance(node, ast.With))
    values = {}
    for statement in transaction.body:
        if not isinstance(statement, ast.Assign) or len(statement.targets) != 1:
            continue
        target = statement.targets[0]
        if isinstance(target, ast.Name) and target.id in record["editable_values"]:
            if target.id in values:
                return None
            values[target.id] = statement.value
            statement.value = ast.Constant(value=None)
    if list(values) != record["editable_values"]:
        return None
    skeleton = hashlib.sha256(ast.dump(tree, include_attributes=False).encode()).hexdigest()
    return values if skeleton == record["skeleton_sha256"] else None


def _digest_argument(node):
    if isinstance(node, ast.Name) and node.id == "context":
        return _Identity.SEALED_FACTS
    if (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == "snapshot"
            and isinstance(node.slice, ast.Constant) and node.slice.value == "context"):
        return _Identity.OPEN_FACTS
    return UNKNOWN


def _safe_guard(root, names):
    """先限定整棵表达式的纯语法。未走到的短路分支也不能携带未知调用。"""
    allowed = (ast.Expression, ast.Constant, ast.Name, ast.Load, ast.UnaryOp, ast.Not, ast.BoolOp,
               ast.And, ast.Or, ast.Compare, ast.Is, ast.IsNot, ast.Eq, ast.NotEq,
               ast.IfExp, ast.Subscript, ast.Dict, ast.Call, ast.Attribute)
    for node in ast.walk(root):
        if not isinstance(node, allowed):
            return False
        if isinstance(node, ast.Constant) and not _scalar(node.value):
            return False
        if isinstance(node, ast.Name) and node.id not in names | {"bool", "assessment_facts_digest"}:
            return False
        if isinstance(node, ast.Dict) and node.keys:
            return False
        if isinstance(node, ast.Attribute) and node.attr != "get":
            return False
        if isinstance(node, ast.Call):
            if node.keywords:
                return False
            if isinstance(node.func, ast.Name) and len(node.args) == 1:
                if node.func.id == "bool":
                    continue
                if node.func.id == "assessment_facts_digest" and _digest_argument(node.args[0]) is not UNKNOWN:
                    continue
            if isinstance(node.func, ast.Attribute) and node.func.attr == "get" and 1 <= len(node.args) <= 2:
                continue
            return False
    return True


def _compare(op, left, right):
    if left is UNKNOWN or right is UNKNOWN:
        return UNKNOWN
    if isinstance(op, (ast.Is, ast.IsNot)):
        if (left is None or right is None or type(left) is bool or type(right) is bool):
            return (left is right) if isinstance(op, ast.Is) else (left is not right)
        return UNKNOWN
    if type(left) is type(right) and (_scalar(left) or isinstance(left, _Identity)):
        return (left == right) if isinstance(op, ast.Eq) else (left != right)
    return UNKNOWN


def _evaluate(node, bindings):
    """只解释内置值和已声明字段。部分字典的未知键不能被 get(default) 冒充成缺失。"""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.Name):
        return bindings.get(node.id, UNKNOWN)
    if isinstance(node, ast.Dict):
        return {}
    if isinstance(node, (ast.UnaryOp, ast.IfExp)):
        condition = _evaluate(node.operand if isinstance(node, ast.UnaryOp) else node.test, bindings)
        if condition is UNKNOWN:
            return UNKNOWN
        if isinstance(node, ast.UnaryOp):
            return not condition
        return _evaluate(node.body if condition else node.orelse, bindings)
    if isinstance(node, ast.BoolOp):
        for operand in node.values:
            value = _evaluate(operand, bindings)
            if value is UNKNOWN or (bool(value) == isinstance(node.op, ast.Or)):
                return value
        return value
    if isinstance(node, ast.Compare) and len(node.ops) == 1:
        return _compare(node.ops[0], _evaluate(node.left, bindings), _evaluate(node.comparators[0], bindings))
    if isinstance(node, ast.Subscript):
        receiver, key = _evaluate(node.value, bindings), _evaluate(node.slice, bindings)
        return receiver.get(key, UNKNOWN) if isinstance(receiver, dict) and type(key) is str else UNKNOWN
    if isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name):
            if node.func.id == "assessment_facts_digest":
                return _digest_argument(node.args[0])
            value = _evaluate(node.args[0], bindings)
            return UNKNOWN if value is UNKNOWN else bool(value)
        receiver = _evaluate(node.func.value, bindings)
        key = _evaluate(node.args[0], bindings)
        if not isinstance(receiver, dict) or type(key) is not str:
            return UNKNOWN
        # Python 调用的 default 会先求值，即使目标 key 存在。
        default = _evaluate(node.args[1], bindings) if len(node.args) == 2 else None
        if default is UNKNOWN:
            return UNKNOWN
        return receiver.get(key, UNKNOWN) if receiver else default
    return UNKNOWN


def _predict(guards, units, native):
    # 只能用于原 Job 已完成、同消息同账单、换键显式重评、修订匹配，并由 OPEN 成功转入
    # SEALED 的 Runner 工况。骨架固定了 coverage.status 参与商业摘要，因此这两个摘要不同。
    coverage = {"units": units, "native_expected_units": native, "status": "SEALED",
                "pending_count": 0, "reconciliation": {"matched": True}}
    bindings = {"context": {"commercial_source": {"coverage": coverage}},
                "snapshot": {"context": {"commercial_source": {"coverage": {"status": "OPEN"}}},
                             "input_sha256": _Identity.SAME_MESSAGE_AND_INVOICE},
                "input_sha": _Identity.SAME_MESSAGE_AND_INVOICE, "facts_sha": _Identity.SEALED_FACTS,
                "parent_job": _Identity.PARENT}
    if not _safe_guard(guards["facts_changed"], bindings.keys()) or not _safe_guard(guards["changed"], bindings.keys() | {"facts_changed"}):
        return "NOT_ESTABLISHED"
    bindings["facts_changed"] = _evaluate(guards["facts_changed"], bindings)
    if bindings["facts_changed"] is UNKNOWN:
        return "NOT_ESTABLISHED"
    changed = _evaluate(guards["changed"], bindings)
    if changed is UNKNOWN:
        return "NOT_ESTABLISHED"
    return "NEW_JOB" if changed else "REUSE_JOB"


def predict_admission_effect(before, after, symbol, record, recipe):
    """源码预测 B/C 的正常分支。未知值保留缺项，不读评测答案，不执行候选模块。"""
    try:
        if _json_digest(recipe) != record["fixture_digest"]:
            return None
        baseline, candidate = (_guards(source, symbol, record) for source in (before, after))
        if not baseline or not candidate:
            return None
        profiles = []
        for case in recipe["cases"]:
            event, = case["usage_events"]
            native = event["units"]
            units = native if event["business_offset_seconds"] <= recipe["common"]["claim_offset_seconds"] else "0"
            profiles.append({"case": case["label"], "baseline": _predict(baseline, units, native),
                             "candidate": _predict(candidate, units, native)})
        return profiles
    except (SyntaxError, ValueError, TypeError, KeyError, AttributeError, RecursionError, MemoryError):
        return None


def attach_admission_effect(structure, change, materials, invocation):
    """装配顺序为调用前提 → 首次空快照 → 显式重评结果预测。前项缺失时保留普通调查。"""
    previous = json.loads(structure["content"].rstrip("\n").rsplit("\n", 1)[-1])
    record = _installed("phase-admission-effect.v1.json")
    if (previous.get("kind") != "FRESH_SUBMIT_RELEVANCE"
            or previous.get("policy_ref") != record["fresh_submit_policy_ref"]
            or invocation["id"] != record["invocation_policy_ref"]):
        return
    originals = [next(item for item in materials if item["material_ref"] == change[side + "_material_ref"])
                 for side in ("baseline", "candidate")]
    profiles = predict_admission_effect(*(source["content"] for source in originals),
                                        invocation["target"]["symbol"], record, _installed("phase-usage-fixtures.v1.json"))
    if profiles is None or all("NOT_ESTABLISHED" in (row["baseline"], row["candidate"]) for row in profiles):
        return
    row = {"kind": "ADMISSION_EFFECT", "schema_version": record["schema_version"],
           "policy_ref": record["id"], "policy_digest": _json_digest(record),
           "fixture_digest": record["fixture_digest"], "sources": previous["sources"], "profiles": profiles}
    structure["content"] += json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    structure["sha256"] = hashlib.sha256(structure["content"].encode()).hexdigest()
