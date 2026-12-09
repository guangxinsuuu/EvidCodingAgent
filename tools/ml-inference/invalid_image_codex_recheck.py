#!/usr/bin/env python3
"""已授权并封存的坏图片修复 → 新许可 → 独立 B/C1 复验与原件对账。"""
from __future__ import annotations

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from uuid import NAMESPACE_URL, UUID, uuid5

from invalid_image_result_handoff import RESULT_PROFILE, result_handoff
from lease_lab_assets import ARTIFACTS, GIT_SHA, ROOT, digest, docker, git_bytes, read_private, require, within_assets
from lease_lab_environment import LABEL, source_bytes
from lease_result_handoff import read_completed_operations
from registered_invalid_image_trial import RegisteredInvalidImageTrial, SIDES, load_config

ACTOR = "lab:codex-invalid-image-recheck"
REPAIR_PATH = "src/inference_service/worker/main.py"
CUSTODY = ROOT / "apps/review-workbench/dist/repair-invalid-image-custody.js"


class InvalidImageRecheck(RegisteredInvalidImageTrial):
    """重放原实验的坏图、正常对照与 QA，重新登记 C1 的环境和两个 Job 的原件。

    工作台批准只允许生成 C1。原 Run 的验收规则可用于确定复验内容，许可、观测
    与覆盖仍按本次新身份计算。初始化可以只读重建，模型不接受验收角色或凭据。
    """

    def __init__(self, ticket_path, *, read_only=False):
        self.ticket_path = within_assets(ticket_path)
        require(self.ticket_path.name == "recheck-input.private.json", "ML_INVALID_RECHECK_TICKET_INVALID")
        self.ticket_bytes = read_private(self.ticket_path, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        require(set(ticket) == {"classification", "subject", "subject_digest", "verified_git_repository",
                                "original_phase_file", "original_permit_id", "workbench_dsn_file"} and
                ticket["classification"] == "LOCAL_LIVE_CODEX_INVALID_IMAGE_RECHECK", "ML_INVALID_RECHECK_TICKET_INVALID")
        subject = ticket["subject"]
        self.subject_digest = ticket["subject_digest"]
        require(self.subject_digest == digest(subject) and subject["schema_version"] == 1 and
                subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and subject["provider_mode"] == "live" and
                subject["current_candidate_coverage"] == [] and
                all(subject.get(flag) is False for flag in ("execution_authorized", "final_eligible", "release_authorized")),
                "ML_INVALID_RECHECK_SUBJECT_INVALID")
        source = subject["source"]
        self.baseline, self.repair_input, self.candidate = (source[key] for key in ("comparison_baseline", "repair_input", "candidate"))
        identities = (self.baseline, self.repair_input, self.candidate)
        require(all(set(identity) == {"commit", "tree"} and all(GIT_SHA.fullmatch(value) for value in identity.values())
                    for identity in identities) and len({identity["commit"] for identity in identities}) == 3 and
                source["changed_paths"] == [REPAIR_PATH] and
                source["source_tree_matches_baseline"] is (self.baseline["tree"] == self.candidate["tree"]),
                "ML_INVALID_RECHECK_SOURCE_INVALID")
        self.repo = within_assets(ticket["verified_git_repository"])
        require(self.repo.parent.parent == self.ticket_path.parent / "independent-input",
                "ML_INVALID_RECHECK_GIT_DIRECTORY_INVALID")
        self._assert_source()
        custody = subprocess.run(("node", str(CUSTODY), str(self.ticket_path)), cwd=ROOT,
                                 capture_output=True, timeout=15, check=False)
        require(custody.returncode == 0 and json.loads(custody.stdout) == {
            "status": "REPAIR_INVALID_IMAGE_CUSTODY_VERIFIED", "subject_digest": self.subject_digest,
            "release_authorized": False}, "ML_INVALID_RECHECK_CUSTODY_UNVERIFIED")

        config = load_config(ticket["original_phase_file"])
        self.original_permit = UUID(ticket["original_permit_id"])
        origin = result_handoff(config, self.original_permit)
        evidence, self.retained = origin["evidence"], subject["retained_obligation"]
        plan = evidence["plan"]
        require(origin["execution_permission_current_status"] == "REVOKED" and
                self.retained["source_result_protocol"] == RESULT_PROFILE and
                self.retained["original_evidence_digest"] == origin["evidence_digest"] and
                self.retained["original_plan_binding_digest"] == evidence["plan_binding_digest"] and
                self.retained["acceptance_assertion"] == plan["normative_assertion"] and
                self.retained["requirement_ref"] == plan["requirement_ref"] == "ML.INVALID_IMAGE" and
                self.retained["obligation_ref"] == plan["obligation_ref"] and
                all(self.retained[key] == plan[key] for key in ("observation_field", "expected_value", "main_case", "control_case")) and
                evidence["comparison"]["independent_verdict"] == "SCOPED_INVALID_IMAGE_BEHAVIOR_REGRESSION" and
                config["baseline_sha"] == self.baseline["commit"] and config["candidate_sha"] == self.repair_input["commit"],
                "ML_INVALID_RECHECK_ORIGIN_CHANGED")
        self.original = RegisteredInvalidImageTrial(config, read_only=read_only)
        self.run_id = str(uuid5(NAMESPACE_URL, "egap.invalid/local-invalid-image-codex-recheck/1/" + self.subject_digest))
        self.scope = "mir-" + UUID(self.run_id).hex
        self.folder = ARTIFACTS / "registered-invalid-image-rechecks" / self.scope
        self.config = {**config, "run_id": self.run_id, "actor_ref": ACTOR, "candidate_sha": self.candidate["commit"],
                       "git_repository": str(self.repo), "plan_binding_digest": self.subject_digest, "ttl_seconds": 900}
        self.fixture, self.model, self.qa_actor = self.original.fixture, self.original.model, self.original.qa_actor
        require(self.qa_actor != ACTOR, "ML_INVALID_RECHECK_QA_ACTOR_INVALID")
        if not read_only:
            self.store = self.original.store
        self.bytes, self.bases = {}, {}
        for side, identity in zip(SIDES, (self.baseline, self.candidate), strict=True):
            files = self.bytes[side] = source_bytes(self.repo, identity["commit"])
            self.bases[side] = {**self.original.bases[side], **identity, "experiment_id": self.scope + "-" + side[0],
                                "source_hashes": {name: sha256(raw).hexdigest() for name, raw in files.items()}}
        before = self.original.binding
        self.binding = {"run_id": self.run_id, "plan_binding_digest": self.subject_digest,
                        "qa_profile": before["qa_profile"], "qa_binding_digest": before["qa_binding_digest"],
                        "executor_digest": digest([before["executor_digest"], sha256(Path(__file__).read_bytes()).hexdigest(),
                                                   sha256(CUSTODY.read_bytes()).hexdigest()]),
                        "execution_config_digest": digest(self.config),
                        **{side: {"experiment_id": basis["experiment_id"], "candidate_sha": basis["commit"],
                                  "deployment_binding_digest": digest(basis), "model_call_cap": 2}
                           for side, basis in self.bases.items()}}

    def _assert_source(self):
        """同一对象库中重核 C0→C1 的直接父子关系和唯一授权文件。"""
        require(read_private(self.ticket_path, limit=65536) == self.ticket_bytes and
                git_bytes(self.repo, "rev-list", "--parents", "-n", "1", "HEAD").decode().split() ==
                [self.candidate["commit"], self.repair_input["commit"]] and
                all(git_bytes(self.repo, "rev-parse", identity["commit"] + "^{tree}").decode().strip() == identity["tree"]
                    for identity in (self.baseline, self.repair_input, self.candidate)), "ML_INVALID_RECHECK_GIT_CHANGED")
        actual = git_bytes(self.repo, "diff-tree", "--no-commit-id", "--no-renames", "--name-status", "-r",
                           self.repair_input["commit"], self.candidate["commit"]).decode().splitlines()
        require(actual == ["M\t" + REPAIR_PATH], "ML_INVALID_RECHECK_OUTSIDE_REPAIR_SCOPE")

    def fresh_plan(self):
        """继承准入与出站调用都经过这里。ticket 与原已消费计划发生漂移即停止。"""
        self._assert_source()
        require(self.original.fresh_plan()["binding_digest"] == self.retained["original_plan_binding_digest"],
                "ML_INVALID_RECHECK_PLAN_CHANGED")

    def completed(self, permit_id, *, close=False):
        """从新许可回读 C1 的已结算原件。运行状态和业务 verdict 分别管理。"""
        self.fresh_plan()
        snapshot = read_completed_operations(self.config["permit_dsn_file"], permit_id)
        permit = snapshot["permit"]
        require(permit["binding"] == self.binding and permit["binding_digest"] == digest(self.binding) and
                permit["actor_ref"] == ACTOR and permit["status"] in ({"ACTIVE", "REVOKED"} if close else {"REVOKED"}) and
                all(action["status"] == "COMPLETED" for action in snapshot["actions"]), "ML_INVALID_RECHECK_INCOMPLETE")
        checked = self.settlement("audit", self.qa_actor, permit_id=permit_id)
        selector = "label=" + LABEL + "=" + str(permit_id)
        require(not docker("ps", "-aq", "--filter", selector).strip() and
                not docker("network", "ls", "-q", "--filter", selector).strip(), "ML_INVALID_RECHECK_CLEANUP_PENDING")
        if close and permit["status"] == "ACTIVE":
            self.store.revoke(permit_id, actor_ref=ACTOR)
        return {"status": "ML_INVALID_IMAGE_RECHECK_CLOSED", "subject_digest": self.subject_digest,
                "candidate": self.candidate, "repair_input": self.repair_input, "baseline": self.baseline,
                "original_permit_id": str(self.original_permit), "remaining_resources": 0,
                "actions": Counter(action["status"] for action in snapshot["actions"]),
                "result": checked, "evidence_digest": digest(checked), "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    steps = parser.add_subparsers(dest="command", required=True)
    for name in ("admit", "status", "close"):
        steps.add_parser(name)
    steps.add_parser("run").add_argument("--side", choices=SIDES, required=True)
    steps.add_parser("verify").add_argument("--actor-ref", required=True)
    steps.add_parser("audit").add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    trial = InvalidImageRecheck(args.ticket, read_only=args.command == "audit")
    if args.command == "audit":
        result = trial.completed(args.permit_id)
    elif args.command == "run":
        result = trial.run_side(args.side)
    elif args.command == "verify":
        trial.fresh_plan()
        result = trial.settlement("verify", args.actor_ref)
    else:
        permit = trial.admit() if args.command == "admit" else trial.permit()
        result = trial.completed(permit["id"], close=True) if args.command == "close" else {
            "status": permit["status"], "permit_id": str(permit["id"]), "run_id": trial.run_id,
            "actions": Counter(row["status"] for row in trial.store.snapshot(permit["id"])["actions"])}
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", str(error))
        print(json.dumps({"status": "ML_INVALID_IMAGE_RECHECK_BLOCKED",
                          "code": code if re.fullmatch(r"[A-Z_0-9]{1,100}", code) else type(error).__name__}))
        raise SystemExit(2) from None
