#!/usr/bin/env python3
"""供 ProofGateAgent 内部调用的只读端口，直接回传原 QA 复核结果。"""
import argparse
from pathlib import Path
import sys
from uuid import UUID

from execution_permits import require
from github_approved_phase import GitHubApprovedPhaseInstallation
from phase_evidence import EvidenceError, canonical


def main():
    """固定操作员配置 → 原许可与 QA 回执 → 受限管道。工作目录内的结果副本不作为输入。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--permit-reader-dsn-file", type=Path, required=True)
    parser.add_argument("--admission-witness", action="store_true")
    args = parser.parse_args()
    installation = GitHubApprovedPhaseInstallation(args.config.absolute(), check_resources=False,
                                                     permit_reader_dsn_file=args.permit_reader_dsn_file.absolute())
    original = installation.originals(args.permit_id)
    if args.admission_witness:
        from github_phase_result_witness import admission_witness

        # 某些失败的原件不足以区分 R6 与环境异常。保留配对结果，只有完整见证才能进入受理专项审查。
        try:
            witness = admission_witness(original, installation.result_phase)
        except EvidenceError as error:
            if not error.code.startswith("REEVALUATION_ADMISSION_"):
                raise
            witness = None
        original["admission_witness"] = witness
    # 输出进入 App 的私有子进程管道。App 核对当前 PR 后才投影可见字段。
    body = canonical(original)
    require(len(body) < 524288, "GITHUB_NATIVE_PHASE_READBACK_TOO_LARGE")
    sys.stdout.buffer.write(body + b"\n")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, TypeError, KeyError):
        # 私有连接串和原件位置留在操作环境，跨进程只交付稳定的失败状态。
        raise SystemExit(2) from None
