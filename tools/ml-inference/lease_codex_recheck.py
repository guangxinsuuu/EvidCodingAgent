#!/usr/bin/env python3
"""本机 Codex C1 → 单独实验许可 → 两侧隔离执行 → 独立 QA 原件。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from uuid import NAMESPACE_URL, UUID, uuid5

from lease_lab_assets import (GIT_SHA, digest, docker, git_bytes, private_create, read_private,
                              require, upstream_lock, within_assets)
from lease_lab_environment import LABEL, source_bytes
from lease_lab_qa import compare, side_evidence
from lease_result_handoff import completed_qa, read_completed_operations, result_handoff
from lease_settlement_witness import POLICY_FILE, phase_review_source
from registered_lease_trial import RegisteredLeaseTrial, SIDES, SUBNETS, load_config

TICKET_CLASSIFICATION = "LOCAL_LIVE_CODEX_CALIBRATION"
ACTOR = "lab:codex-c1-recheck"
AUTHORITY = "ORIGINAL_COMPLETIONS_FROM_LOCAL_CODEX_REPAIR_CALIBRATION"
REPAIR_PATH = "src/inference_service/worker/queue.py"
# 既有 C1 许可按原执行器文件摘要封存。升级后允许只读核对该版本，绝不让旧许可派发。
LEGACY_RECHECK_EXECUTOR = "5614403ce878c152277a015103b9fc1f0329fd0fb420babb5ba35631e72e1dbd"


class CodexC1Scope:
    """读取可信收集器导出的复验事实。原模型或修复许可不能代替新 B/C 实验许可。"""

    def __init__(self, path):
        self.path = within_assets(path)
        require(self.path.name == "recheck-input.private.json", "ML_CODEX_RECHECK_TICKET_INVALID")
        self.ticket = json.loads(read_private(self.path, limit=65536))
        require(isinstance(self.ticket, dict) and set(self.ticket) == {
            "classification", "subject", "subject_digest", "verified_git_repository",
            "original_phase_file", "original_permit_id",
        } and self.ticket["classification"] == TICKET_CLASSIFICATION, "ML_CODEX_RECHECK_TICKET_INVALID")
        self.subject = self.ticket["subject"]
        self.subject_digest = self.ticket["subject_digest"]
        require(self.subject["schema_version"] == 1 and self.subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and
                self.subject["provider_mode"] == "live" and digest(self.subject) == self.subject_digest and
                self.subject["current_candidate_coverage"] == [] and
                all(self.subject[field] is False for field in ("execution_authorized", "final_eligible", "release_authorized")),
                "ML_CODEX_RECHECK_SUBJECT_INVALID")
        source = self.subject["source"]
        self.baseline, self.repair_input, self.candidate = (source[field] for field in ("comparison_baseline", "repair_input", "candidate"))
        require(all(set(identity) == {"commit", "tree"} and GIT_SHA.fullmatch(identity["commit"]) and GIT_SHA.fullmatch(identity["tree"])
                    for identity in (self.baseline, self.repair_input, self.candidate)) and
                len({self.baseline["commit"], self.repair_input["commit"], self.candidate["commit"]}) == 3 and
                source["changed_paths"] == [REPAIR_PATH], "ML_CODEX_RECHECK_SOURCE_INVALID")
        self.repo = within_assets(self.ticket["verified_git_repository"])
        self.original_config = load_config(Path(self.ticket["original_phase_file"]))
        self.original_permit = UUID(self.ticket["original_permit_id"])
        original = result_handoff(self.original_config, self.original_permit)
        self.retained = self.subject["retained_obligation"]
        protocol = self.retained.get("source_result_protocol", "ml-lease-v1")
        self.settlement = protocol == "ml-lease-settlement-v1"
        require(protocol in {"ml-lease-v1", "ml-lease-settlement-v1"}, "ML_CODEX_RECHECK_ORIGIN_PROTOCOL_INVALID")
        self.origin = phase_review_source(original) if self.settlement else original
        previous = self.origin["evidence"]
        witness = previous.get("settlement_review")
        qualifies = self.retained.get("settlement_witness_digest") == witness["witness_digest"] if self.settlement else \
            previous["comparison"]["independent_verdict"] == "SCOPED_RECOVERY_REGRESSION" and \
            self.retained.get("settlement_witness_digest") is None
        plan = previous["plan"]
        require(qualifies and
                self.retained["original_evidence_digest"] == self.origin["evidence_digest"] and
                self.retained["original_plan_binding_digest"] == previous["plan_binding_digest"] and
                self.retained["requirement_ref"] == plan["requirement_ref"] == "ML.JOB_RECOVERY" and
                self.retained["acceptance_assertion"] == plan["normative_assertion"] and
                all(self.retained[key] == plan[key] for key in ("observation_field", "expected_value", "main_case", "control_case")) and
                self.original_config["baseline_sha"] == self.baseline["commit"] and
                self.original_config["candidate_sha"] == self.repair_input["commit"], "ML_CODEX_RECHECK_ORIGIN_CHANGED")
        self.qa_actor = previous["qa_follow_up"]["baseline"]["reviewer_ref"]
        require(previous["qa_follow_up"]["candidate"]["reviewer_ref"] == self.qa_actor != ACTOR,
                "ML_CODEX_RECHECK_QA_ACTOR_INVALID")
        self.run_id = uuid5(NAMESPACE_URL, "egap.invalid/local-ml-codex-recheck/1/" + self.subject_digest)
        self.scope = "ml-" + self.run_id.hex
        self.folder = self.path.parent / "independent-lease-recheck"
        self.oracle = previous["comparison"]["oracle_basis"]
        old = read_completed_operations(self.original_config["permit_dsn_file"], self.original_permit)["permit"]["binding"]
        build = json.loads(read_private(within_assets(self.original_config["runtime_image_receipt"]), limit=16384))
        self.check_current_source()
        self.bases, self.bytes = {}, {}
        for side, identity in zip(SIDES, (self.baseline, self.candidate), strict=True):
            assets = source_bytes(self.repo, identity["commit"])
            self.bytes[side] = assets
            self.bases[side] = {**identity, "source_hashes": {name: sha256(raw).hexdigest() for name, raw in assets.items()},
                "experiment_id": self.scope + "-" + side[0], "runtime_image": build["runtime"]["image_id"],
                "redis_image": build["redis"]["image_id"], "model_sha256": self.oracle["model_sha256"],
                "lease_ms": self.oracle["lease_ms"], "deadline_ms": 1000 * self.oracle["same_job_recovery_deadline_seconds"],
                "subnet": SUBNETS[side]}
        executor_parts = [old["executor_digest"], sha256(Path(__file__).read_bytes()).hexdigest()]
        if self.settlement:
            executor_parts += [sha256(Path(__file__).with_name("lease_settlement_witness.py").read_bytes()).hexdigest(),
                               sha256(POLICY_FILE.read_bytes()).hexdigest()]
        self.binding = {"run_id": str(self.run_id), "plan_binding_digest": self.subject_digest,
                        "qa_profile": old["qa_profile"], "qa_binding_digest": old["qa_binding_digest"],
                        "executor_digest": digest(executor_parts),
                        "execution_config_digest": digest(self.ticket),
                        **{side: {"experiment_id": basis["experiment_id"], "candidate_sha": basis["commit"],
                                  "deployment_binding_digest": digest(basis), "model_call_cap": 2}
                           for side, basis in self.bases.items()}}
        self.historical_read_binding = None if self.settlement else {
            **self.binding, "executor_digest": digest([old["executor_digest"], LEGACY_RECHECK_EXECUTOR])}

    def read_binding_current(self, permit):
        """只读观察兼容一个已发布执行器。新操作仍由 RegisteredLeaseTrial 校验当前完整绑定。"""
        binding = permit["binding"]
        return permit["status"] in {"ACTIVE", "REVOKED"} and permit["actor_ref"] == ACTOR and \
            isinstance(binding, dict) and binding in (self.binding, self.historical_read_binding) and \
            permit["binding_digest"] == digest(binding)

    def check_current_source(self):
        """同一批准原件、实际父提交和文件范围。任何替换使新许可失效。"""
        require(json.loads(read_private(self.path, limit=65536)) == self.ticket and
                git_bytes(self.repo, "rev-list", "--parents", "-n", "1", "HEAD").decode().strip() ==
                self.candidate["commit"] + " " + self.repair_input["commit"] and
                all(git_bytes(self.repo, "rev-parse", identity["commit"] + "^{tree}").decode().strip() == identity["tree"]
                    for identity in (self.baseline, self.repair_input, self.candidate)), "ML_CODEX_RECHECK_GIT_CHANGED")
        actual = git_bytes(self.repo, "diff-tree", "--no-commit-id", "--name-only", "-r",
                           self.repair_input["commit"], self.candidate["commit"]).decode().splitlines()
        require(actual == [REPAIR_PATH], "ML_CODEX_RECHECK_OUTSIDE_REPAIR_SCOPE")

    def results(self, permit_id):
        """只读复制真实完成项，重新运行纯 Oracle。没有容器启动、模型调用或新记账。"""
        self.check_current_source()
        snapshot = read_completed_operations(self.original_config["permit_dsn_file"], permit_id)
        permit = snapshot["permit"]
        require(self.read_binding_current(permit) and
                all(action["status"] == "COMPLETED" for action in snapshot["actions"]),
                "ML_CODEX_RECHECK_COMPLETION_INVALID")
        original, attestations = {}, {}
        for side, basis in self.bases.items():
            observation = side_evidence(snapshot, within_assets(self.folder / side / "receipts"),
                                        basis["experiment_id"], digest(basis), basis["deadline_ms"])
            original[side] = observation
            _, attestations[side] = completed_qa(snapshot, basis["experiment_id"], self.qa_actor, observation)
        basis = {**self.oracle, "upstream_commit": upstream_lock()["upstream_commit"],
                 "baseline_materialization_commit": self.baseline["commit"], "candidate_commit": self.candidate["commit"]}
        verdict = compare(basis, original["baseline"], original["candidate"])
        evidence = {"schema_version": 1, "kind": "ML_LOCAL_REPAIR_RECHECK_OBSERVATIONS", "authority": AUTHORITY,
                    "recheck_subject_digest": self.subject_digest, "repair_input": self.repair_input,
                    "candidate": self.candidate, "comparison_baseline": self.baseline, "original_obligation": self.retained,
                    "qa_binding_digest": self.binding["qa_binding_digest"], "run_id": str(self.run_id), "permit_id": str(permit_id),
                    "permit_binding_digest": permit["binding_digest"], "verdict": verdict, "independent_qa": attestations,
                    "current_candidate_coverage": [], "business_execution_authorized": False,
                    "final_eligible": False, "release_authorized": False}
        return {"status": "LOCAL_RECHECK_RESULT_ORIGINALS_READY", "evidence": evidence,
                "evidence_digest": digest(evidence)}


class CodexCandidateTrial(RegisteredLeaseTrial):
    """同一个原生 ML 执行器和独立 QA，使用新 C1 身份与新执行许可。"""

    def __init__(self, scoped):
        self.scoped = scoped
        self.original = RegisteredLeaseTrial(scoped.original_config)
        self.config = {**scoped.original_config, "run_id": str(scoped.run_id), "actor_ref": ACTOR,
                       "candidate_sha": scoped.candidate["commit"], "ttl_seconds": 900}
        self.scope, self.folder = scoped.scope, scoped.folder
        self.model, self.contract, self.store = self.original.model, self.original.contract, self.original.store
        self.repo, self.bases, self.bytes, self.binding = scoped.repo, scoped.bases, scoped.bytes, scoped.binding
        self.qa_actor = scoped.qa_actor
        self.fresh_plan()

    def fresh_plan(self):
        self.scoped.check_current_source()
        require(self.original.fresh_plan()["binding_digest"] == self.scoped.retained["original_plan_binding_digest"],
                "ML_CODEX_RECHECK_PLAN_CHANGED")

    def close_completed(self):
        """只关闭完整实验的派发资格。未知操作与容器未明时保留原状态。"""
        permit = self.permit()
        result = self.scoped.results(permit["id"])
        selector = "label=" + LABEL + "=" + str(permit["id"])
        require(not docker("ps", "-aq", "--filter", selector).strip() and
                not docker("network", "ls", "-q", "--filter", selector).strip(), "ML_CODEX_RECHECK_CLEANUP_PENDING")
        if permit["status"] == "ACTIVE":
            self.store.revoke(permit["id"], actor_ref=ACTOR)
        original = self.folder / "result-originals.private.json"
        if original.exists():
            require(json.loads(read_private(original)) == result, "ML_CODEX_RECHECK_ORIGINAL_CHANGED")
        else:
            private_create(original, result)
        return {"status": "RECHECK_REVOKED", "run_id": str(self.scoped.run_id), "permit_id": str(permit["id"]),
                "candidate_sha": self.scoped.candidate["commit"], "evidence_digest": result["evidence_digest"],
                "verdict": result["evidence"]["verdict"], "remaining_resources": 0, "final_eligible": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ticket", type=Path, required=True)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("admit", "check", "close"):
        commands.add_parser(name)
    run = commands.add_parser("run")
    run.add_argument("--side", choices=SIDES, required=True)
    results = commands.add_parser("results")
    results.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    scope = CodexC1Scope(args.ticket)
    if args.action == "results":
        print(json.dumps(scope.results(args.permit_id), ensure_ascii=False))
        return
    trial = CodexCandidateTrial(scope)
    if args.action == "admit":
        permit = trial.admit()
        result = {"status": permit["status"], "run_id": str(scope.run_id),
                  "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"]}
    elif args.action == "run":
        result = trial.run_side(args.side)
    elif args.action == "check":
        result = trial.verify(scope.qa_actor)
    else:
        result = trial.close_completed()
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error) if re.fullmatch(r"ML_[A-Z_]+", str(error)) else "ML_CODEX_RECHECK_UNAVAILABLE"
        print(json.dumps({"status": "RECHECK_NOT_COMPLETED", "code": code}), file=sys.stderr)
        raise SystemExit(1) from None
