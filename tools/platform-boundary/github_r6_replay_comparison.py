#!/usr/bin/env python3
"""从已关闭的 GitHub 授权重放许可重建对照。接入范围保持原 PR 和人审身份。"""
import argparse
import json
from pathlib import Path

from github_r6_guarded_replay import read_historical_github_replay
from phase_evidence import digest, read_private, require
from saas_r6_guarded_replay_readback import bind_guarded_replay
from saas_r6_plan_comparison import compare_plan


def compare_github_replay(filename):
    """原 QA 交接、只读许可、同侧试验原件全部一致后才可附上 GitHub 来源。"""
    settings = json.loads(read_private(filename, limit=16384))
    require(set(settings) == {"schema_version", "github_execution_file", "plan", "trials", "guarded_execution"} and
            settings["schema_version"] == 1 and Path(settings["github_execution_file"]).is_absolute(),
            "GITHUB_R6_REPLAY_COMPARISON_CONFIG_INVALID")
    trials, guarded = settings["trials"], settings["guarded_execution"]
    approval = read_historical_github_replay(Path(settings["github_execution_file"]), settings["plan"], guarded)
    comparison = bind_guarded_replay(compare_plan(approval, trials), approval, trials, guarded)
    authority = approval["authority"]
    result = {**comparison, "github_approval": {"source": authority["draft"]["binding"]["source"],
                                              "approval_binding_sha256": authority["approval_binding_sha256"]}}
    return {**result, "readback_sha256": digest(result)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    print(json.dumps(compare_github_replay(parser.parse_args().config)))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "GITHUB_R6_REPLAY_COMPARISON_UNAVAILABLE",
                          "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
