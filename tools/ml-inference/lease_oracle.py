#!/usr/bin/env python3
"""独立复核本机 ML B/C 租约恢复实验。消费封存观察，业务环境由另一进程执行。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/platform-boundary"))
from phase_evidence import read_private, require


def _elapsed(value):
    return type(value) in (float, int) and 0 <= value <= 3_600


def _side(row, side):
    """只接受真实两侧的同 Job 状态与健康对照。字段缺失阻止签发限定结论。"""
    require(
        row.get("side") == side
        and all(type(row.get(key)) is bool for key in ("fresh_done", "recovered_same_job", "original_entry_pending"))
        and row.get("original_job_status") in ("queued", "processing", "done", "failed")
        and _elapsed(row.get("observed_seconds_after_loss"))
        and type(row.get("queue_entries_after")) is int and row["queue_entries_after"] >= 0,
        "ML_LEASE_SIDE_RECEIPT_INVALID",
    )
    labels = row.get("fresh_labels")
    require(isinstance(labels, list) and (not row["fresh_done"] or len(labels) == 5)
            and all(isinstance(label, str) and label for label in labels), "ML_LEASE_CONTROL_SHAPE_INVALID")
    idle = row.get("pending_idle_ms")
    require((type(idle) is int and idle >= 0) if row["original_entry_pending"] else idle is None,
            "ML_LEASE_PENDING_OBSERVATION_INVALID")


def assess(plan, baseline, candidate):
    """判定限同一个已受理 Job；新请求成功用于控制 Worker 的健康前提。"""
    identities = [plan.get(key) for key in ("upstream_commit", "baseline_materialization_commit", "candidate_commit")]
    require(plan.get("authority") == "LOCAL_SYNTHETIC_RELEASE_EXPERIMENT"
            and all(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value) for value in identities)
            and identities[1] != identities[2] and
            isinstance(plan.get("model_sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", plan["model_sha256"])
            and type(plan.get("lease_ms")) is int and plan["lease_ms"] > 0
            and _elapsed(plan.get("same_job_recovery_deadline_seconds"))
            and 0 < plan["lease_ms"] / 1000 < plan["same_job_recovery_deadline_seconds"] <= 120,
            "ML_LEASE_PLAN_INVALID")
    _side(baseline, "baseline")
    _side(candidate, "candidate")
    deadline = plan["same_job_recovery_deadline_seconds"]

    def recovered(row):
        return (row["recovered_same_job"] and row["original_job_status"] == "done"
                and not row["original_entry_pending"] and row["queue_entries_after"] == 0
                and row["observed_seconds_after_loss"] <= deadline)

    controls_healthy = (baseline["fresh_done"] and candidate["fresh_done"]
                        and baseline["fresh_labels"] == candidate["fresh_labels"])
    if not controls_healthy or not recovered(baseline):
        return "INCONCLUSIVE"
    if recovered(candidate):
        return "SCOPED_RECOVERY_PRESERVED"

    overdue = (not candidate["recovered_same_job"] and candidate["original_job_status"] == "processing"
               and candidate["original_entry_pending"] and candidate["queue_entries_after"] == 1
               and candidate["pending_idle_ms"] >= plan["lease_ms"]
               and candidate["observed_seconds_after_loss"] >= deadline)
    return "SCOPED_RECOVERY_REGRESSION" if overdue else "INCONCLUSIVE"


def _verify_git_pair(directory, plan, source):
    """只从固定本机仓库读取 Git 对象；工作树和结果记录不能替换锁定源字节。"""
    repo = directory / "versions/candidate"
    require(repo.resolve() == repo and (repo / ".git").is_dir(), "ML_LEASE_VERSION_REPOSITORY_INVALID")
    env = {**{key: value for key, value in os.environ.items() if key in {"PATH", "LANG", "LC_ALL"}},
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_NO_REPLACE_OBJECTS": "1"}

    def git(*args):
        completed = subprocess.run(("git", "-C", str(repo), *args), env=env, capture_output=True, timeout=10)
        require(completed.returncode == 0, "ML_LEASE_VERSION_OBJECT_MISSING")
        return completed.stdout

    baseline, candidate = plan["baseline_materialization_commit"], plan["candidate_commit"]
    require(git("show", "-s", "--format=%P", candidate).decode().strip() == baseline, "ML_LEASE_CANDIDATE_PARENT_CHANGED")
    for row in source["source_files"]:
        contents = git("show", baseline + ":" + row["path"])
        require(len(contents) == row["size"] and hashlib.sha256(contents).hexdigest() == row["sha256"],
                "ML_LEASE_BASELINE_SOURCE_CHANGED")


def verify(directory, model_path):
    """核对输入文件本体，基线身份来自源锁。报告只是当前隔离诊断回执。"""
    artifact_root = ROOT / "artifacts/ml-inference"
    directory = directory.absolute()
    require(directory.resolve() == directory and directory.is_relative_to(artifact_root)
            and re.fullmatch(r"pair-[a-f0-9]{12}", directory.name), "ML_LEASE_RECEIPT_PATH_INVALID")
    names = ("plan.private.json", "baseline/observation.private.json", "candidate/observation.private.json")
    raw = [read_private(directory / name, limit=32768) for name in names]
    plan, baseline, candidate = map(json.loads, raw)
    require(all(isinstance(value, dict) for value in (plan, baseline, candidate)), "ML_LEASE_RECEIPT_INVALID")
    source = json.loads((ROOT / "sut/ml-inference/upstream.lock.json").read_text(encoding="utf-8"))
    require(plan.get("upstream_commit") == source["upstream_commit"], "ML_LEASE_BASELINE_SOURCE_CHANGED")
    result = assess(plan, baseline, candidate)
    _verify_git_pair(directory, plan, source)
    model_path = model_path.absolute()
    require(model_path.is_relative_to(artifact_root) and
            hashlib.sha256(read_private(model_path, limit=32 * 1024 * 1024)).hexdigest() == plan["model_sha256"],
            "ML_LEASE_MODEL_BYTES_CHANGED")
    return {"status": result, "scope": "LOCAL_ML_JOB_LEASE_RECOVERY", "experiment": directory.name,
            "baseline_commit": plan["baseline_materialization_commit"], "candidate_commit": plan["candidate_commit"],
            "model_sha256": plan["model_sha256"], "input_sha256": {
                name: hashlib.sha256(payload).hexdigest() for name, payload in zip(names, raw)},
            "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--model", type=Path, required=True)
    args = parser.parse_args()
    report = verify(args.directory, args.model)
    with os.fdopen(os.open(args.directory / "independent-recovery-qa.private.json",
                          os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
        json.dump(report, stream, indent=2)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
