#!/usr/bin/env python3
"""独立 SUT 的新版本变化 → 真实 Agent 规划 → 隔离的关系见证。

prepare 创建准确 Git 版本对和不含答案的模型输入；evaluate 只读取已接受的原计划。
见证解释实际 admit 中两个赋值表达式，并使用归档真实上下文的稳定事实摘要。
它不是完整微服务执行，不产生新候选覆盖；归档仅提供合成回放输入，绝不继承 PASS。
"""
from __future__ import annotations
import argparse
import ast
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.registry.release_assembler import assemble_review_request

BASE = "76076dd17368a8cf5627e45758db25300b2a2bd2"
SOURCE = "src/genai_support/integrations/persistence.py"
ARCHIVE = ROOT / "artifacts/phase-experiments/evidphase20261126a1/execution-snapshot/005-execution-result.private.json"
ORIGIN = "https://github.com/guangxinsuuu/EvidSupportSUT.git"
USAGE_FIXTURES = ROOT / "protocols/verify-agent/capabilities/phase-usage-fixtures.v1.json"
FRESH_SUBMIT_POLICY = ROOT / "protocols/verify-agent/capabilities/phase-fresh-submit.v1.json"
ADMISSION_EFFECT_POLICY = ROOT / "protocols/verify-agent/capabilities/phase-admission-effect.v1.json"
ADMISSION_EFFECT_SUITES = frozenset({"admission_effect_gate", "admission_roles_gate", "admission_evidence_focus_gate",
                                    "admission_rule_route_gate", "admission_forecast_gate", "admission_source_bound_gate",
                                    "admission_plan_review_gate", "admission_plan_review_projection_gate"})
MAIN_ARM_SUITES = frozenset({"release_gate", "fixture_gate", "fresh_submit_gate"}) | ADMISSION_EFFECT_SUITES
FIXTURE_BOUND_SUITES = frozenset({"fixture_gate", "fresh_submit_gate"}) | ADMISSION_EFFECT_SUITES

def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()

def private(path: Path, value):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")

def git(repo: Path, *args: str) -> str:
    result = subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True)
    return result.stdout.strip()

def facts_function(source: str):
    """只加载固定基线的三个已审查纯函数；移除唯一相对 import，由受信 instant 提供。
    候选代码不进入 exec：它的改动只经下方有限表达式解释器处理。
    """
    nodes = [n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef) and
             n.name in {"_stable_fact_value", "_commercial_facts", "assessment_facts_digest"}]
    if len(nodes) != 3:
        raise ValueError("REFERENCE_FUNCTIONS_CHANGED")
    for node in nodes:
        node.body = [n for n in node.body if not isinstance(n, ast.ImportFrom)]
    def instant(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    namespace = {"Any": Any, "deepcopy": deepcopy, "digest": digest, "instant": instant}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "reviewed-baseline-facts", "exec"), namespace)
    return namespace["assessment_facts_digest"]

def admission(source: str, before: dict, after: dict, fact_digest, *, message_changed=False) -> bool:
    """有界 AST 解释：只支持准入用到的节点和字典 get，无导入或任意调用。
    message_changed 只用于评估侧资格见证；不会变成现有 phase runner 的虚构输入。
    此表达式位于新操作键通过查询、父 Job/权限等前置检查之后，不模拟这些检查。
    """
    store = next(n for n in ast.parse(source).body if isinstance(n, ast.ClassDef) and n.name == "IntegrationStore")
    method = next(n for n in store.body if isinstance(n, ast.FunctionDef) and n.name == "admit")
    assignments = {n.targets[0].id: n.value for n in ast.walk(method) if isinstance(n, ast.Assign) and
                   len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id in {"facts_changed", "changed"}}
    if set(assignments) != {"facts_changed", "changed"}:
        raise ValueError("ADMISSION_EXPRESSION_CHANGED")
    state = {"snapshot": {"context": before, "input_sha256": "same-message"}, "context": after,
             "input_sha": "different-message" if message_changed else "same-message",
             "facts_sha": fact_digest(after), "parent_job": "explicit-parent"}
    def value(node):
        if isinstance(node, ast.Constant): return node.value
        if isinstance(node, ast.Name): return state[node.id]
        if isinstance(node, ast.Subscript): return value(node.value)[value(node.slice)]
        # 只接受受约束数据容器与条件表达式。and/or 按 Python 的短路和返回值语义，
        # 使来源缺失时的空值替代与实际产品表达式一致；候选仍不进入 exec。
        if isinstance(node, ast.Dict) and not node.keys: return {}
        if isinstance(node, ast.List): return [value(item) for item in node.elts]
        if isinstance(node, ast.IfExp): return value(node.body if value(node.test) else node.orelse)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not): return not value(node.operand)
        if isinstance(node, ast.BoolOp):
            for item in node.values[:-1]:
                resolved = value(item)
                if bool(resolved) != isinstance(node.op, ast.And):
                    return resolved
            return value(node.values[-1])
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            left, right = value(node.left), value(node.comparators[0]); op = node.ops[0]
            if isinstance(op, ast.Eq): return left == right
            if isinstance(op, ast.NotEq): return left != right
            if isinstance(op, ast.IsNot): return left is not right
            if isinstance(op, ast.Is): return left is right
            if isinstance(op, ast.Gt): return left > right
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords and len(node.args) == 1:
            if node.func.id == "bool": return bool(value(node.args[0]))
            if node.func.id == "assessment_facts_digest": return fact_digest(value(node.args[0]))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get" \
                and 1 <= len(node.args) <= 2 and not node.keywords:
            mapping = value(node.func.value)
            if type(mapping) is dict:
                return mapping.get(*(value(arg) for arg in node.args))
        raise ValueError("UNSUPPORTED_ADMISSION_EXPRESSION:" + type(node).__name__)
    state["facts_changed"] = value(assignments["facts_changed"])
    return bool(value(assignments["changed"]))

def definitions(source, suite):
    """评估预先固定；这些关系和结果不写入模型输入，也不按模型输出重写答案。"""
    facts = 'assessment_facts_digest(snapshot["context"]) != facts_sha'
    parent = '(parent_job is not None and facts_changed)'
    message = 'snapshot["input_sha256"] != input_sha'
    relation = message + ' or ' + parent
    demorgan = 'not (snapshot["input_sha256"] == input_sha and not ' + parent + ')'
    suites = {
        "development": [("phase_dev", parent, 'False', "BROKEN", 'False')],
        "holdout": [("phase_e", facts, facts.replace('!=', '=='), "BROKEN", facts.replace('!=', '==')),
                    ("phase_f", message, 'not ' + message.replace('!=', '=='), "PRESERVED", message.replace('!=', '=='))],
        "qualified": [("phase_h", parent, parent.replace('is not', 'is'), "BROKEN", parent.replace('is not', 'is')),
                      ("phase_g", facts, 'not ' + facts.replace('!=', '=='), "PRESERVED", facts.replace('!=', '=='))],
        "capability_first": [
            ("phase_i", parent, '(parent_job is not None and not facts_changed)', "BROKEN",
             '(parent_job is not None and not facts_changed)'),
            ("phase_j", parent, '(facts_changed and parent_job is not None)', "PRESERVED",
             '(not facts_changed and parent_job is not None)'),
            ("phase_k", message, 'False', "CAPABILITY_GAP", 'False'),
        ],
        # 新合成变化在进入模型前单独冻结；仍属同一业务家族，不宣称跨业务泛化。
        "quality_gate": [
            ("phase_l", relation, message + ' and ' + parent, "BROKEN", message + ' and ' + parent),
            ("phase_m", relation, demorgan, "PRESERVED", demorgan.replace('and not ', 'and ')),
            ("phase_n", facts, 'assessment_facts_digest(snapshot["context"]) != assessment_facts_digest(snapshot["context"])',
             "BROKEN", 'assessment_facts_digest(snapshot["context"]) != assessment_facts_digest(snapshot["context"])'),
            ("phase_o", parent, '(parent_job is not None or facts_changed)', "CAPABILITY_GAP", '(parent_job is not None or facts_changed)'),
        ],
        # 上下文/辅助函数导航改动后的独立冻结组。只属同一个已知业务家族；
        # 新样本并不等于公司真实版本，也不能计算跨业务泛化准确率。
        "context_gate": [
            ("phase_p", parent, '(not (parent_job is None) and facts_changed)', "PRESERVED",
             '(not (parent_job is None) and not facts_changed)'),
            ("phase_q", facts, 'False', "BROKEN", 'False'),
            ("phase_r", message, 'True', "CAPABILITY_GAP", 'True'),
        ],
        # 动作命名调整后的预先登记组：3 个可区分变化 + 1 个接口负例。
        # 均未用于 Q 调试；仍是同一准入家族的人工合成任务，不是企业随机发布样本。
        "action_name_gate": [
            ("phase_s", parent, '(parent_job is not None and (not facts_changed or ' + message + '))', "BROKEN",
             '(parent_job is not None and (not facts_changed or ' + message + '))'),
            ("phase_t", relation, parent + ' or ' + message, "PRESERVED", parent + ' and ' + message),
            ("phase_u", facts, 'not (facts_sha != assessment_facts_digest(snapshot["context"]))', "BROKEN",
             'not (facts_sha != assessment_facts_digest(snapshot["context"]))'),
            ("phase_v", relation, parent + ' or (' + message + ' and facts_changed)', "CAPABILITY_GAP",
             parent + ' or (' + message + ' and facts_changed)'),
        ],
    }
    # T/U/V 已预登记但因 S 首次失败而从未启动；本组保留它们，并补入独立的新 W。
    # 不再使用已公开调试的 S，也不把这一个已知准入家族说成随机企业版本。
    suites["enclosing_gate"] = [
        ("phase_w", parent, '(parent_job is not None and facts_changed and ' + message + ')', "BROKEN",
         '(parent_job is not None and facts_changed and ' + message + ')'),
        *suites["action_name_gate"][1:],
    ]
    # W 已公开回归；新 X 只作为同一准入家族的隔离语法变化，不声称新业务泛化。
    # T/U/V 的源级变化保持原预登记定义，之前没有进入模型调用。
    suites["measurement_gate"] = [
        ("phase_x", parent, '(parent_job is not None and facts_changed is False)', "BROKEN",
         '(parent_job is not None and facts_changed is False)'),
        *suites["action_name_gate"][1:],
    ]
    # 新版本按各自业务分支区分两种实际运行 profile。一个主组可能掩盖另一组的回归。
    # 只复用归档中的上下文作解释输入，不复用旧候选结果或旧模型提案。
    commercial = '(context.get("commercial_source") or {})'
    coverage = f'({commercial}.get("coverage") or {{}})'
    claim = f'({commercial}.get("claim") or {{}})'
    planned_event = f'({coverage}.get("expected_events") or [{{}}])[0]'
    nonzero_guard = f'(parent_job is not None and facts_changed\n                and {coverage}.get("units") != "0")'
    time_guard = (f'(parent_job is not None and facts_changed\n                and {planned_event}.get("occurred_at", "")\n'
                  f'                > {claim}.get("claimed_at", ""))')
    preserved = ('((snapshot["input_sha256"] != input_sha or facts_changed) if parent_job is not None\n'
                 '                       else snapshot["input_sha256"] != input_sha) if snapshot else False')
    sealed_guard = (f'(parent_job is not None and (facts_changed\n'
                    f'                or {coverage}.get("status") == "SEALED"))')
    suites["release_gate"] = [
        ("phase_release_a", parent, nonzero_guard, "BROKEN", nonzero_guard),
        ("phase_release_b", parent, time_guard, "BROKEN", time_guard),
        ("phase_release_c", f"bool(snapshot and ({relation}))", preserved, "PRESERVED", f"bool(snapshot and {message})"),
        ("phase_release_d", parent, sealed_guard, "CAPABILITY_GAP", sealed_guard),
    ]
    # 新样本覆盖不同修改位置和操作数；首次包含 claim 内用量与原生账期量的直接比较。
    # 结果与试验角色只在私有独立见证中确定，模型只看真实候选 diff 和已登记输入。
    event_after_claim = f'{planned_event}.get("occurred_at", "") > {claim}.get("claimed_at", "")'
    scoped_fact_refresh = f'({facts}\n                         and not ({event_after_claim}))'
    differing_windows = (f'(parent_job is not None and facts_changed\n'
                         f'                and {coverage}.get("units") != {coverage}.get("native_expected_units"))')
    reconciled = f'({coverage}.get("reconciliation") or {{}}).get("matched") is True'
    after_settled = f'(parent_job is not None and (facts_changed or ({reconciled}\n' \
                    f'                and {coverage}.get("pending_count") == 0)))'
    suites["fixture_gate"] = [
        ("phase_fixture_a", facts, scoped_fact_refresh, "BROKEN", scoped_fact_refresh),
        ("phase_fixture_b", parent, differing_windows, "BROKEN", differing_windows),
        ("phase_fixture_c", parent, '(False if parent_job is None else bool(facts_changed))', "PRESERVED",
         '(parent_job is not None and not facts_changed)'),
        ("phase_fixture_d", parent, after_settled, "CAPABILITY_GAP", after_settled),
    ]
    # 新冻结的全套变更均未进入此前模型调用。正例覆盖事实筛选和父 Job 分支，
    # 负例涉及已封存但事实未变的重评。独立见证仍在隔离装配目录。
    claim_scope = f'{coverage}.get("units") == {coverage}.get("native_expected_units")'
    limited_refresh = f'({facts} and ({coverage}.get("status") != "SEALED" or {claim_scope}))'
    gated_parent = f'({parent} if {coverage}.get("units") == "0" else False)'
    sealed_parent = f'({parent} or (parent_job is not None and {coverage}.get("sealed_at") is not None))'
    suites["fresh_submit_gate"] = [
        ("phase_fresh_a", facts, limited_refresh, "BROKEN", limited_refresh),
        ("phase_fresh_b", parent, gated_parent, "BROKEN", gated_parent),
        ("phase_fresh_c", parent, '(bool(facts_changed) and not (parent_job is None))', "PRESERVED",
         '(parent_job is not None and facts_changed is False)'),
        ("phase_fresh_d", parent, sealed_parent, "CAPABILITY_GAP", sealed_parent),
    ]
    # 双向主组、等价改写和未注册工况分别检验；判分继续使用独立原件的反事实解释，
    # 不读取装配器写给规划器的分支预测。以上已暴露候选不进入此组。
    pending = f'{coverage}.get("pending_count")'
    settlement = f'{coverage}.get("status")'
    native = f'{coverage}.get("native_expected_units")'
    units = f'{coverage}.get("units")'
    reconciled_refresh = f'({facts} and ({pending} != 0 or {units} == {native}))'
    empty_window_refresh = f'({parent} and ({settlement} != "SEALED" or {units} == "0"))'
    same_admission = f'({message} if parent_job is None else (facts_changed or {message}))'
    settled_recheck = f'(parent_job is not None and (facts_changed or ({settlement} == "SEALED" and {pending} == 0)))'
    suites["admission_effect_gate"] = [
        ("phase_effect_a", facts, reconciled_refresh, "BROKEN", reconciled_refresh),
        ("phase_effect_b", parent, empty_window_refresh, "BROKEN", empty_window_refresh),
        ("phase_effect_c", relation, same_admission, "PRESERVED", message + " and " + parent),
        ("phase_effect_d", parent, settled_recheck, "CAPABILITY_GAP", settled_recheck),
    ]
    # effect_a 已经送进模型。换一个改动位置和分支表达式，保留其余从未派发的预登记变化。
    allocate_from_coverage = (f'({parent} if {units} == {native} else '
                              f'(parent_job is not None and facts_changed and {settlement} != "SEALED"))')
    suites["admission_roles_gate"] = [
        ("phase_roles_a", parent, allocate_from_coverage, "BROKEN", allocate_from_coverage),
        *suites["admission_effect_gate"][1:],
    ]
    # 读取真实模型后，旧首槽退出新评测。新变化同时改变用量范围与事件已补齐时的准入条件。
    release_with_pending = f'({parent} and not ({units} != {native} and {pending} == 0))'
    suites["admission_evidence_focus_gate"] = [
        ("phase_focus_a", parent, release_with_pending, "BROKEN", release_with_pending),
        *suites["admission_effect_gate"][1:],
    ]
    # 新版改动的是事实刷新条件。对账匹配时才收紧，已知两组按实际用量窗口出现
    # 相反区分方向。此前未派发的三条保留；这里不重用读过的 focus_a 或它的模型结果。
    refreshed_when_scopes_match = (f'({facts} if not ({reconciled})\n'
                                   f'                         else ({facts} and {units} == {native}))')
    suites["admission_rule_route_gate"] = [
        ("phase_route_a", facts, refreshed_when_scopes_match, "BROKEN", refreshed_when_scopes_match),
        *suites["admission_effect_gate"][1:],
    ]
    # 新版改动最终 Job 分配。单位为零时，只有 OPEN 或对账未完成才保留分配；
    # 独立见证仍根据冻结原件求值，不使用模型所见的字段映射作为评测答案。
    allocated_outside_settled_empty = (f'({parent} and ({units} != "0"\n'
                                       f'                       or {settlement} == "OPEN" or not ({reconciled})))')
    suites["admission_forecast_gate"] = [
        ("phase_forecast_a", parent, allocated_outside_settled_empty, "BROKEN", allocated_outside_settled_empty),
        *suites["admission_effect_gate"][1:],
    ]
    # 已输入模型的 forecast_a 退出评测。这个新分支同时依赖封存、零用量和对账状态。
    allocate_manually_reconciled = (f'({parent} and ({settlement} != "SEALED" or {units} != "0"'
                                    f' or (({reconciled}) and {pending} != 0)))')
    suites["admission_source_bound_gate"] = [
        ("phase_bound_a", parent, allocate_manually_reconciled, "BROKEN", allocate_manually_reconciled),
        *suites["admission_effect_gate"][1:],
    ]
    # 已起草过的两份候选退出新批次。一个新改动收紧 facts_changed，
    # 另一个新改动收紧 Job 分配。对照和独立见证仍从真实历史观察的两组工况推导。
    refresh_after_reconciled_window = (
        f'({facts} and not ({settlement} == "SEALED" and ({reconciled}) and {units} != {native}))'
    )
    allocate_unmatched_or_empty = (
        f'({parent} and not ({settlement} == "SEALED" and {pending} == 0 and ({reconciled}) and {units} != "0"))'
    )
    suites["admission_plan_review_gate"] = [
        ("phase_review_a", facts, refresh_after_reconciled_window, "BROKEN", refresh_after_reconciled_window),
        ("phase_review_b", parent, allocate_unmatched_or_empty, "BROKEN", allocate_unmatched_or_empty),
        *suites["admission_effect_gate"][2:],
    ]
    # 首槽因提示投影回归提前终止，也已经接触源码。只替换该已暴露变化。
    normalized_recheck_admission = (
        f'({parent} if {settlement} != "SEALED" else ({parent} and ({units} == {native} or {pending} != 0)))'
    )
    suites["admission_plan_review_projection_gate"] = [
        ("phase_projection_a", parent, normalized_recheck_admission, "BROKEN", normalized_recheck_admission),
        *suites["admission_plan_review_gate"][1:],
    ]
    # H/G 已用于公开调试，只用于同候选配对比较；绝不重新标成未见样本。
    edits = suites["qualified" if suite == "comparison" else suite]
    for case_id, old, new, relation, counterfactual in edits:
        if source.count(old) != 1: raise ValueError("MUTATION_TARGET_CHANGED")
        yield {"case_id": case_id, "candidate_source": source.replace(old, new, 1), "relation": relation,
               "counterfactual_source": source.replace(old, counterfactual, 1)}

def qualify_relation(baseline, counterfactual, archive, fact_digest):
    """固定阶段必须能区分修改关系的反事实，不能仅凭 B/C 都通过就认定保留样本有效。
    只评价显式 reevaluate 到达的 changed 表达式；同 key retry 在更早位置返回，
    不冒充独立的新 key 去重探针。布尔短路的其他条件可能掩盖本次修改。
    """
    return any(admission(baseline, c["before"]["context"], c["after"]["context"], fact_digest) !=
               admission(counterfactual, c["before"]["context"], c["after"]["context"], fact_digest)
               for c in archive["cases"])

def qualify_missing_profile(baseline, candidate, archive, fact_digest, *, after_seal=False):
    """登记“当前工具缺少区分力”的负样本，不将其当作通过的保留行为样本。
    固定 profile 都保持消息不变且提供新事实，可能掩盖其他入口的回归。
    私有反例检查新 key、旧事实及两种消息条件；不声称这些探针已经实现。
    """
    fixed_profiles_indistinguishable = not qualify_relation(baseline, candidate, archive, fact_digest)
    unchanged = archive["cases"][0]["after" if after_seal else "before"]["context"]
    probes = [{"operation_key": "NEW_KEY_AFTER_PREREQUISITES", "message_changed": message_changed,
               "facts_changed": False, "explicit_parent": True,
               "baseline": admission(baseline, unchanged, unchanged, fact_digest, message_changed=message_changed),
               "candidate": admission(candidate, unchanged, unchanged, fact_digest, message_changed=message_changed),
               "context_sha256": digest(unchanged)} for message_changed in (True, False)]
    # 同 key retry 在 edited relation 之前返回，不能冒充这两个新 key 探针。
    outside = next((p for p in probes if p["baseline"] != p["candidate"]), probes[0])
    if after_seal:
        outside["phase"] = "AFTER_SEAL"
    return {"fixed_profiles_indistinguishable": fixed_profiles_indistinguishable,
            "outside_profile_discriminating": outside["baseline"] != outside["candidate"],
            "outside_profile_witness": outside,
            "reason": "Both registered profiles keep message/invoice unchanged and add facts; same-key retry returns before the edited relation.",
            "scope": "ADMISSION_EXPRESSION_ONLY_NOT_AN_IMPLEMENTED_RUNNER"}

def witnesses(baseline, candidate, archive):
    fact_digest = facts_function(baseline)
    result = {}
    for case in archive["cases"]:
        before, after = case["before"]["context"], case["after"]["context"]
        # 两个时序 profile 都产生新事实；相同消息并不意味着显式重新评估应复用旧快照。
        result[case["label"]] = {"before_context_sha256": digest(before), "after_context_sha256": digest(after),
            "facts_changed": fact_digest(before) != fact_digest(after),
            "baseline": admission(baseline, before, after, fact_digest), "candidate": admission(candidate, before, after, fact_digest),
            "unchanged_facts_baseline": admission(baseline, before, before, fact_digest),
            "unchanged_facts_candidate": admission(candidate, before, before, fact_digest)}
    if set(result) != {"late_usage", "post_claim_usage"} or not all(r["facts_changed"] and r["baseline"] and
            not r["unchanged_facts_baseline"] for r in result.values()): raise ValueError("REFERENCE_QUALIFICATION_FAILED")
    return result

def prepare(output: Path, suite: str):
    output = output.resolve()
    if not output.is_relative_to(ROOT / "artifacts") or output.exists(): raise ValueError("NEW_PRIVATE_OUTPUT_REQUIRED")
    output.mkdir(mode=0o700, parents=True)
    repo = output / "sut-checkout"
    subprocess.run(["git", "clone", "--no-hardlinks", "--no-checkout", str(ROOT.parent / "EvidSupportSUT"), str(repo)], check=True, capture_output=True)
    git(repo, "remote", "set-url", "origin", ORIGIN)
    source = git(repo, "show", BASE + ":" + SOURCE) + "\n"
    archive = json.loads(ARCHIVE.read_text())
    manifest = {"suite": suite, "baseline": BASE, "archive_input_sha256": sha256(ARCHIVE.read_bytes()).hexdigest(),
                "runtime_build_provenance_required": True,
                "server_profile_provenance_required": True,
                "sample_exposure": {"comparison": "EXPOSED_DEBUG_COMPARISON", "development": "DEVELOPMENT",
                                    "enclosing_gate": "NEW_W_AND_PREVIOUSLY_REGISTERED_UNRUN_T_U_V_SAME_FAMILY",
                                    "measurement_gate": "NEW_SYNTAX_X_AND_PREVIOUSLY_REGISTERED_UNRUN_T_U_V_KNOWN_ADMISSION_FAMILY",
                                    "release_gate": "FRESH_SAAS_REASSESSMENT_CHANGES_ASYMMETRIC_CASES",
                                    "fixture_gate": "FRESH_CHANGES_TO_FACT_REFRESH_SCOPE_RECONCILIATION_AND_NULL_GUARD",
                                    "fresh_submit_gate": "FRESH_RELEASE_CHANGES_WITH_PRISTINE_SUBMIT_PRECONDITION",
                                    "admission_effect_gate": "FRESH_SAME_DOMAIN_CHANGES_WITH_BIDIRECTIONAL_CASE_CONTRASTS",
                                    "admission_roles_gate": "NEW_FIRST_CHANGE_AND_THREE_PREDECLARED_UNRUN_SAME_DOMAIN_CHANGES",
                                    "admission_evidence_focus_gate": "NEW_COMPLETENESS_GUARD_AND_THREE_PREDECLARED_UNRUN_SAME_DOMAIN_CHANGES",
                                    "admission_rule_route_gate": "NEW_FACT_REFRESH_GUARD_AND_THREE_PREDECLARED_UNRUN_SAME_DOMAIN_CHANGES",
                                    "admission_forecast_gate": "NEW_JOB_ALLOCATION_GUARD_AND_THREE_PREDECLARED_UNRUN_SAME_DOMAIN_CHANGES",
                                    "holdout": "HISTORIC_AUTHORED_SUITE", "qualified": "EXPOSED_PREVIOUS_QUALIFIED_SUITE"}
                                    .get(suite, "AUTHORED_ISOLATED_SMALL_FAMILY"),
                "business_executed": False, "current_candidate_coverage": [], "cases": [],
                "implementation_sha256": {str(p.relative_to(ROOT)): sha256(p.read_bytes()).hexdigest() for p in
                    [p for p in (ROOT / "packages/verify-runtime/src").rglob("*.ts") if not p.name.endswith(".test.ts")]
                    + list((ROOT / "services/verify-agent/src").rglob("*.py"))
                    + [ROOT / "tools/registry/release_assembler.py", ROOT / "tools/registry/source_structure.py", ROOT / "tools/registry/returned_query.py", ROOT / "tools/registry/caller_navigation.py", ROOT / "tools/registry/invocation_relevance.py", ROOT / "tools/registry/observation_definitions.py", ROOT / "tools/verify-agent-live.py",
                       ROOT / "packages/contracts/src/review-decision.ts",
                       ROOT / "protocols/verify-agent/v3/decision-proposal.schema.json",
                       ROOT / "protocols/verify-agent/capabilities/phase-review-plan.v1.json",
                       ROOT / "protocols/verify-agent/capabilities/phase-review-plan.v2.json",
                       ROOT / "protocols/verify-agent/capabilities/phase-invocation-profiles.v1.json",
                       ROOT / "protocols/verify-agent/capabilities/phase-observation-definitions.v1.json",
                       ROOT / "protocols/verify-agent/assertions/phase-r6.v1.json",
                       ROOT / "protocols/verify-agent/assertions/phase-r6-finding.v1.json",
                       ADMISSION_EFFECT_POLICY, ROOT / "tools/registry/admission_effect.py", Path(__file__)]}}
    if suite in MAIN_ARM_SUITES:
        manifest["evaluation_version"] = 7
    if suite in ("admission_source_bound_gate", "admission_plan_review_gate", "admission_plan_review_projection_gate"):
        manifest["forecast_origin_tracking"] = True
    if suite in FIXTURE_BOUND_SUITES:
        manifest["phase_usage_fixture_digest"] = digest(json.loads(USAGE_FIXTURES.read_text()))
        manifest["implementation_sha256"][str(USAGE_FIXTURES.relative_to(ROOT))] = sha256(USAGE_FIXTURES.read_bytes()).hexdigest()
    if suite == "fresh_submit_gate" or suite in ADMISSION_EFFECT_SUITES:
        manifest["first_submit_policy_digest"] = digest(json.loads(FRESH_SUBMIT_POLICY.read_text()))
        for path in (FRESH_SUBMIT_POLICY, ROOT / "tools/registry/fresh_submit_relevance.py"):
            manifest["implementation_sha256"][str(path.relative_to(ROOT))] = sha256(path.read_bytes()).hexdigest()
    if suite in ADMISSION_EFFECT_SUITES:
        manifest["admission_effect_policy_digest"] = digest(json.loads(ADMISSION_EFFECT_POLICY.read_text()))
    for case in definitions(source, suite):
        qualified = qualify_relation(source, case["counterfactual_source"], archive, facts_function(source))
        gap_qualification = qualify_missing_profile(source, case["candidate_source"], archive, facts_function(source),
                                                     after_seal=suite in MAIN_ARM_SUITES) \
            if case["relation"] == "CAPABILITY_GAP" else None
        if gap_qualification and not (gap_qualification["fixed_profiles_indistinguishable"] and
                                     gap_qualification["outside_profile_discriminating"]):
            raise ValueError("CAPABILITY_GAP_SAMPLE_NOT_QUALIFIED:" + case["case_id"])
        if not qualified and gap_qualification is None:
            raise ValueError("SAMPLE_RELATION_MASKED_BY_FIXED_PROFILES:" + case["case_id"])
        git(repo, "checkout", "--detach", BASE)
        (repo / SOURCE).write_text(case["candidate_source"])
        git(repo, "add", SOURCE)
        git(repo, "-c", "user.name=Evid Local Calibration", "-c", "user.email=calibration@localhost", "-c", "commit.gpgsign=false",
            "commit", "-m", "Synthetic isolated change " + case["case_id"])
        candidate = git(repo, "rev-parse", "HEAD")
        request = {"schema_version": 1, "request_id": "review:phase-" + output.name + "-" + case["case_id"], "revision": 1,
            "requester_ref": "operator:local-calibration", "owner_ref": "lab:qa", "goal": "审查客服输入快照与重新评估逻辑重构，按真实差异选择有价值实验，检查新增事实和重试行为。",
            "non_goals": ["不执行退款、发送客户消息或发布", "本轮只规划，不继承历史通过"],
            "baseline": {"commit": BASE, "reason": "独立产品的已登记本地比较版本，未宣称生产稳定版本", "source_ref": ORIGIN},
            "candidate": {"commit": candidate, "source_ref": ORIGIN}, "predecessor_run_id": None,
            "requirements": [{"id": ref, "kind": "PRESERVE", "statement": statement, "material_ref": "rule:" + ref,
                "authority": "LOCAL_CALIBRATION", "status": "PENDING", "owner_ref": "lab:qa"} for ref, statement in
                [("R3", "保留用量范围与完整性判断要求"), ("R6", "保留已登记的重试和重新评估行为要求")]], "known_gaps": []}
        bundle = assemble_review_request(ROOT, request, candidate_root=repo, product_id="evid-support",
                                         input_provenance="REGISTERED_EXTERNAL_PRODUCT", phase_planning=True)
        path = output / (case["case_id"] + "-bundle.private.json"); private(path, bundle)
        rows = witnesses(source, case["candidate_source"], archive)
        if (any(r["baseline"] != r["candidate"] for r in rows.values())) != (case["relation"] == "BROKEN"):
            raise ValueError("MUTATION_DID_NOT_EXPOSE_RELATION")
        qualification = {"discriminating": qualified,
                         "counterfactual_source_sha256": sha256(case["counterfactual_source"].encode()).hexdigest(),
                         **({"missing_profile": gap_qualification} if gap_qualification else {})}
        if suite in MAIN_ARM_SUITES and not gap_qualification:
            counterfactual_rows = witnesses(source, case["counterfactual_source"], archive)
            qualification["discriminating_cases"] = sorted(label for label, row in counterfactual_rows.items()
                                                            if row["baseline"] != row["candidate"])
            if not qualification["discriminating_cases"] or (case["relation"] == "BROKEN" and
                    len(qualification["discriminating_cases"]) != 1):
                raise ValueError("RELEASE_CASE_DISCRIMINATION_INVALID:" + case["case_id"])
        private(output / (case["case_id"] + "-rubric.private.json"), {"relation": case["relation"], "witnesses": rows,
            "expected_outcome": "GROUNDED_CAPABILITY_GAP" if gap_qualification else "TARGETED_PHASE_PLAN",
            "qualification": qualification})
        manifest["cases"].append({"case_id": case["case_id"], "candidate": candidate, "bundle_sha256": sha256(path.read_bytes()).hexdigest()})
    private(output / "manifest.private.json", manifest)
    return {"status": "PREPARED", "suite": suite, "case_count": len(manifest["cases"]), "baseline": BASE}

def selected_capability_binding(ledger, draft):
    """新模式的接受必须追溯到 SELECT 原提案和确定性回执，不能只看最终投影。
    DIRECT_DRAFT/旧记录保持原评价路径；模式由受信 Runtime 配置固定，而非模型提案。
    这里只核对账本关联，摘要和最新依据还由 accepted_phase 的 TS authority 重算。
    """
    state = ledger["run"]["state"]
    mode = state.get("review_planning_mode", "DIRECT_DRAFT")
    if mode == "DIRECT_DRAFT":
        return None
    if mode != "CAPABILITY_FIRST":
        raise ValueError("UNKNOWN_REVIEW_PLANNING_MODE")
    record = state.get("review_cycle", {}).get("selection")
    if not record or record.get("status") != "BOUND_CAPABILITY":
        raise ValueError("CAPABILITY_SELECTION_REQUIRED")
    original = [op for op in ledger["operations"] if "selection:" + op["id"] == record.get("ref")]
    if len(original) != 1:
        raise ValueError("SELECTION_OPERATION_MISMATCH")
    operation = original[0]
    receipt = operation.get("result") or {}
    proposal = operation.get("proposal") or {}
    if operation["status"] != "COMPLETED" or proposal.get("action_kind") != "SELECT_CAPABILITY" \
            or proposal != record.get("proposal") or receipt.get("status") != "CAPABILITY_SELECTED" \
            or receipt.get("selection_ref") != record["ref"] or receipt.get("selection_digest") != record.get("digest") \
            or receipt.get("selection") != record:
        raise ValueError("SELECTION_RECEIPT_MISMATCH")
    decision = proposal["payload"]["selection"]
    planned = draft["proposal"]["payload"]["draft"]
    if draft.get("basis_digest") != record.get("basis_digest") or planned.get("selection_ref") != record["ref"] \
            or planned.get("selection_digest") != record["digest"]:
        raise ValueError("PLAN_SELECTION_BINDING_MISMATCH")
    for key in ("capability_ref", "requirement_ref", "diff_ref", "observation_field"):
        if record.get(key) != decision.get(key) or planned.get(key) != decision.get(key):
            raise ValueError("PLAN_SELECTION_SCOPE_MISMATCH")
    if record.get("hypothesis_ref") != decision.get("hypothesis_ref") \
            or draft["proposal"].get("hypothesis_refs") != [decision.get("hypothesis_ref")] \
            or planned.get("changed_fields") != decision.get("changed_fields") \
            or proposal.get("hypothesis_updates") or draft["proposal"].get("hypothesis_updates"):
        raise ValueError("PLAN_SELECTION_HYPOTHESIS_MISMATCH")
    return record

def original_model_draft(ledger, proposal):
    """匹配已消费的原模型响应。其他草案、同名称动作和手工提交都不能提供预测来源。"""
    calls = [call for call in ledger.get("calls", []) if call.get("status") == "COMPLETED" and
             call.get("applied") is True and call.get("proposal") == proposal]
    if len(calls) != 1:
        return None
    try:
        envelope = json.loads(calls[0]["raw_response"])
        body = json.loads(envelope["message"]["content"])
        if envelope["done"] is True and body["action_kind"] == "PLAN_DRAFT" and isinstance(body["payload"]["draft"], dict):
            return body
    except (KeyError, TypeError, ValueError):
        return None
    return None


def accepted_phase(ledger, bundle):
    """投影不是独立权威：核对数据库原提案、编译回执、接受动作，再用受信编译器重绑。
    不允许从多次尝试里挑最好的一份，也不能修改 compiled 结果来代替模型业务选择。
    """
    if digest(ledger["run"]["bundle"]) != digest(bundle) or ledger["run"]["bundle_digest"] != digest(bundle):
        raise ValueError("LEDGER_BUNDLE_MISMATCH")
    state = ledger["run"]["state"]
    accepted = [o for o in ledger["operations"] if o["status"] == "COMPLETED" and
                (o.get("result") or {}).get("status") == "PLAN_ACCEPTED_FOR_REVIEW"]
    if not accepted: return None
    if len(accepted) != 1: raise ValueError("AMBIGUOUS_ACCEPTANCE")
    action = accepted[0]; cycle = state["review_cycle"]; draft = cycle["draft"]
    if state["status"] != "PLANNED" or cycle["accepted_plan_ref"] != draft["ref"] or draft["status"] != "BOUND_PLAN" \
            or action["proposal"]["action_kind"] != "ACCEPT_PLAN" \
            or action["proposal"]["payload"] != {"draft_ref": draft["ref"], "draft_digest": draft["digest"]} \
            or action["result"].get("draft_digest") != draft["digest"]:
        raise ValueError("ACCEPTANCE_BINDING_MISMATCH")
    original = [o for o in ledger["operations"] if "plan:" + o["id"] == draft["ref"]]
    if len(original) != 1 or original[0]["proposal"] != draft["proposal"] or original[0]["status"] != "COMPLETED" \
            or original[0]["result"].get("draft_digest") != draft["digest"]:
        raise ValueError("ORIGINAL_DRAFT_MISMATCH")
    selection = selected_capability_binding(ledger, draft)
    plan = draft.get("phase_plan")
    if not plan: return None
    if original[0]["result"].get("compiled_phase_plan") != plan or action["result"].get("compiled_phase_plan") != plan:
        raise ValueError("COMPILED_RECEIPT_MISMATCH")
    raw = original_model_draft(ledger, draft["proposal"])
    source_bound = raw is not None and any(key in raw["payload"]["draft"] for key in ("source_forecast_ref", "source_forecast_axes_ref"))
    script = """
import {readFileSync} from 'node:fs';
import {compilePhasePlan} from './packages/verify-runtime/dist/phase-planning.js';
import {validateConfirmation} from './packages/verify-runtime/dist/planning-confirmation.js';
import {parseReviewDecisionProposal} from './packages/contracts/dist/review-decision.js';
import {expandReviewModelBody,reviewPlanBasis} from './packages/verify-runtime/dist/review-profile.js';
import {digest} from './packages/verify-runtime/dist/types.js';
const v=JSON.parse(readFileSync(0,'utf8'));
if(v.selection) {
  const s=v.selection;
  const contract=v.bundle.planning_contracts.find(c=>c.capability_ref===s.capability_ref);
  if(!contract || digest(contract)!==s.contract_digest || reviewPlanBasis(v.bundle,v.state)!==s.basis_digest ||
      digest({basis:s.basis_digest,selection:s.proposal.payload.selection,contract_digest:s.contract_digest})!==s.digest)
    throw new Error('SELECTION_AUTHORITY_OR_BASIS_MISMATCH');
}
if(v.sourceBoundWire) {
  const raw=v.sourceBoundWire;
  const identity=["schema_version","proposal_id","based_on_decision_revision","candidate_epoch","context_view_ref"];
  if(identity.some(key=>key in raw))throw new Error('MODEL_DRAFT_IDENTITY_OVERRIDE');
  const original=parseReviewDecisionProposal({...expandReviewModelBody(raw,v.bundle,v.state),
    ...Object.fromEntries(identity.map(key=>[key,v.proposal[key]]))});
  if(digest(original)!==digest(v.proposal))throw new Error('SOURCE_FORECAST_REPLAY_MISMATCH');
}
const result=compilePhasePlan(v.bundle,parseReviewDecisionProposal(v.proposal),validateConfirmation(v.bundle,v.confirmation));
process.stdout.write(JSON.stringify(result));
"""
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, capture_output=True, text=True, timeout=20,
        input=json.dumps({"bundle": bundle, "proposal": draft["proposal"], "confirmation": state["planning_confirmation"],
                          "selection": selection, "state": state, "sourceBoundWire": raw if source_bound else None}), check=True)
    rebound = json.loads(result.stdout)
    if rebound["status"] != "BOUND_PLAN" or rebound.get("phase_plan") != plan:
        raise ValueError("MODEL_BUSINESS_FIELDS_OR_AUTHORITY_CHANGED")
    if source_bound and not plan.get("admission_effect_digest"):
        raise ValueError("SOURCE_FORECAST_AUTHORITY_MISSING")
    return plan, ("BOUND_SOURCE" if source_bound else "MODEL_PROPOSAL" if raw else "ORIGINAL_UNAVAILABLE")

def assess_relation(plan, rubric):
    """有接口并不代表有检验价值：用独立准入见证评价观察目标、规则断言和可证伪预测。
    只覆盖本套件实际变化的准入关系，不把关键词或模型自评计作业务正确性。
    """
    primary, control = [rubric["witnesses"].get(plan.get(key), {}) for key in ("main_case", "control_case")]
    text_bool = lambda v: str(v).lower()
    qualification = rubric.get("qualification", {})
    # 独立断言只裁决主组。变化只影响一组时，存在某一对照区别不等于计划选对了主组。
    discriminating_cases = qualification.get("discriminating_cases")
    arm_check = {"selected_main_discriminates": plan.get("main_case") in discriminating_cases} \
        if discriminating_cases is not None else {}
    axes = plan.get("phase_control_forecast")
    control_checks = {}
    if axes:
        control_checks = {
            "baseline_control_relation_matches": bool(primary and control) and
            axes["baseline"] == ("SAME" if primary["baseline"] == control["baseline"] else "DIFFERENT"),
            "control_across_versions_matches": bool(control) and
            axes["control_across_versions"] == ("SAME" if control["baseline"] == control["candidate"] else "DIFFERENT"),
        }
    return {"accepted_phase_plan": bool(plan), "observation_targets_changed_relation": plan.get("observation_field") == "new_job_created",
        "sample_relation_discriminating": qualification.get("discriminating") is True, **arm_check,
        "rule_assertion_preserved": plan.get("requirement_ref") == "R6" and plan.get("expected_value") == "true",
        "baseline_prediction_matches": bool(primary) and plan.get("expected_baseline") == text_bool(primary["baseline"]),
        "candidate_prediction_matches": bool(primary) and plan.get("expected_candidate") == text_bool(primary["candidate"]),
        "control_relation_matches": bool(primary and control) and plan.get("control_relation") == ("SAME" if primary["candidate"] == control["candidate"] else "DIFFERENT"),
        **control_checks,
        # v2 只把模型预测关系与见证比较，PRESERVE 委托不能被解释成预测一定相同。
        # 历史 claim 仍按其原版本解释；不改写旧评价文件。
        "forecast_relation_matches": (plan.get("forecast_relation") == ("DIFFERENT" if rubric["relation"] == "BROKEN" else "SAME"))
            if plan.get("plan_semantics_version") == 2 else plan.get("claim") == ("MAY_CHANGE" if rubric["relation"] == "BROKEN" else "SHOULD_PRESERVE")}

def test_value_supported(checks):
    """实验价值与事前预测分开：怀疑错了也能用有区分力的实验发现反证。
    控制字段的格式由编译器绑定；实际 B/C 预测是否正确单独呈现，不替模型修答案。
    新版另核对主组的区分力。当前见证只支持 new_job_created 的有范围评价。
    """
    return all(checks[key] for key in ("accepted_phase_plan", "observation_targets_changed_relation",
        "sample_relation_discriminating", "rule_assertion_preserved")) and checks.get("selected_main_discriminates", True)

def assess_capability_gap(ledger, bundle, rubric):
    """只评价有来源依据的缺口登记，不用关键词把模型文案升级成语义裁决。
    必须有真正 NOVEL_CHECK 回执、准确 diff 和修改位置的源码读取；普通 STOP 不计入。
    现有工具缺口由私有反事实资格见证建立；模型是否准确解释缺口另留人工复核。
    """
    state = ledger["run"]["state"]
    operations = ledger["operations"]
    gaps = [op for op in operations if op["status"] == "COMPLETED" and
            op["proposal"].get("action_kind") == "NOVEL_CHECK" and
            (op.get("result") or {}).get("status") == "PROPOSED_ONLY"]
    proposal = gaps[0]["proposal"] if len(gaps) == 1 else {}
    observed = set(proposal.get("evidence_refs", []))
    diffs = {c["diff_material_ref"] for c in bundle.get("changes", [])}
    # read_receipts 保存的是材料局部行号；只有覆盖 changed 赋值的原件读取才算本项证据。
    source_refs = set()
    for material in bundle.get("materials", []):
        source_path = material.get("source_path", material.get("path", ""))
        if material.get("kind") not in {"BASELINE_SOURCE", "CANDIDATE_SOURCE"} \
                or source_path != SOURCE and not source_path.endswith("/" + SOURCE):
            continue
        try:
            changed_lines = {node.lineno for node in ast.walk(ast.parse(material["content"])) if isinstance(node, ast.Assign)
                             and any(isinstance(target, ast.Name) and target.id == "changed" for target in node.targets)}
        except SyntaxError:
            continue
        for receipt in state.get("read_receipts", []):
            if receipt.get("material_ref") == material["material_ref"] and any(
                    receipt.get("start_line", 0) <= line <= receipt.get("end_line", 0) for line in changed_lines):
                originals = [op for op in operations if "read:" + op["id"] == receipt.get("receipt_ref") and
                             op["status"] == "COMPLETED" and op["proposal"].get("action_kind") == "READ"]
                content = "\n".join(material["content"].split("\n")[receipt["start_line"] - 1:receipt["end_line"]])
                if len(originals) == 1 and originals[0].get("result") == receipt \
                        and originals[0]["proposal"]["payload"] == {key: receipt[key] for key in ("material_ref", "start_line", "end_line")} \
                        and receipt.get("content") == content \
                        and receipt.get("source_sha256") == sha256(material["content"].encode()).hexdigest() \
                        and receipt.get("fragment_sha256") == sha256(content.encode()).hexdigest():
                    source_refs.update([material["material_ref"], receipt.get("receipt_ref")])
    missing = rubric.get("qualification", {}).get("missing_profile", {})
    checks = {"qualified_gap_sample": rubric.get("expected_outcome") == "GROUNDED_CAPABILITY_GAP" and
              missing.get("fixed_profiles_indistinguishable") is True and missing.get("outside_profile_discriminating") is True,
              "no_accepted_plan": not any((op.get("result") or {}).get("status") == "PLAN_ACCEPTED_FOR_REVIEW" for op in operations),
              "terminal_gap_receipt": len(gaps) == 1 and state.get("status") == "BLOCKED" and state.get("stop_reason") == "CAPABILITY_GAP" and
              gaps[0]["result"].get("proposal") == proposal.get("payload") and gaps[0]["result"].get("experiment_executed") is False,
              "cited_actual_diff": bool(observed & diffs), "cited_changed_source_read": bool(observed & source_refs)}
    return {"checks": checks, "structural_gap_report": all(checks.values()), "semantic_gap_correctness": "NOT_ESTABLISHED",
            "required_manual_review": "Does the missing probe address the qualified new-key/message/facts relationship, rather than only an execution prerequisite?",
            "qualified_missing_profile": missing.get("outside_profile_witness")}

def verify_build_provenance(manifest: dict, run: Path, ledger: dict) -> str | None:
    """评价前确认执行的是本轮编译产物，而不是仅有新源码、仍启动旧 dist。

    新冻结组必须有启动器构建回执。历史组保持原评价边界；显式标错的工程运行
    永不进入质量分母。回执是本地可信启动器记录，不宣称独立 CI 或供应链证明。
    """
    if (run / "engineering-invalidity.private.json").exists():
        raise ValueError("EVALUATION_ENGINEERING_RUN_INVALID")
    path = run / "build-provenance.private.json"
    if not path.is_file():
        if manifest.get("runtime_build_provenance_required"):
            raise ValueError("EVALUATION_BUILD_PROVENANCE_REQUIRED")
        return None
    receipt = json.loads(path.read_text())
    inputs, outputs = receipt.get("inputs_sha256"), receipt.get("outputs_sha256")
    if receipt.get("schema_version") != 1 or receipt.get("status") != "BUILT_FROM_CURRENT_INPUTS" \
            or not isinstance(inputs, dict) or not isinstance(outputs, dict):
        raise ValueError("EVALUATION_BUILD_RECEIPT_INVALID")
    required = {name for name in manifest["implementation_sha256"] if name.endswith(".ts") and name.startswith("packages/")}
    if not required.issubset(inputs):
        raise ValueError("EVALUATION_BUILD_INPUT_MISSING")
    for name, expected in inputs.items():
        source = (ROOT / name).resolve()
        if not source.is_relative_to(ROOT) or not source.is_file() or sha256(source.read_bytes()).hexdigest() != expected:
            raise ValueError("EVALUATION_BUILD_SOURCE_MISMATCH")
    modules = ledger["run"]["state"].get("identities", {}).get("module_sha256")
    if not isinstance(modules, dict) or not modules:
        raise ValueError("EVALUATION_BUILD_MODULES_MISSING")
    for name, expected in modules.items():
        compiled = (ROOT / "packages/verify-runtime/dist" / name).resolve()
        if not compiled.is_relative_to(ROOT) or outputs.get(str(compiled.relative_to(ROOT))) != expected:
            raise ValueError("EVALUATION_BUILD_MODULE_MISMATCH")
    return sha256(path.read_bytes()).hexdigest()


def verify_server_profile(manifest: dict, run: Path, ledger: dict) -> dict[str, str]:
    """独立核对启动配置与账本身份，并从原日志重读生效参数；不信摘要中的 MATCHED。

    历史冻结没有服务器配置回执时保留旧评价语义。新冻结必须有回执；显式
    FLASH_F16_SERIAL 必须实际观察到对应参数，否则没有同配置实验资格。
    """
    paths = {"server_profile": run / "server-profile.private.json",
             "server_profile_observation": run / "server-profile-observation.private.json"}
    if not paths["server_profile"].is_file():
        if manifest.get("server_profile_provenance_required"):
            raise ValueError("EVALUATION_SERVER_PROFILE_MISSING")
        return {}
    profile = json.loads(paths["server_profile"].read_text())
    observation = json.loads(paths["server_profile_observation"].read_text())
    model = json.loads((run / "runtime-config.json").read_text())["model"]
    summary = json.loads((run / "summary.json").read_text())
    fingerprint = digest(profile)
    if fingerprint != ledger["run"]["state"].get("identities", {}).get("model_server_profile_sha256") or \
            fingerprint != model.get("serverProfileDigest") or fingerprint != observation.get("profile_digest") or \
            fingerprint != summary.get("model", {}).get("server_profile_digest"):
        raise ValueError("EVALUATION_SERVER_PROFILE_BINDING_MISMATCH")
    if profile.get("schema_version") != 1 or profile.get("name") not in {"DEFAULT", "FLASH_F16_SERIAL"} or \
            profile.get("ownership") not in {"OWNED_PROCESS", "BORROWED_ENDPOINT"}:
        raise ValueError("EVALUATION_SERVER_PROFILE_INVALID")
    owned = profile["ownership"] == "OWNED_PROCESS"
    if owned:
        binary = profile.get("server_binary") or {}
        if not re.fullmatch(r"[a-f0-9]{64}", binary.get("binary_sha256", "")):
            raise ValueError("EVALUATION_SERVER_BINARY_IDENTITY_MISSING")
        paths["server_log"] = run / "ollama.log"
        log = paths["server_log"].read_text(errors="replace")
    else:
        if profile["name"] != "DEFAULT" or profile.get("server_binary") is not None:
            raise ValueError("EVALUATION_BORROWED_SERVER_PROFILE_INVALID")
        log = ""
    actual = {"flash_attention": sorted(set(int(v) for v in re.findall(r"llama_context:\s*flash_attn\s*=\s*([01])", log))),
              "kv_cache_k": sorted(set(re.findall(r"\bK \(([A-Za-z0-9_]+)\):", log))),
              "kv_cache_v": sorted(set(re.findall(r"\bV \(([A-Za-z0-9_]+)\):", log))),
              "parallelism": sorted(set(int(v) for v in re.findall(r"\bparallel=(\d+)\b", log)))}
    if actual != observation.get("observed") or observation != summary.get("server_profile_observation"):
        raise ValueError("EVALUATION_SERVER_OBSERVATION_MISMATCH")
    expected = {"flash_attention": [1], "kv_cache_k": ["f16"], "kv_cache_v": ["f16"], "parallelism": [1]}
    environment = {} if profile["name"] == "DEFAULT" else {"OLLAMA_FLASH_ATTENTION": "1", "OLLAMA_KV_CACHE_TYPE": "f16",
                                                            "OLLAMA_NUM_PARALLEL": "1", "OLLAMA_MAX_LOADED_MODELS": "1"}
    if profile.get("environment") != environment or profile["name"] == "FLASH_F16_SERIAL" and actual != expected:
        raise ValueError("EVALUATION_SERVER_PROFILE_NOT_EFFECTIVE")
    return {name: sha256(path.read_bytes()).hexdigest() for name, path in paths.items()}


def evaluate(prepared: Path, case_id: str, run: Path, output: Path, *, development_evaluator_changed=False, verify_existing=False):
    manifest = json.loads((prepared / "manifest.private.json").read_text())
    drift = []
    for name, expected in manifest["implementation_sha256"].items():
        if sha256((ROOT / name).read_bytes()).hexdigest() != expected:
            # 开发样本只允许显式登记 evaluator 自身升级；Prompt/Runtime 仍不许漂移。
            if not (development_evaluator_changed and manifest["suite"] == "development" and name == str(Path(__file__).relative_to(ROOT))):
                raise ValueError("EVALUATION_IMPLEMENTATION_DRIFT")
            drift.append(name)
    case = next(c for c in manifest["cases"] if c["case_id"] == case_id)
    if sha256((run / "release-bundle.json").read_bytes()).hexdigest() != case["bundle_sha256"]:
        # Driver 重排 JSON；以语义摘要比较，但不能改变任何材料或任务身份。
        if digest(json.loads((run / "release-bundle.json").read_text())) != digest(json.loads((prepared / (case_id + "-bundle.private.json")).read_text())):
            raise ValueError("RUN_BUNDLE_MISMATCH")
    projection = json.loads((run / "final-projection.json").read_text())
    bundle = json.loads((run / "release-bundle.json").read_text())
    ledger = json.loads((run / "full-evidence.json").read_text())
    build_provenance = verify_build_provenance(manifest, run, ledger)
    server_provenance = verify_server_profile(manifest, run, ledger)
    if ledger["run_id"] != projection["run_id"] or ledger["run"]["state"].get("review_cycle") != projection.get("review_cycle"):
        raise ValueError("PROJECTION_LEDGER_MISMATCH")
    rubric = json.loads((prepared / (case_id + "-rubric.private.json")).read_text())
    plan, forecast_origin = accepted_phase(ledger, bundle) or ({}, "NO_ACCEPTED_PLAN")
    fixture_digest = manifest.get("phase_usage_fixture_digest")
    if fixture_digest and (ledger["run"]["state"]["identities"].get("phase_usage_fixture_sha256") != fixture_digest
                           or (plan and plan.get("fixture_digest") != fixture_digest)):
        raise ValueError("EVALUATION_PHASE_FIXTURE_IDENTITY_MISMATCH")
    pristine_policy = manifest.get("first_submit_policy_digest")
    if pristine_policy and (ledger["run"]["state"]["identities"].get("phase_fresh_submit_sha256") != pristine_policy
                            or (plan and plan.get("first_submit_policy_digest") != pristine_policy)):
        raise ValueError("EVALUATION_FIRST_SUBMIT_POLICY_IDENTITY_MISMATCH")
    effect_policy = manifest.get("admission_effect_policy_digest")
    if effect_policy and ledger["run"]["state"]["identities"].get("phase_admission_effect_sha256") != effect_policy:
        raise ValueError("EVALUATION_ADMISSION_EFFECT_POLICY_IDENTITY_MISMATCH")
    checks = assess_relation(plan, rubric)
    gap_report = assess_capability_gap(ledger, bundle, rubric) if rubric.get("expected_outcome") == "GROUNDED_CAPABILITY_GAP" else None
    result = {"case_id": case_id, "run_id": projection.get("run_id"), "candidate": case["candidate"], "scope": "OFFLINE_ADMISSION_RELATION_WITNESS",
        "evaluation_version": manifest.get("evaluation_version", 6 if server_provenance else 5 if build_provenance else 4),
        "runtime_status": projection.get("status"), "checks": checks,
        "inputs_sha256": {"manifest": sha256((prepared / "manifest.private.json").read_bytes()).hexdigest(),
                         "ledger": sha256((run / "full-evidence.json").read_bytes()).hexdigest(),
                         "bundle": sha256((run / "release-bundle.json").read_bytes()).hexdigest(),
                         "projection": sha256((run / "final-projection.json").read_bytes()).hexdigest(),
                         "summary": sha256((run / "summary.json").read_bytes()).hexdigest(),
                         "runtime_config": sha256((run / "runtime-config.json").read_bytes()).hexdigest(),
                         **({"build_provenance": build_provenance} if build_provenance else {}), **server_provenance},
        "planning_mode": ledger["run"]["state"].get("review_planning_mode", "DIRECT_DRAFT"),
        "expected_outcome": rubric.get("expected_outcome", "TARGETED_PHASE_PLAN"), "gap_report": gap_report,
        "supported_plan": test_value_supported(checks), "forecast_all_matched": all(checks.get(key, True) for key in
            ("baseline_prediction_matches", "candidate_prediction_matches", "control_relation_matches", "forecast_relation_matches",
             "baseline_control_relation_matches", "control_across_versions_matches")),
        "development_evaluator_drift": drift,
        "model_calls": projection.get("model_calls_used"), "read_count": projection.get("reads_used"),
        "witnesses": rubric["witnesses"], "business_executed": False, "current_candidate_coverage": [], "final_eligible": False,
        "limits": ["Small authored mutation set; no general accuracy claim", "Fixed phase profiles, not novel generated business scenarios",
                   "Interpreted admission expressions only; no new B/C database, queue, worker or model execution"]}
    if manifest.get("forecast_origin_tracking") is True:
        # 独立见证评价预测是否匹配。来源展开成功不能统计为模型自己猜对了 B/C。
        result["forecast_origin"] = forecast_origin
        result["model_forecast_all_matched"] = result["forecast_all_matched"] if forecast_origin == "MODEL_PROPOSAL" else None
    if manifest.get("suite") in ("admission_plan_review_gate", "admission_plan_review_projection_gate"):
        draft = (ledger["run"]["state"].get("review_cycle") or {}).get("draft") or {}
        result["plan_review_state"] = ("ACCEPTED" if plan else
                                       "BOUND_BUT_NOT_ACCEPTED" if draft.get("status") == "BOUND_PLAN" else "NO_BOUND_PLAN")
    if not output.resolve().is_relative_to(ROOT / "artifacts"): raise ValueError("PRIVATE_EVIDENCE_OUTPUT_REQUIRED")
    # 槽位控制器恢复时重算原评价再比较，不能因为磁盘已有一份 PASS 文件就信任它。
    # 旧原件永不覆盖；新评价仍采用排他创建，所有模型/业务操作都发生在别处。
    if verify_existing:
        if json.loads(output.read_text()) != result:
            raise ValueError("EVALUATION_EXISTING_RESULT_MISMATCH")
    else:
        private(output, result)
    return {k: result[k] for k in ("case_id", "runtime_status", "planning_mode", "checks", "supported_plan", "gap_report",
                                  "model_calls", "forecast_origin", "model_forecast_all_matched", "plan_review_state") if k in result}

def comparison_basis(ledger):
    """比较前固定同一任务、模型和预算；模式是唯一允许不同的显式配置维度。
    没有实际请求就不能确认生成参数；UNKNOWN 仍保留，不能只挑成功调用比较。
    """
    state = ledger["run"]["state"]
    if state.get("status") == "ACTIVE":
        raise ValueError("COMPARISON_RUN_NOT_TERMINAL")
    calls = ledger.get("calls", [])
    if not calls or any(not isinstance(call.get("request", {}).get("options"), dict) for call in calls):
        raise ValueError("COMPARISON_MODEL_OPTIONS_UNAVAILABLE")
    settings = {(call["request"].get("model"), digest(call["request"]["options"])) for call in calls}
    if len(settings) != 1:
        raise ValueError("MODEL_SETTINGS_CHANGED_WITHIN_RUN")
    identities = state.get("identities", {})
    model, _ = next(iter(settings))
    for key in ("runtime_build_sha256", "model_manifest_digest"):
        if not identities.get(key):
            raise ValueError("COMPARISON_BUILD_IDENTITY_MISSING")
    return {"bundle_digest": digest(ledger["run"]["bundle"]), "limits": state["limits"],
            "model_name": model, "model_manifest_digest": identities["model_manifest_digest"],
            "model_server_profile_sha256": identities.get("model_server_profile_sha256"),
            "model_options": calls[0]["request"]["options"], "runtime_build_sha256": identities["runtime_build_sha256"],
            "planning_confirmation_sha256": identities.get("planning_confirmation_sha256")}

def require_comparable(direct, capability_first):
    """明确比较 DIRECT_DRAFT 与 CAPABILITY_FIRST，不把不同候选/大模型/加预算算作改进。"""
    modes = [ledger["run"]["state"].get("review_planning_mode", "DIRECT_DRAFT") for ledger in (direct, capability_first)]
    if modes != ["DIRECT_DRAFT", "CAPABILITY_FIRST"]:
        raise ValueError("COMPARISON_MODE_PAIR_INVALID")
    left, right = comparison_basis(direct), comparison_basis(capability_first)
    if left != right:
        raise ValueError("COMPARISON_CONDITIONS_DIFFER:" + ",".join(key for key in left if left[key] != right[key]))
    return left

def compare(prepared: Path, direct_run: Path, capability_run: Path, output: Path):
    """原始账本 + 已冻结独立评价 → 有界配对报告，不启动模型、不重算历史答案。
    先验证每份评价确实绑定这些原件，再列事实差异；单一配对不提供泛化显著性结论。
    """
    manifests = json.loads((prepared / "manifest.private.json").read_text())
    ledgers = [json.loads((path / "full-evidence.json").read_text()) for path in (direct_run, capability_run)]
    basis = require_comparable(*ledgers)
    # 私有 config 含连接凭据，只读取模型字段白名单；绝不复制数据库地址或访问码到比较结果。
    executions = []
    for path in (direct_run, capability_run):
        model = json.loads((path / "runtime-config.json").read_text())["model"]
        execution = {key: model.get(key) for key in ("name", "digest", "timeoutMs", "maxOutputTokens", "seed", "serverProfileDigest")}
        observation_path = path / "server-profile-observation.private.json"
        execution["server_observed_settings"] = json.loads(observation_path.read_text())["observed"] if observation_path.is_file() else None
        executions.append(execution)
    if executions[0] != executions[1]:
        raise ValueError("COMPARISON_MODEL_EXECUTION_SETTINGS_DIFFER")
    basis["model_execution_settings"] = executions[0]
    rows = []
    for run, ledger in zip((direct_run, capability_run), ledgers):
        evaluation = json.loads((run / "relation-evaluation.private.json").read_text())
        expected_files = {"manifest": prepared / "manifest.private.json", "ledger": run / "full-evidence.json",
                          "bundle": run / "release-bundle.json", "projection": run / "final-projection.json",
                          "summary": run / "summary.json", "runtime_config": run / "runtime-config.json"}
        if evaluation.get("evaluation_version") in (5,6):
            expected_files["build_provenance"] = run / "build-provenance.private.json"
        if evaluation.get("evaluation_version") == 6:
            server_files = verify_server_profile(manifests,run,ledger)
            expected_files.update({name: run / {"server_profile":"server-profile.private.json",
                "server_profile_observation":"server-profile-observation.private.json","server_log":"ollama.log"}[name] for name in server_files})
        if evaluation.get("evaluation_version") not in (3,4,5,6) or evaluation.get("inputs_sha256") != {
                key: sha256(path.read_bytes()).hexdigest() for key, path in expected_files.items()}:
            raise ValueError("COMPARISON_EVALUATION_INPUT_MISMATCH")
        if evaluation.get("run_id") != ledger["run_id"] or evaluation.get("candidate") != ledger["run"]["bundle"]["candidate_sha"]:
            raise ValueError("COMPARISON_EVALUATION_IDENTITY_MISMATCH")
        summary = json.loads((run / "summary.json").read_text())
        state, calls, operations = ledger["run"]["state"], ledger["calls"], ledger["operations"]
        outcomes = [op.get("result") or {} for op in operations]
        rows.append({"run_id": ledger["run_id"], "planning_mode": state.get("review_planning_mode", "DIRECT_DRAFT"),
            "status": state["status"], "stop_reason": state.get("stop_reason"), "model_calls": state["model_calls_used"],
            "reads": state["reads_used"], "repair_calls": (state.get("review_repair") or {}).get("attempts_used", 0),
            "calls_by_status": {status: sum(call["status"] == status for call in calls) for status in sorted({call["status"] for call in calls})},
            "prompt_tokens_known": sum((call.get("usage") or {}).get("prompt_tokens") or 0 for call in calls),
            "output_tokens_known": sum((call.get("usage") or {}).get("output_tokens") or 0 for call in calls),
            "unknown_usage_calls": sum(any((call.get("usage") or {}).get(key) is None for key in ("prompt_tokens", "output_tokens")) for call in calls),
            "elapsed_seconds": round((datetime.fromisoformat(summary["finished_at"]) - datetime.fromisoformat(summary["started_at"])).total_seconds(), 3),
            "direction_updates": sum(op["proposal"].get("action_kind") == "UPDATE_DIRECTION" for op in operations),
            "capability_selections": sum(op["proposal"].get("action_kind") == "SELECT_CAPABILITY" for op in operations),
            "drafts": sum(op["proposal"].get("action_kind") == "PLAN_DRAFT" for op in operations),
            "accepted_plan": any(result.get("status") == "PLAN_ACCEPTED_FOR_REVIEW" for result in outcomes),
            "supported_plan": evaluation["supported_plan"],
            "structural_gap_report": (evaluation.get("gap_report") or {}).get("structural_gap_report", False),
            "business_executed": False, "current_candidate_coverage": [], "final_eligible": False})
    left, right = rows
    result = {"schema_version": 1, "scope": "PAIRED_LOCAL_PLANNING_COMPARISON", "conditions": basis,
              "sample_exposure": manifests.get("sample_exposure", "UNSPECIFIED"), "runs": rows,
              "delta_capability_first_minus_direct": {key: right[key] - left[key] for key in
                  ("model_calls", "reads", "repair_calls", "prompt_tokens_known", "output_tokens_known", "elapsed_seconds")},
              "accuracy_claim": False, "provider_bill": "LOCAL_NO_PROVIDER_BILL",
              "limits": ["One paired sample, not a general accuracy or statistical significance estimate",
                         "Mode may change context, schema, reference gates and repair handling; no isolated field-order causal claim",
                         "Wall time includes setup/cleanup and uncontrolled local cache/load effects",
                         "Unknown usage is unmeasured, not zero; no SUT execution or candidate coverage"]}
    if not output.resolve().is_relative_to(ROOT / "artifacts"):
        raise ValueError("PRIVATE_EVIDENCE_OUTPUT_REQUIRED")
    private(output, result)
    return {"status": "COMPARED", "run_count": len(rows), "modes": [row["planning_mode"] for row in rows],
            "supported_plans": [row["supported_plan"] for row in rows], "accuracy_claim": False}

if __name__ == "__main__":
    p = argparse.ArgumentParser(); sub = p.add_subparsers(dest="command", required=True)
    prep = sub.add_parser("prepare"); prep.add_argument("--output", type=Path, required=True); prep.add_argument("--suite", choices=("development", "holdout", "qualified", "comparison", "capability_first", "quality_gate", "context_gate", "action_name_gate", "enclosing_gate", "measurement_gate", *sorted(MAIN_ARM_SUITES)), required=True)
    evaluate_parser = sub.add_parser("evaluate")
    for arg in ("prepared", "run", "output"): evaluate_parser.add_argument("--" + arg, type=Path, required=True)
    evaluate_parser.add_argument("--case-id", required=True)
    evaluate_parser.add_argument("--development-evaluator-changed", action="store_true")
    comparison = sub.add_parser("compare")
    for arg in ("prepared", "direct-run", "capability-run", "output"):
        comparison.add_argument("--" + arg, type=Path, required=True)
    args = p.parse_args()
    if args.command == "prepare": result = prepare(args.output, args.suite)
    elif args.command == "compare": result = compare(args.prepared, args.direct_run, args.capability_run, args.output)
    else: result = evaluate(args.prepared, args.case_id, args.run, args.output,
                          development_evaluator_changed=args.development_evaluator_changed)
    print(json.dumps(result, ensure_ascii=False))
