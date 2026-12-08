"""两个原 QA 完成回执 → 当前计划的配对观察；不重跑业务、不消费新许可。

phase_review results → 来源重授权 → 实时许可/实验账本 → 原 checker 完成件 →
重算结果指纹 → 配对比较。下一层 Runtime 必须从该受信入口读取，不能接受
Agent 上传的 PASS JSON。这个版本只导出交接，不更改 Agent 状态或覆盖。
"""
from pathlib import Path
import hashlib
import re

from execution_permits import require
from guarded_phase import executor_digest
from phase_evidence import digest, load_live
from phase_verification import completed_checker, result_document

SIDES = ("baseline", "candidate")


def compare_observations(plan, results):
    """规则断言、模型预测和对照关系分别计算；缺观察绝不补成 false。

    即使 B/C 都满足相同断言，也只说明已测范围的观察一致；不能证明实验具备
    区分力、原假设被排除或全量业务正确。QA 的 FAIL/语义缺项另外保留。
    """
    actual = {side: results[side]["plan_observations"].get("actual") for side in SIDES}
    if any(not isinstance(value, dict) or set(value) != {"main", "control"} or
           any(item is None for item in value.values()) for value in actual.values()):
        return {"status": "INCOMPLETE_PAIR", "actual": actual, "baseline_candidate_relation": None,
                "forecast_matches": None, "assertion_results": None, "control_relation_matches": None}
    encoded = lambda value: str(value).lower() if type(value) is bool else value
    assertions = {side: results[side]["plan_observations"]["assertion"] for side in SIDES}
    return {"status": "OBSERVED_PAIR", "actual": actual,
        "baseline_candidate_relation": {role: "SAME" if actual["baseline"][role] == actual["candidate"][role] else "DIFFERENT"
                                        for role in ("main", "control")},
        "forecast_matches": {side: encoded(actual[side]["main"]) == plan["expected_" + side] for side in SIDES},
        "assertion_results": assertions,
        "control_relation_matches": {side: ("SAME" if actual[side]["main"] == actual[side]["control"] else "DIFFERENT") == plan["control_relation"]
                                     for side in SIDES},
        "experiment_discrimination_established": False,
        "full_requirement_verified": False,
        "failure_attribution": "NOT_ESTABLISHED"}


def completed_side(config, snapshot, permit_id, side, plan, qa):
    """仅消费已完成的原 QA 动作，现场重验原件；不信任另存的 phase-result.json。

    结果文件在父账本提交后落盘前崩溃也不丢事实：由原输入、原输出和原完成
    回执确定性重建，并与许可账本已经记录的 result_digest 对比。没有完成记录
    的 UNKNOWN 必须走原恢复流程，本函数不调用 checker 或 reserve。
    """
    from phase_review import ROOT

    binding = snapshot["permit"]["binding"]
    expected = binding[side]
    actions = [a for a in snapshot["actions"] if a["experiment_id"] == expected["experiment_id"] and a["operation_key"] == "verify.qa"]
    require(len(actions) == 1 and actions[0]["status"] == "COMPLETED", "PHASE_RESULT_ORIGINAL_QA_INCOMPLETE")
    action = actions[0]
    require(action["purpose"] == "VERIFY" and action["pool"] == "qa_checks" and action["units"] == 1 and
            str(action["permit_id"]) == str(permit_id) and digest(action["descriptor"]) == action["descriptor_digest"],
            "PHASE_RESULT_QA_ACTION_MISMATCH")
    descriptor = action["descriptor"]
    require(descriptor["kind"] == "INDEPENDENT_PHASE_QA" and descriptor["method"] == "READ_ONLY_CHECKER" and
            descriptor["qa_binding_digest"] == binding["qa_binding_digest"] == digest(qa) and
            re.fullmatch(r"[a-f0-9]{32}", descriptor["attempt_id"] or ""), "PHASE_RESULT_QA_DESCRIPTOR_MISMATCH")
    request, _, _ = load_live(Path(config[side]["directory"]), Path(config["experiment_dsn_file"]), expected["candidate_sha"],
                              first_submit_policy=plan.get("first_submit_policy_digest"))
    require(request["basis"]["experiment_id"] == expected["experiment_id"] and
            digest(request["basis"]) == expected["deployment_binding_digest"] and digest(request) == descriptor["input_digest"],
            "PHASE_RESULT_ORIGINAL_INPUT_MISMATCH")
    directory = ROOT / "artifacts/phase-review-executions" / descriptor["attempt_id"]
    require(directory.resolve() == directory and directory.is_dir(), "PHASE_RESULT_ORIGINAL_DIRECTORY_INVALID")
    verdict, receipt = completed_checker(directory, request, qa["image_id"])
    result = result_document(binding, permit_id, side, action, plan, request, verdict, receipt)
    require(action["receipt"] == {"attempt_id": directory.name, "result_digest": digest(result), **receipt},
            "PHASE_RESULT_COMPLETION_MISMATCH")
    return result, {"original_ref": "qa:" + directory.name, "output_sha256": receipt["output_sha256"],
                    "findings": verdict.get("findings", []), "failed_checks": verdict.get("failed_checks", []),
                    "incomplete_cases": verdict.get("incomplete_cases", [])}


def result_handoff(config, store, permit_id):
    """受信 CLI 入口；准确版本、当前来源权限及原 QA 回执全部匹配才输出。

    撤销阻止新执行，不抹掉已发生的证据。此处允许读取撤销前完成的结果，并
    明示许可当前状态；仍重新验证资料访问权限，不复用历史 ACL 成功。
    """
    from phase_review import attempt_directory, current_plan, experiment_locks, qa_identity, ROOT
    from seed import save_private

    with experiment_locks(config):
        snapshot = store.snapshot(permit_id)
        permit = snapshot["permit"]
        binding = permit["binding"]
        require(str(permit["id"]) == str(permit_id) and permit["binding_digest"] == digest(binding) and
                binding["execution_config_digest"] == digest(config) and binding["executor_digest"] == executor_digest(),
                "PHASE_RESULT_EXECUTION_BASIS_CHANGED")
        handoff = current_plan(config)
        require(handoff["binding_digest"] == binding["plan_binding_digest"] and handoff["binding"]["run_id"] == binding["run_id"] and
                all(handoff["binding"][side + "_sha"] == binding[side]["candidate_sha"] for side in SIDES),
                "PHASE_RESULT_CURRENT_PLAN_CHANGED")
        directory = attempt_directory()
        qa = qa_identity(config, directory)
        require(digest(qa) == binding["qa_binding_digest"], "PHASE_RESULT_QA_AUTHORITY_CHANGED")
        plan = handoff["binding"]["plan"]
        originals = {side: completed_side(config, snapshot, permit_id, side, plan, qa) for side in SIDES}
        results = {side: originals[side][0] for side in SIDES}
        evidence = {"schema_version": 1, "kind": "PAIRED_PHASE_OBSERVATIONS", "run_id": binding["run_id"],
            "parent_bundle_digest": handoff["binding"]["bundle_digest"],
            "permit_id": str(permit_id), "permit_binding_digest": permit["binding_digest"],
            "plan_binding_digest": binding["plan_binding_digest"], "qa_binding_digest": binding["qa_binding_digest"],
            "baseline_sha": binding["baseline"]["candidate_sha"], "candidate_sha": binding["candidate"]["candidate_sha"],
            "plan": plan, "sides": results, "comparison": compare_observations(plan, results),
            "qa_follow_up": {side: originals[side][1] for side in SIDES},
            "authority": "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS", "business_reexecuted": False,
            "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False}
        result = {"status": "PHASE_RESULT_HANDOFF_READY", "evidence": evidence, "evidence_digest": digest(evidence),
                "execution_permission_current_status": permit["status"], "source_access": "REAUTHORIZED_FOR_THIS_READ_ONLY",
                "original_qa_receipts_revalidated": True, "fresh_business_execution": False}
        output = directory / "paired-result.private.json"
        save_private(output, result)
        # CLI 仅输出摘要/定位；实际计划、业务观察及独立 QA 问题保存在私有交接件。
        return {key: value for key, value in result.items() if key != "evidence"} | {
            "run_id": binding["run_id"], "comparison_status": evidence["comparison"]["status"],
            "output": str(output.relative_to(ROOT)),
            # 跨语言端口按原文件字节校验，不能以另一套 JSON 数字/排序规则重定义摘要。
            "output_sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
            "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False}
