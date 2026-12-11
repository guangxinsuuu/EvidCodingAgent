#!/usr/bin/env python3
"""核对 GitHub 原审批，按原动作 ID 补登记已提交的业务回执。"""
import argparse
import json
from pathlib import Path
from uuid import UUID

from github_approved_phase import GitHubApprovedPhaseInstallation
from phase_action_settlement import settle_action


def main():
    """历史审批和范围由 GitHub 适配器复核，已完成结果和原许可由共用结算器处理。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--action-id", type=UUID, required=True)
    parser.add_argument("--permit-reader-dsn-file", type=Path, required=True)
    args = parser.parse_args()
    installation = GitHubApprovedPhaseInstallation(args.config.absolute(), check_resources=False)
    result = settle_action(installation, args.permit_id, args.action_id,
                           reader_dsn_file=args.permit_reader_dsn_file.absolute())
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
