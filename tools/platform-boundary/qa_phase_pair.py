#!/usr/bin/env python3
"""本机 B/C 配对实验入口。使用已审核计划或已封存的客服 C1，沿原许可续跑。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from uuid import UUID

from execution_permits import QA_READINESS, require
from github_r6_followup_recheck import GitHubR6FollowUpRecheck
from github_r6_repair_recheck import GitHubR6RepairRecheck
from native_platform_diagnosis import diagnose_native_platform
from phase_action_settlement import settle_action
from phase_review import SIDES
from qa_approved_phase import ApprovedPhaseInstallation
from saas_r6_followup_recheck import open_r6_recheck
from saas_transition_witness import read_paired_originals


def output(stage, permit_id, side=None):
    """在下一次副作用之前输出恢复身份，stdout 留给最终机器回执。"""
    print(json.dumps({"stage": stage, "permit_id": str(permit_id) if permit_id else None, **({"side": side} if side else {})}),
          file=sys.stderr, flush=True)


def assert_native_targets(controller, sides):
    """只预检下一步实际使用的平台，历史原件回读允许业务容器已下线。"""
    targets = {(controller.phase[side]["platform_repo"], controller.phase[side]["platform_project"]) for side in sides}
    for repo, project in sorted(targets):
        observed = diagnose_native_platform(Path(repo), project)
        if observed["status"] != "PLATFORM_BINDING_OBSERVED":
            print(json.dumps(observed), file=sys.stderr, flush=True)
        require(observed["status"] == "PLATFORM_BINDING_OBSERVED", "PAIR_NATIVE_PLATFORM_NOT_QUALIFIED")


def run_approved_pair(controller, permit_id=None, *, preflight=assert_native_targets, progress=output, readback=None):
    """准入 → 每侧运行与独立 QA → 重建原件 → 关闭本次实验许可。

    调用者只传控制器和原许可。Controller 在每个真实请求前复核来源和权限。已有 QA
    动作时直接调用同一动作的检查入口。它自己负责恢复原 Checker，遇到 UNKNOWN 不重发。
    """
    progress("VERIFY_ADMISSION", permit_id)
    if permit_id is None:
        preflight(controller, SIDES)
        permit_id = UUID(controller.admit()["permit_id"])
    progress("PERMIT_BOUND", permit_id)
    bound = controller.permit(permit_id)
    profile = bound["binding"].get("qa_profile", "saas-phase-v1")
    require(profile == "saas-phase-v1", "PAIR_QA_PROFILE_UNSUPPORTED")
    required = QA_READINESS[profile]

    def side_actions(side):
        # QA 和业务原动作共用一个许可。只按该侧固定实验身份读快照，不构造新的操作键。
        snapshot = controller.store.snapshot(permit_id)
        experiment = bound["binding"][side]["experiment_id"]
        return snapshot["permit"], {row["operation_key"]: row for row in snapshot["actions"] if row["experiment_id"] == experiment}

    for side in SIDES:
        permit, actions = side_actions(side)
        qa = actions.get("verify.qa")
        if qa and qa["status"] == "COMPLETED":
            continue  # 最后的 results 仍重验原 QA 输入、输出、范围和完成回执。
        if not qa and not all(actions.get(key, {}).get("status") == "COMPLETED" for key in required):
            require(permit["status"] == "ACTIVE", "PAIR_EXECUTION_REVOKED_WITH_INCOMPLETE_SIDE")
            progress("RUN_OR_RESUME_ORIGINAL_SIDE", permit_id, side)
            preflight(controller, (side,))
            controller.run(permit_id, side)
        progress("CHECK_OR_RECONCILE_ORIGINAL_QA", permit_id, side)
        controller.check(permit_id, side)

    progress("REVALIDATE_PAIRED_ORIGINALS", permit_id)
    receipt = (readback or controller.results)(permit_id)
    # 捕获原件后关闭新派发。若客户端未收到本次答复，重放只读取已完成的独立结果。
    if controller.permit(permit_id)["status"] != "REVOKED":
        progress("CLOSE_EXECUTION_PERMISSION", permit_id)
        controller.store.revoke(permit_id, actor_ref=controller.phase["actor_ref"])
    return {"status": "PAIRED_QA_ORIGINALS_READY", "permit_id": str(permit_id), "result": receipt,
            "execution_permission_now": "REVOKED", "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("run", "read", "settle-original"))
    parser.add_argument("--kind", choices=("qa-approved", "saas-r6-recheck", "github-r6-recheck", "github-r6-followup"), required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--action-id", type=UUID)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    parser.add_argument("--original-permit-reader-dsn-file", type=Path)
    args = parser.parse_args()
    reading, settling, recheck = args.action == "read", args.action == "settle-original", args.kind == "saas-r6-recheck"
    require(bool(args.action_id) == settling and (not (reading or settling) or args.permit_id is not None) and
            bool(args.permit_reader_dsn_file) == reading and
            bool(args.original_permit_reader_dsn_file) == (reading and recheck), "PAIR_COMMAND_SCOPE_INVALID")
    settings = {"check_resources": not reading and args.permit_id is None,
                "permit_reader_dsn_file": args.permit_reader_dsn_file}
    if args.kind in {"github-r6-recheck", "github-r6-followup"}:
        # GitHub 原许可的只读身份由安装文件固定。新许可沿用原配对入口的续跑与关闭语义。
        controller_type = GitHubR6FollowUpRecheck if args.kind == "github-r6-followup" else GitHubR6RepairRecheck
        controller = controller_type(args.config.absolute(), **settings)
        if settling:
            result = settle_action(controller, args.permit_id, args.action_id)
        else:
            result = controller.results(args.permit_id) if reading else run_approved_pair(controller, args.permit_id)
    elif settling:
        controller_type = open_r6_recheck if recheck else ApprovedPhaseInstallation
        controller = controller_type(args.config.absolute(), check_resources=False)
        result = settle_action(controller, args.permit_id, args.action_id)
    elif recheck:
        controller = open_r6_recheck(args.config.absolute(), **settings,
                                     original_permit_reader_dsn_file=args.original_permit_reader_dsn_file)
        result = controller.results(args.permit_id) if reading else run_approved_pair(controller, args.permit_id)
    else:
        def readback(permit_id):
            # 已结算原件可读已登记的历史构建。run/check 仍使用当前执行器的严格前置检查。
            return read_paired_originals(args.config, permit_id, permit_reader_dsn_file=args.permit_reader_dsn_file)[0]

        if reading:
            result = readback(args.permit_id)
        else:
            controller = ApprovedPhaseInstallation(args.config.absolute(), **settings)
            result = run_approved_pair(controller, args.permit_id, readback=readback)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    if settling and result["status"] != "ORIGINAL_PHASE_ACTION_SETTLED":
        raise SystemExit(2)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", type(error).__name__)
        print(json.dumps({"status": "PAIRED_QA_INCOMPLETE", "error_code": code if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_]+", code)
                          else "PAIR_OPERATION_FAILED", "final_eligible": False, "release_authorized": False}))
        raise SystemExit(2) from None
