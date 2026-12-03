"""阶段结果的只读投影；供计划能力登记及未来 Runner 交接使用，不执行实验。

PhaseExecution.run_case → project_case → 有类型的观察字段。它只提取实际观察关系，
不接受模型提供的结果，不判断 B/C 是否正确，也不产生覆盖或 Final。
"""
from __future__ import annotations


def project_case(case: dict) -> dict:
    """缺原始观察即拒绝；不能把缺失值转成 False 或 NEEDS_MORE_EVIDENCE。"""
    if case.get("status") != "OBSERVED":
        raise ValueError("PHASE_RESULT_NOT_OBSERVED")
    for stage in ("before", "after", "old_after"):
        value = case.get(stage)
        if not isinstance(value, dict) or value.get("protocol_status") != "VALID" or value.get("gaps") or value.get("terminal") is not True \
                or not isinstance(value.get("context"), dict) or not isinstance(value.get("decision"), dict):
            raise ValueError("PHASE_OBSERVATION_INCOMPLETE")
    retry = case.get("retry", {}).get("response", {})
    if not all(isinstance(case.get(k), str) and case[k] for k in ("j1", "j2")) or type(retry.get("reused")) is not bool \
            or not isinstance(retry.get("job_id"), str):
        raise ValueError("PHASE_RECEIPT_INCOMPLETE")
    if any(case[stage].get("requested_job_id") != case[job] for stage, job in
           (("before", "j1"), ("after", "j2"), ("old_after", "j1"))) \
            or not case["before"].get("candidate_sha") or any(case[s].get("candidate_sha") != case["before"]["candidate_sha"]
                                                           for s in ("after", "old_after")):
        raise ValueError("PHASE_OBSERVATION_IDENTITY_MISMATCH")
    eligibility = [case[stage]["decision"].get("eligibility") for stage in ("before", "after")]
    if any(v not in {"ELIGIBLE", "INELIGIBLE", "NEEDS_MORE_EVIDENCE"} for v in eligibility):
        raise ValueError("PHASE_DECISION_INCOMPLETE")
    return {"new_job_created": case["j1"] != case["j2"],
            "retry_reused": retry["reused"] and retry.get("job_id") == case["j1"],
            "old_context_unchanged": case["before"]["context"] == case["old_after"]["context"],
            "initial_eligibility": eligibility[0], "final_eligibility": eligibility[1]}
