#!/usr/bin/env python3
"""操作员运行的原键重放实验。新试验只复用原生阶段执行，不改动已封存的 v2 Runner。"""
from __future__ import annotations

import argparse
import fcntl
from hashlib import sha256
import json
from pathlib import Path

from phase_evidence import digest, require
from phase_experiment import bind_candidate, experiment_directory, parser as preparation_parser, request
from phase_runtime import PhaseExecution, observation_complete
from late_usage_observer import SCOPE_KEYS, assess_transition
from observe_native import login
from seed import SeedError, save_private


PROFILE = "R6_ORIGINAL_REQUEST_AFTER_REEVALUATION_V1"
POST_PATH = "/integrations/disputes"


def completed_job(original):
    return (isinstance(original, dict) and observation_complete(original) and original.get("protocol_status") == "VALID"
            and original.get("job_state") == "DONE" and original.get("delivery_state") == "COMPLETE")


def completed_original(phase, case, result):
    """PhaseExecution → 已结清的 J1/J2 → 复用原 HTTP 载荷，确保阶段键和业务键各司其职。"""
    snapshots = [result.get(key) for key in ("before", "after", "old_after")]
    require(result.get("status") == "OBSERVED" and all(completed_job(snapshot) for snapshot in snapshots),
            "R6_POST_REPLAY_ORIGINAL_OBSERVATIONS_INCOMPLETE")
    candidate = phase.basis["candidate"]["sut_commit"]
    scope = {field: case[field] for field in SCOPE_KEYS}
    require(all(snapshot["experiment_id"] == phase.experiment and snapshot["candidate_sha"] == candidate
                and snapshot["scope"] == scope for snapshot in snapshots), "R6_POST_REPLAY_ORIGINAL_SCOPE_MISMATCH")
    j1, j2 = result.get("j1"), result.get("j2")
    require(isinstance(j1, str) and isinstance(j2, str) and j1 and j2 and j1 != j2 and
            result["before"].get("requested_job_id") == result["old_after"].get("requested_job_id") == j1 and
            result["after"].get("requested_job_id") == j2, "R6_POST_REPLAY_ORIGINAL_JOB_IDENTITIES_INVALID")
    label = case["label"]
    original = phase.ledger.get_operation(phase.experiment, label + ".submit")
    require(original is not None and original.get("status") == "COMPLETED" and
            original.get("kind") == "PRODUCT_REQUEST" and original.get("effect") == "WRITE" and
            original.get("request_sent") is True and
            original.get("evidence_refs") and all(phase.ledger.verify_evidence(ref) for ref in original["evidence_refs"]),
            "R6_POST_REPLAY_ORIGINAL_REQUEST_UNCONFIRMED")
    original_receipt = original.get("result") or {}
    sent = original.get("request") or {}
    expected = {field: case[field] for field in ("tenant_id", "conversation_id", "invoice_id")}
    expected["operation_key"] = phase.experiment + ":" + label + ":submit"
    require(sent == {"path": POST_PATH, "body": expected} and original_receipt.get("path") == POST_PATH and
            original_receipt.get("status") == 202 and (original_receipt.get("response") or {}).get("job_id") == j1,
            "R6_POST_REPLAY_ORIGINAL_REQUEST_SCOPE_MISMATCH")
    reevaluation = result["reevaluation"]
    accepted = reevaluation.get("response") or {}
    require(reevaluation.get("status") == 202 and accepted.get("job_id") == j2 and
            accepted.get("parent_job_id") == j1 and accepted.get("assessment_status") == "REEVALUATED" and
            (result["after"].get("accepted_event") or {}).get("parent_job_id") == j1,
            "R6_POST_REPLAY_REEVALUATION_UNBOUND")
    return sent, {
        "profile": PROFILE, "original_experiment_id": phase.experiment, "case": label,
        "candidate_sha": candidate, "original_operation_id": original["operation_id"],
        "original_request_sha256": digest(sent), "j1": j1, "j2": j2,
        "j2_observation_sha256": digest(result["after"]), "before_replay_original_sha256": digest(result["old_after"]),
    }


def classify(original, replay, old_again, counts_before, counts_after):
    """已有传输回执和独立原件后才评估。5xx、缺字段或读不全保留为未完成。"""
    response = replay.get("response")
    if (replay.get("status") != 202 or not isinstance(response, dict) or
            not isinstance(response.get("job_id"), str) or not response["job_id"] or
            type(response.get("reused")) is not bool or not completed_job(old_again)):
        return {"status": "INCOMPLETE", "gap": "R6_POST_REPLAY_EFFECT_UNCONFIRMED"}
    # 原 Oracle 校验快照、业务父子关系和归属，新增检查只审查重放之后的真实副作用。
    transition = assess_transition(original["before"], original["after"], old_again, [replay], original["reevaluation"])
    if transition["status"] == "INCOMPLETE":
        return {"status": "INCOMPLETE", "gap": "R6_POST_REPLAY_TRANSITION_UNCONFIRMED"}
    checks = {item["name"]: item["status"] == "PASS" for item in transition["checks"]}
    checks["snapshot_unchanged_during_post_replay"] = original["old_after"]["context"] == old_again["context"]
    same_counts = counts_before == counts_after
    preserve = all(checks.values()) and same_counts
    return {"status": "SCOPED_PRESERVED" if preserve else "SCOPED_COUNTEREXAMPLE",
            "checks": checks, "no_new_jobs_deliveries_or_model_calls": same_counts}


class PostReevaluationReplay:
    """固定原生计划完成后，通过另一个恢复账本补做一次重放。分段执行不会复用旧许可。"""

    def __init__(self, args):
        self.phase = PhaseExecution(args)
        self.ledger = self.phase.ledger
        self.identity = "r6-replay-" + digest([self.phase.experiment, self.phase.basis])[:24]
        self.executor_sha256 = sha256(Path(__file__).read_bytes()).hexdigest()
        # 必须在原生用例运行前登记跟踪试验。旧 QA 对照即使环境仍在，也不得追加业务动作。
        require(self.ledger.get_experiment(self.identity) is not None or
                not self.ledger.list_operations(self.phase.experiment), "R6_POST_REPLAY_FRESH_TRIAL_REQUIRED")
        self.ledger.register_experiment(self.identity, candidate=self.phase.basis["candidate"],
                                        configuration=self.phase.basis,
                                        inputs={"profile": PROFILE, "executor_sha256": self.executor_sha256,
                                                "original_experiment_id": self.phase.experiment})

    def step(self, key, kind, effect, subject, callback):
        """账本负责先记请求和写状态。重新运行只返回原回执，网络不明不得补发。"""
        bind_candidate(self.phase.args)

        def invoke(dispatch):
            bind_candidate(self.phase.args)
            dispatch.record_evidence("post_reevaluation_subject", subject)
            return callback(dispatch)

        return self.ledger.execute(self.identity, key, kind=kind, effect=effect,
                                   request=subject, callback=invoke)["result"]

    def run_case(self, case):
        original = self.phase.run_case(case)
        if original.get("status") != "OBSERVED":
            return {"case": case["label"], "status": "INCOMPLETE", "gap": original.get("status")}
        sent, subject = completed_original(self.phase, case, original)
        case = {**case, "experiment_id": self.phase.experiment, "candidate_sha": subject["candidate_sha"]}
        label = case["label"]
        counts_before = self.step(label + ".read_before_replay", "OBSERVE_REPLAY_COUNTS", "READ", subject,
                                  lambda _: self.phase.observer.counts())

        def dispatch_original(dispatch):
            token = login(self.phase.observer.caller, case["tenant_id"])
            response = request(self.phase.observer.base, sent["path"], token=token, method="POST", body=sent["body"])
            receipt = {"status": response[0], "response": response[1], "path": sent["path"], **response[2]}
            dispatch.record_sent(receipt)
            return receipt

        # 这个阶段自己的账本操作名唯一。真正传给客服的 idempotency key 必须原封不动。
        replay = self.step(label + ".retry_after_reevaluation", "REPLAY_ORIGINAL_REQUEST", "WRITE",
                           {**subject, "request": sent}, dispatch_original)
        after = self.step(label + ".read_old_after_replay", "OBSERVE_POST_REPLAY_STATE", "READ", subject,
                          lambda _: {"observation": self.phase.observer.observe(case, subject["j1"]),
                                     "counts": self.phase.observer.counts()})
        outcome = classify(original, replay, after["observation"], counts_before, after["counts"])
        return {"case": label, "subject": subject, **outcome}

    def run(self):
        inputs = self.phase.seed["bindings"]["cases"]
        require(sorted(case["label"] for case in inputs) == ["late_usage", "post_claim_usage"],
                "R6_POST_REPLAY_CASE_SET_INVALID")
        cases = [self.run_case(case) for case in inputs]
        statuses = {row["status"] for row in cases}
        report = {"profile": PROFILE, "trial_id": self.identity, "cases": cases,
                  "result": "INCOMPLETE" if "INCOMPLETE" in statuses else (
                      "SCOPED_PRESERVED" if statuses == {"SCOPED_PRESERVED"} else "SCOPED_COUNTEREXAMPLE"),
                  "ledger": self.ledger.resume_summary(self.identity), "local_operator_execution": True,
                  "current_candidate_coverage_updated": False, "final_eligible": False, "release_authorized": False}
        save_private(self.phase.directory / "r6-post-reevaluation-replay.private.json", report)
        return {key: report[key] for key in ("trial_id", "profile", "result", "final_eligible", "release_authorized")}


def main():
    parser: argparse.ArgumentParser = preparation_parser(actions=("run",))
    parser.add_argument("--ledger-dsn-file", type=Path, required=True)
    parser.set_defaults(interrupt_after=None)
    args = parser.parse_args()
    directory = experiment_directory(args.directory)
    with (directory / ".preparation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        report = PostReevaluationReplay(args).run()
    print(json.dumps(report))
    return 2 if report["result"] == "INCOMPLETE" else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"result": "INCOMPLETE", "error_code": str(error) if isinstance(error, SeedError) else
                          getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2)
