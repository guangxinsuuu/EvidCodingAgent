"""受控阶段原账本 → 固定独立 QA → 绑定原计划的观察回执。

phase_review check → load_live → qa_identity → qa_checks 预留 → 隔离检查器 →
原件指纹验证 → 许可完成。这个出口尚不写 Agent 的覆盖或 Final；结果可作为后续
Runtime intake 的输入。预测错误、业务断言失败、检查未完成保持不同含义。
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

from execution_permits import require
from guarded_phase import executor_digest
from phase_evidence import digest, load_live, read_private
from phase_plan import project_case
from phase_qa import CONTRACT, run_checker
from seed import save_private


def completed_checker(directory, request, image_id):
    """只接收检查器已落盘的原完成记录；UNKNOWN/在途不因重试命令自动再跑。

    本机受信控制器是这份文件的信任边界；这里核验关联与完整性，不宣称远端签名。
    崩溃后若原 checker 已完整写出回执，可以只读补齐许可账本；没有完成回执即停。
    """
    policy = json.loads(read_private(directory / "execution.json", limit=65536))
    raw_input = read_private(directory / "input.private.json")
    raw_output = read_private(directory / "stdout.private.json", limit=2 * 1024 * 1024)
    require(policy.get("status") == "COMPLETED" and policy.get("exit_code") == 0 and
            policy.get("image_id") == image_id and policy.get("input_sha256") == hashlib.sha256(raw_input).hexdigest() and
            policy.get("output_sha256") == hashlib.sha256(raw_output).hexdigest() and json.loads(raw_input) == request,
            "PHASE_QA_ORIGINAL_NOT_COMPLETE")
    require(policy.get("network") == "none" and policy.get("read_only") is True and policy.get("mounts") == [] and
            policy.get("user") == "10001:10001" and policy.get("cap_drop") == ["ALL"] and
            "no-new-privileges:true" in policy.get("security_options", []), "PHASE_QA_ORIGINAL_BOUNDARY_INVALID")
    verdict = json.loads(raw_output)
    require(verdict.get("contract_id") == CONTRACT and verdict.get("release_authorized") is False and
            verdict.get("protected_final") is False and verdict.get("semantic_quality_status") == "NOT_FULLY_EVALUATED" and
            verdict.get("scoped_result") in {"PASS_SCOPED_DETERMINISTIC_CHECKS", "FAIL", "INCOMPLETE"},
            "PHASE_QA_ORIGINAL_PROTOCOL_INVALID")
    require(verdict["scoped_result"] == "INCOMPLETE" or (len(verdict.get("cases", [])) == 2 and
            {row.get("label") for row in verdict["cases"]} == {"late_usage", "post_claim_usage"}),
            "PHASE_QA_ORIGINAL_CASES_MISSING")
    return verdict, {"attempt_id": directory.name, "container_id": policy["container_id"], "image_id": image_id,
                     "input_sha256": policy["input_sha256"], "output_sha256": policy["output_sha256"],
                     "execution_receipt_sha256": hashlib.sha256(read_private(directory / "execution.json")).hexdigest()}


def plan_observations(plan, request, verdict):
    """提取真实观察值并对照原预测；只有受保护规则绑定才能给限定规范断言。

    B/C 预测相等与否不是真实业务判定。QA INCOMPLETE 时不从缺失数据补 false；
    即使所有结构检查通过，原 QA 的文案语义缺项和 REVIEW_REQUIRED findings 仍保留。
    """
    if verdict["scoped_result"] == "INCOMPLETE":
        return {"status": "INCOMPLETE", "actual": None, "assertion": None, "forecast": None}
    projected = {}
    for row in request["cases"]:
        projected[row["case"]["label"]] = project_case({"status": "OBSERVED", "j1": row["before"]["requested_job_id"],
            "j2": row["after"]["requested_job_id"], **{k: row[k] for k in ("before", "after", "old_after", "retry")}})
    field = plan["observation_field"]
    actual = {role: projected[plan[role + "_case"]][field] for role in ("main", "control")}
    encoded = lambda value: str(value).lower() if type(value) is bool else value
    normative = plan.get("normative_assertion")
    scoped = encoded(actual["main"]) == plan["expected_value"]
    return {"status": "OBSERVED", "actual": actual, "observation_field": field,
        "control_relation": {"expected": plan["control_relation"], "actual": "SAME" if actual["main"] == actual["control"] else "DIFFERENT"},
        "assertion": {"expected": plan["expected_value"], "satisfied": scoped,
            "authority": "VERSION_BOUND_RULE_ASSERTION" if normative else "MODEL_PROPOSAL_REQUIRES_RULE_REVIEW",
            "obligation_ref": plan["obligation_ref"], "complete_requirement_coverage": False},
        "forecast": {"baseline": plan["expected_baseline"], "candidate": plan["expected_candidate"],
                     "qualification": "MODEL_PREDICTIONS_NOT_ACCEPTANCE_CRITERIA"}}


def result_document(binding, permit_id, side, action, plan, request, verdict, receipt):
    """同一原件得到同一结果文档；执行出口与后续只读交接共用，不能重写预测。

    调用前必须验证原 checker/input 的身份和完成状态。此函数只是确定性投影，
    不独立鉴权，也不凭客户端传入的 result JSON 建立可信业务事实。
    """
    return {"schema_version": 1, "status": "INDEPENDENT_PHASE_RESULT", "run_id": binding["run_id"],
        "permit_id": str(permit_id), "side": side, "experiment_id": binding[side]["experiment_id"],
        "candidate_sha": binding[side]["candidate_sha"], "plan_binding_digest": binding["plan_binding_digest"],
        "qa_binding_digest": binding["qa_binding_digest"], "qa_action_id": str(action["id"]), "qa_receipt": receipt,
        "scoped_result": verdict["scoped_result"], "plan_observations": plan_observations(plan, request, verdict),
        "review_required_findings": len(verdict.get("findings", [])), "gaps": verdict.get("gaps", []),
        "semantic_quality_status": verdict["semantic_quality_status"], "business_reexecuted": False,
        "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False}


def check_side(config, store, permit_id, side):
    """一侧一次固定 QA 动作；返回原回执或停止，不把未知检查换一个新身份重跑。"""
    # 延迟导入避免 CLI/适配器循环；该控制器与同一固定实验文件锁协作。
    from phase_review import ROOT, attempt_directory, current_plan, experiment_locks, qa_identity

    permit = store.snapshot(permit_id)["permit"]
    binding = permit["binding"]
    require(binding["execution_config_digest"] == digest(config) and binding["executor_digest"] == executor_digest(),
            "PHASE_QA_EXECUTION_BASIS_CHANGED")
    experiment = binding[side]["experiment_id"]
    with experiment_locks(config):
        handoff = current_plan(config)
        require(handoff["binding_digest"] == binding["plan_binding_digest"], "PHASE_QA_PLAN_CHANGED")
        request, provenance, snapshot = load_live(Path(config[side]["directory"]), Path(config["experiment_dsn_file"]),
            binding[side]["candidate_sha"], first_submit_policy=handoff["binding"]["plan"].get("first_submit_policy_digest"))
        require(request["basis"]["experiment_id"] == experiment and digest(request["basis"]) == binding[side]["deployment_binding_digest"],
                "PHASE_QA_DEPLOYMENT_MISMATCH")
        # 每次命令都重做来源授权；完成记录可复用，但过期/撤销的源码访问不可复用。
        reauthorization = attempt_directory()
        qa = qa_identity(config, reauthorization)
        require(digest(qa) == binding["qa_binding_digest"], "PHASE_QA_CHECKER_CHANGED")
        existing = store.action(permit_id, experiment, "verify.qa")
        identity = existing["descriptor"]["attempt_id"] if existing else attempt_directory().name
        require(re.fullmatch(r"[a-f0-9]{32}", identity or ""), "PHASE_QA_ATTEMPT_INVALID")
        directory = ROOT / "artifacts/phase-review-executions" / identity
        require(directory.resolve() == directory and directory.is_dir(), "PHASE_QA_ATTEMPT_MISSING")
        action = store.reserve(permit_id, experiment, "verify.qa", pool="qa_checks", descriptor={
            "kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER", "qa_binding_digest": digest(qa),
            "input_digest": digest(request), "attempt_id": identity})
        if action["status"] == "RESERVED":
            save_private(directory / "ledger-snapshot.private.json", snapshot)
            save_private(directory / "qa-identity.private.json", qa)
            save_private(directory / "evidence-provenance.private.json", provenance)
            store.begin_dispatch(permit_id, action["id"])
            try:
                run_checker(directory, qa["image_id"], request)
            except Exception:
                # 不将旧 checker 的成功、exit=0 或新目录的重跑用于填补原 UNKNOWN。
                store.record_outcome(permit_id, action["id"], status="UNKNOWN",
                    receipt={"attempt_id": identity, "source": "ORIGINAL_QA_COMPLETION_REQUIRED"})
                raise
        try:
            verdict, receipt = completed_checker(directory, request, qa["image_id"])
        except Exception:
            if action["status"] in {"RESERVED", "DISPATCHED", "UNKNOWN"}:
                store.record_outcome(permit_id, action["id"], status="UNKNOWN",
                    receipt={"attempt_id": identity, "source": "ORIGINAL_QA_COMPLETION_REQUIRED"})
            raise
        result = result_document(binding, permit_id, side, action, handoff["binding"]["plan"], request, verdict, receipt)
        # 若进程在 checker 完成后退出，恢复会进入这里并只补齐许可。结果指纹必须
        # 与原 receipt 一致，不能让第二次命令覆盖第一次的判定或访问新候选原件。
        store.record_outcome(permit_id, action["id"], status="COMPLETED", receipt={"attempt_id": identity, "result_digest": digest(result), **receipt})
        save_private(directory / "phase-result.private.json", result)
        return result
