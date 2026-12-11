#!/usr/bin/env python3
"""本机只读回流。用当前 C1 许可、Git 封存及独立 QA 重建 R6 原件。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
from uuid import UUID

from phase_evidence import canonical, digest, read_private, require
from saas_r6_recheck_diagnostic import execution_status
from saas_r6_repair_recheck import SCOPE_PATH, SIDES


FIELDS = {"schema_version", "recheck_config_file", "permit_reader_dsn_file", "original_permit_reader_dsn_file"}
AUTHORITY = "ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_SAAS_R6_RECHECK"
DIAGNOSTIC_AUTHORITY = "ORIGINAL_EXECUTION_LEDGER_FROM_LOCAL_CODEX_SAAS_R6_RECHECK"


def bounded_diff(repo, before, candidate):
    """只读受信封存库的获准路径。禁用工作树属性指定的外部差异工具。"""
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_NO_REPLACE_OBJECTS": "1"}
    proc = subprocess.run(("git", "-C", repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                           before, candidate, "--", SCOPE_PATH), capture_output=True, timeout=10, env=env, check=False)
    require(proc.returncode == 0 and len(proc.stdout) <= 16384 and b"\0" not in proc.stdout,
            "SAAS_R6_RECHECK_DIFF_UNAVAILABLE")
    return proc.stdout.decode("utf-8")


def review_subject(subject, repo):
    """两个只读出口共享三版本身份及实际 Git 差异，输出无执行权限的审查范围。"""
    origin = subject["source"]
    baseline, prior, current = (origin[key] for key in ("comparison_baseline", "repair_input", "candidate"))
    deltas = {label: bounded_diff(repo, chosen["commit"], current["commit"])
              for label, chosen in (("baseline", baseline), ("repair_input", prior))}
    require(deltas["repair_input"], "SAAS_R6_RECHECK_REPAIR_DIFF_REQUIRED")
    return {"recheck_subject_digest": digest(subject), "comparison_baseline": baseline,
            "repair_input": prior, "candidate": current, "original_obligation": subject["retained_obligation"],
            "file": SCOPE_PATH, "deltas": deltas, "current_candidate_coverage": [],
            "business_execution_authorized": False, "final_eligible": False, "release_authorized": False}


def project_originals(result, subject, repo):
    """把正式原件压成复验所需字段。工作台可据 QA 摘要追到原检查回执。"""
    baseline, current = (subject["source"][key] for key in ("comparison_baseline", "candidate"))
    require(result["candidate_sha"] == current["commit"] and result["subject_digest"] == digest(subject) and
            result["requirement_ref"] == "R6" and result["release_authorized"] is False and result["final_eligible"] is False,
            "SAAS_R6_RECHECK_ORIGINAL_SCOPE_MISMATCH")
    qa = {}
    for side in SIDES:
        expected = baseline if side == "baseline" else current
        row, follow_up = result["sides"][side], result["independent_qa"][side]
        receipt = row["qa_receipt"]
        require(row["candidate_sha"] == expected["commit"] and row["run_id"] == result["run_id"] and
                row["permit_id"] == result["permit_id"] and row["side"] == side and
                follow_up["original_ref"] == "qa:" + receipt["attempt_id"] and
                follow_up["output_sha256"] == receipt["output_sha256"], "SAAS_R6_RECHECK_ORIGINAL_QA_CHANGED")
        qa[side] = {"action_id": row["qa_action_id"], "original_ref": follow_up["original_ref"],
                    "output_sha256": receipt["output_sha256"], "candidate_sha": expected["commit"],
                    "scoped_result": row["scoped_result"], "observation": row["plan_observations"],
                    "failed_checks": follow_up["failed_checks"], "incomplete_cases": follow_up["incomplete_cases"]}
    return {**review_subject(subject, repo), "schema_version": 2, "kind": "SAAS_R6_RECHECK_OBSERVATIONS", "authority": AUTHORITY,
            "run_id": result["run_id"], "permit_id": result["permit_id"], "verdict": result["verdict"], "independent_qa": qa}


def read_originals(filename, permit_id, *, diagnostic=False):
    """受信配置指定原反例和本次复验的读取身份，分别重验两个许可。"""
    # 后续准入也复用本模块的 QA 摘要。先定义原件投影，再装入两个执行协议的选择器。
    from saas_r6_followup_recheck import open_r6_recheck

    config = json.loads(read_private(filename, limit=16384))
    require(isinstance(config, dict) and set(config) == FIELDS and config["schema_version"] == 1 and
            all(isinstance(config[key], str) and Path(config[key]).is_absolute() for key in FIELDS - {"schema_version"}),
            "SAAS_R6_RECHECK_RESULT_CONFIG_INVALID")
    trial = open_r6_recheck(Path(config["recheck_config_file"]), check_resources=False,
                           permit_reader_dsn_file=Path(config["permit_reader_dsn_file"]),
                           original_permit_reader_dsn_file=Path(config["original_permit_reader_dsn_file"]))
    repo = json.loads(trial.ticket_bytes)["verified_git_repository"]
    if diagnostic:
        execution = execution_status(trial, permit_id)
        evidence = {**review_subject(trial.subject, repo), "schema_version": 2, "kind": "SAAS_R6_RECHECK_DIAGNOSTIC",
                    "authority": DIAGNOSTIC_AUTHORITY, "run_id": trial.run_id, "permit_id": str(permit_id), "execution": execution}
    else:
        evidence = project_originals(trial.read_original_results(permit_id), trial.subject, repo)
    # TS 对本次返回的原始规范字节校验 SHA。两种语言不各自重排键或格式化数字。
    encoded = canonical(evidence)
    return {"status": "LOCAL_RECHECK_DIAGNOSTIC_ORIGINALS_READY" if diagnostic else "LOCAL_RECHECK_RESULT_ORIGINALS_READY",
            "evidence_json": encoded.decode(),
            "evidence_digest": sha256(encoded).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--diagnostic", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(read_originals(args.config, args.permit_id, diagnostic=args.diagnostic), allow_nan=False))
    except Exception as error:
        print(json.dumps({"status": "SAAS_R6_RECHECK_ORIGINALS_UNAVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
