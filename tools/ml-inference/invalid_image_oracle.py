"""独立验收坏图片 Job 的终态与队列结清。输入为已重验的原生观测。"""
from __future__ import annotations

import re


def observe(case, *, invalid, fixture):
    """用受理回执绑定原 Job，并保留截止窗口前还未结清的未知状态。

    Worker 和条目身份由执行控制器按原件核验。这里仅判断已观测行为，不读取
    候选源码、Agent 预测或 Worker 自报的业务结论。
    """
    if not isinstance(case, dict) or set(case) != {"accepted", "observed"}:
        return None
    accepted, record = case["accepted"], case["observed"]
    if not isinstance(accepted, dict) or not isinstance(record, dict):
        return None
    job_id = accepted.get("job_id")
    entry_id = accepted.get("entry_id")
    if (accepted.get("http_status") != 202 or not isinstance(job_id, str)
            or not re.fullmatch(r"[a-f0-9]{32}", job_id) or not isinstance(entry_id, str)
            or not re.fullmatch(r"[0-9]+-[0-9]+", entry_id)
            or record.get("http_status") != 200 or record.get("job_id") != job_id
            or record.get("entry_id") != entry_id):
        return None
    elapsed = record.get("elapsed_ms")
    deadline = fixture["observation_seconds"] * 1000
    flags = ("error_present", "entry_present", "entry_pending")
    status, predictions = record.get("status"), record.get("prediction_count")
    if (type(elapsed) is not int or not 0 <= elapsed <= deadline + 2000 or "prediction_count" not in record
            or any(type(record.get(flag)) is not bool for flag in flags)
            or not isinstance(status, str) or status not in {"queued", "processing", "failed", "done"}
            or predictions is not None and (type(predictions) is not int or not 0 <= predictions <= 100)):
        return None
    expected_status = "failed" if invalid else "done"
    expected_predictions = None if invalid else fixture["valid_control_prediction_count"]
    terminal = status in {"failed", "done"}
    if terminal and (status != expected_status or record["error_present"] != invalid or predictions != expected_predictions):
        return False
    settled = not record["entry_present"] and not record["entry_pending"]
    if terminal and settled:
        return True if elapsed <= deadline else None
    return False if elapsed >= deadline else None


def assess(baseline, candidate, fixture):
    """健康对照和原生基线失败均留作未定。限定回归只来自候选主组。"""
    actual = {
        side: {"main": observe(row.get("invalid"), invalid=True, fixture=fixture),
               "control": observe(row.get("valid"), invalid=False, fixture=fixture)}
        for side, row in (("baseline", baseline), ("candidate", candidate))
    }
    if actual["baseline"] != {"main": True, "control": True} or actual["candidate"]["control"] is not True:
        verdict = "INCONCLUSIVE"
    else:
        verdict = {True: "SCOPED_INVALID_IMAGE_BEHAVIOR_PRESERVED",
                   False: "SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION",
                   None: "INCONCLUSIVE"}[actual["candidate"]["main"]]
    return {"independent_verdict": verdict, "actual": actual}
