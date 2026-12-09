#!/usr/bin/env python3
"""用新的实验许可独立复验已授权的第二个修复候选。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import NAMESPACE_URL, UUID, uuid5

from lease_codex_recheck import CodexC1Scope, CodexCandidateTrial, REPAIR_PATH
from lease_codex_recheck_status import completed_originals, recheck_status
from lease_followup_source import source_for_followup
from lease_lab_assets import GIT_SHA, ROOT, digest, read_private, require, within_assets
from lease_lab_environment import source_bytes
from registered_lease_trial import SIDES

REVIEW_CUSTODY = ROOT / "apps/review-workbench/dist/repair-follow-up-custody.js"


def verify_custody(path, subject_digest):
    """TS 只读适配器核对工作台账本原尝试。Python 验收不用源库写权限。"""
    proc = subprocess.run(("node", str(REVIEW_CUSTODY), str(path)), cwd=ROOT,
                          env={key: value for key, value in os.environ.items() if key in {"PATH", "LANG", "LC_ALL"}},
                          capture_output=True, timeout=10, check=False)
    require(proc.returncode == 0 and len(proc.stdout) < 4096, "ML_FOLLOWUP_CUSTODY_UNVERIFIED")
    require(json.loads(proc.stdout) == {"status": "REPAIR_FOLLOWUP_CUSTODY_VERIFIED",
                                        "subject_digest": subject_digest, "release_authorized": False},
            "ML_FOLLOWUP_CUSTODY_UNVERIFIED")


class CodexFollowUpScope(CodexC1Scope):
    """绑定 B / C1 / C2，同时保留 C0 Finding 及真实 C1 反例的来源。"""

    def __init__(self, path):
        self.path = within_assets(path)
        require(self.path.name == "recheck-input.private.json", "ML_FOLLOWUP_TICKET_REQUIRED")
        self.ticket = json.loads(read_private(self.path, limit=65_536))
        require(isinstance(self.ticket, dict) and set(self.ticket) == {
            "classification", "subject", "subject_digest", "verified_git_repository",
            "original_phase_file", "original_permit_id", "workbench_dsn_file", "prior_recheck_ticket_file", "prior_recheck_permit_id",
        } and self.ticket["classification"] == "LOCAL_LIVE_CODEX_CALIBRATION_FOLLOW_UP", "ML_FOLLOWUP_TICKET_INVALID")
        self.subject, self.subject_digest = self.ticket["subject"], self.ticket["subject_digest"]
        require(self.subject["schema_version"] == 2 and self.subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and
                self.subject["provider_mode"] == "live" and digest(self.subject) == self.subject_digest and
                self.subject["current_candidate_coverage"] == [] and
                all(self.subject[field] is False for field in ("execution_authorized", "final_eligible", "release_authorized")),
                "ML_FOLLOWUP_SUBJECT_INVALID")
        # 第二次修复只能从第一份受信复验票继续。第一份的原生执行器按旧字节重验。
        self.previous = CodexC1Scope(self.ticket["prior_recheck_ticket_file"])
        prior_permit = UUID(self.ticket["prior_recheck_permit_id"])
        prior = source_for_followup(self.previous, prior_permit)
        links = self.subject["prior_recheck"]
        get_hash = re.compile(r"[a-f0-9]{64}")
        require(set(links) == {"review_bundle_digest", "follow_up_brief_digest", "evidence_digest", "subject_digest",
                               "permit_id", "experiment_run_id", "previous_repair_input"} and
                all(get_hash.fullmatch(links[field]) for field in ("review_bundle_digest", "follow_up_brief_digest")) and
                all(links[field] == prior[field] for field in ("evidence_digest", "subject_digest", "permit_id", "experiment_run_id")) and
                links["previous_repair_input"] == self.previous.repair_input and
                self.ticket["original_phase_file"] == self.previous.ticket["original_phase_file"] and
                self.ticket["original_permit_id"] == self.previous.ticket["original_permit_id"],
                "ML_FOLLOWUP_PREVIOUS_RESULT_CHANGED")
        original_review = UUID(self.previous.subject["original_review_run_id"])
        expected_review = uuid5(UUID("a2179fb1-b9c9-49d9-a218-7e99a20bf503"),
                                f"repair-recheck-review/v1/{original_review}/{prior_permit}")
        source = self.subject["source"]
        self.baseline, self.repair_input, self.candidate = (source[key] for key in ("comparison_baseline", "repair_input", "candidate"))
        self.retained = self.subject["retained_obligation"]
        require(self.subject["original_review_run_id"] == str(expected_review) and
                self.baseline == self.previous.baseline and self.repair_input == self.previous.candidate and
                set(self.candidate) == {"commit", "tree"} and all(GIT_SHA.fullmatch(value) for value in self.candidate.values()) and
                self.candidate["commit"] not in {self.baseline["commit"], self.repair_input["commit"], self.previous.repair_input["commit"]} and
                self.retained == self.previous.retained and self.subject["project"] == self.previous.subject["project"] and
                source["changed_paths"] == [REPAIR_PATH], "ML_FOLLOWUP_CANDIDATE_BINDING_INVALID")
        self.repo = within_assets(self.ticket["verified_git_repository"])
        self.original_config, self.oracle = self.previous.original_config, self.previous.oracle
        self.qa_actor = self.previous.qa_actor
        verify_custody(self.path, self.subject_digest)
        self.run_id = uuid5(NAMESPACE_URL, "egap.invalid/local-ml-codex-followup/1/" + self.subject_digest)
        self.scope = "ml-" + self.run_id.hex
        self.folder = self.path.parent / "independent-lease-followup"
        self.check_current_source()
        self.bases, self.bytes = {}, {}
        for side, identity in zip(SIDES, (self.baseline, self.candidate), strict=True):
            files = source_bytes(self.repo, identity["commit"])
            self.bytes[side] = files
            self.bases[side] = {**self.previous.bases[side], **identity,
                                "source_hashes": {name: sha256(raw).hexdigest() for name, raw in files.items()},
                                "experiment_id": self.scope + "-" + side[0]}
        previous_binding = self.previous.binding
        self.binding = {**previous_binding, "run_id": str(self.run_id), "plan_binding_digest": self.subject_digest,
                        "execution_config_digest": digest(self.ticket),
                        "executor_digest": digest([previous_binding["executor_digest"], sha256(Path(__file__).read_bytes()).hexdigest(),
                                                   sha256(REVIEW_CUSTODY.read_bytes()).hexdigest(),
                                                   sha256(Path(__file__).with_name("lease_followup_source.py").read_bytes()).hexdigest()]),
                        **{side: {"experiment_id": basis["experiment_id"], "candidate_sha": basis["commit"],
                                  "deployment_binding_digest": digest(basis), "model_call_cap": 2}
                           for side, basis in self.bases.items()}}
        self.historical_read_binding = None

    def check_current_source(self):
        """派发前仍要求两个修复输入保持各自封存的票据和 Git 父提交。"""
        self.previous.check_current_source()
        super().check_current_source()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("admit", "check", "close"):
        commands.add_parser(name)
    commands.add_parser("run").add_argument("--side", choices=SIDES, required=True)
    for name in ("status", "results"):
        commands.add_parser(name).add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    scope = CodexFollowUpScope(args.ticket)
    if args.action == "status":
        result = recheck_status(scope, args.permit_id)
    elif args.action == "results":
        result = completed_originals(scope, args.permit_id)
    else:
        trial = CodexCandidateTrial(scope)
        if args.action == "admit":
            permit = trial.admit()
            result = {"status": permit["status"], "run_id": str(scope.run_id), "permit_id": str(permit["id"]),
                      "binding_digest": permit["binding_digest"]}
        elif args.action == "run":
            result = trial.run_side(args.side)
        elif args.action == "check":
            result = trial.verify(scope.qa_actor)
        else:
            result = trial.close_completed()
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error) if re.fullmatch(r"ML_[A-Z_0-9]+", str(error)) else "ML_FOLLOWUP_RECHECK_UNAVAILABLE"
        print(json.dumps({"status": "FOLLOWUP_RECHECK_NOT_COMPLETED", "code": code}), file=sys.stderr)
        raise SystemExit(1) from None
