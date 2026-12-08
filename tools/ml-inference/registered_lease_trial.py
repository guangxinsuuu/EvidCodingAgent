#!/usr/bin/env python3
"""登记 ML 计划 → 同一许可账本 → 隔离 B/C → 独立 QA。仅限本机实验。"""
from __future__ import annotations

import argparse
import fcntl
import json
from pathlib import Path
import re
import sys
from uuid import UUID

from lease_lab_assets import (ARTIFACTS, GIT_SHA, REDIS_BASE, ROOT, approved_dependency_lock, digest, git_bytes,
                              image_receipt, private_create, read_private, require, sha256, upstream_lock, within_assets)
from lease_lab_environment import LeaseLabEnvironment, materialize_bytes, source_bytes
from lease_lab_qa import compare, record_qa, side_evidence
from lease_lab_receipts import LeaseLabDispatch
from execution_permits import ExecutionPermits, PermitError
from phase_evidence import EvidenceError
from review_handoff import load_handoff

CAPABILITY = "protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json"
ASSERTIONS = "protocols/verify-agent/assertions/ml-lease-recovery.v1.json"
SIDES = ("baseline", "candidate")
SUBNETS = {"baseline": "10.246.61.0/27", "candidate": "10.246.61.32/27"}
LIMITS = {"product_requests": 4, "source_steps": 6, "observations": 4, "reconciliation": 4, "qa_checks": 2}
FIELDS = {"schema_version", "run_id", "baseline_sha", "candidate_sha", "runtime_dsn_file", "permit_dsn_file",
          "registered_project_file", "git_repository", "model_file", "runtime_image_receipt", "plan_binding_digest",
          "actor_ref", "ttl_seconds"}


def files_digest(paths):
    return digest({name: sha256((ROOT / name).read_bytes()).hexdigest() for name in paths})


def load_config(path):
    value = json.loads(read_private(within_assets(path), limit=16384))
    require(isinstance(value, dict) and set(value) == FIELDS and value["schema_version"] == 1,
            "ML_TRIAL_CONFIG_INVALID")
    require(str(UUID(value["run_id"])) == value["run_id"] and
            all(GIT_SHA.fullmatch(value[side + "_sha"]) for side in SIDES) and
            value["baseline_sha"] != value["candidate_sha"] and
            re.fullmatch(r"[a-f0-9]{64}", value["plan_binding_digest"]), "ML_TRIAL_REVIEW_IDENTITY_INVALID")
    return value


class RegisteredLeaseTrial:
    """由本机操作员装配。模型只交接计划，控制器从私有配置读取用途、版本和环境。"""

    def __init__(self, config):
        self.config = config
        self.project = json.loads(read_private(within_assets(config["registered_project_file"]), limit=32768))
        self.handoff = self.fresh_plan()
        binding = self.handoff["binding"]
        self.contract = json.loads((ROOT / CAPABILITY).read_bytes())
        assertion = json.loads((ROOT / ASSERTIONS).read_bytes())
        fixture, plan = self.contract["fixture"], binding["plan"]
        require(binding["registered_task"]["business_pack"]["pack_id"] == "ml-inference" and
                binding["contract_digest"] == plan["contract_digest"] == digest(self.contract) and
                plan["fixture_digest"] == digest(fixture) and plan["stages"] == self.contract["stages"] and
                plan["estimated_cost"] == self.contract["cost"] and
                plan["main_case"] == assertion["main_case"] and plan["control_case"] == assertion["control_case"] and
                plan["observation_field"] == assertion["observation_field"] and
                plan["normative_assertion"]["policy_digest"] == digest(assertion) and
                plan["dispatch_qualified"] is False, "ML_TRIAL_PLAN_NOT_IMPLEMENTED")
        self.model = read_private(within_assets(config["model_file"]), limit=32 * 1024 * 1024)
        require(sha256(self.model).hexdigest() == fixture["model_sha256"], "ML_TRIAL_MODEL_BYTES_CHANGED")
        self.repo = within_assets(config["git_repository"])
        baseline_tree = upstream_lock()["upstream_tree"]
        require(binding["product_binding"]["baseline"]["tree"] == baseline_tree and
                git_bytes(self.repo, "merge-base", config["baseline_sha"], config["candidate_sha"]).decode().strip()
                == config["baseline_sha"], "ML_TRIAL_BASELINE_BINDING_MISMATCH")
        lock = approved_dependency_lock(self.repo, config["baseline_sha"])
        path = within_assets(config["runtime_image_receipt"])
        build = json.loads(read_private(path, limit=16384))
        require(build["status"] == "REGISTERED_ML_RUNTIME_IMAGE" and
                build["runtime"] == image_receipt(build["runtime"]["image_id"]) and build["redis"] == image_receipt(REDIS_BASE) and
                build["runtime"]["ml_dependency_lock_sha256"] == sha256(lock).hexdigest() and
                build["runtime"]["ml_requirements_sha256"] == sha256((path.parent / "requirements.txt").read_bytes()).hexdigest() and
                build["dockerfile_sha256"] == sha256((path.parent / "Dockerfile").read_bytes()).hexdigest(),
                "ML_TRIAL_RUNTIME_IMAGE_CHANGED")
        self.qa_actor = binding["registered_task"]["business_pack"]["acceptance"]["publisher_ref"]
        qa_digest = files_digest(("tools/ml-inference/lease_oracle.py", "tools/ml-inference/lease_lab_qa.py",
                                  "tools/ml-inference/lease_lab_receipts.py", ASSERTIONS))
        executor_digest = files_digest((
            "tools/ml-inference/registered_lease_trial.py", "tools/ml-inference/lease_lab_assets.py",
            "tools/ml-inference/lease_lab_environment.py", "tools/ml-inference/lease_lab_probe.py",
            "tools/ml-inference/lease_lab_receipts.py", "tools/platform-boundary/execution_permits.py",
            "tools/platform-boundary/phase_evidence.py", "tools/platform-boundary/review_handoff.py", CAPABILITY))
        self.scope = "ml-" + UUID(config["run_id"]).hex
        self.folder = ARTIFACTS / "registered-lease-runs" / self.scope
        self.bases = {}
        self.bytes = {}
        for side in SIDES:
            commit = config[side + "_sha"]
            tree = git_bytes(self.repo, "rev-parse", commit + "^{tree}").decode().strip()
            require(tree == binding["product_binding"][side]["tree"], "ML_TRIAL_GIT_TREE_CHANGED")
            files = source_bytes(self.repo, commit)
            self.bases[side] = {"commit": commit, "tree": tree, "source_hashes": {n: sha256(v).hexdigest() for n, v in files.items()},
                               "experiment_id": self.scope + "-" + side[0], "runtime_image": build["runtime"]["image_id"],
                               "redis_image": build["redis"]["image_id"], "model_sha256": fixture["model_sha256"],
                               "lease_ms": fixture["worker_lease_ms"], "deadline_ms": 1000 * fixture["observation_seconds"],
                               "subnet": SUBNETS[side]}
            self.bytes[side] = files
        self.binding = {
            "run_id": config["run_id"], "plan_binding_digest": self.handoff["binding_digest"],
            "qa_profile": "ml-lease-v1", "qa_binding_digest": qa_digest, "executor_digest": executor_digest,
            "execution_config_digest": digest(config),
            **{side: {"experiment_id": b["experiment_id"], "candidate_sha": b["commit"],
                      "deployment_binding_digest": digest(b), "model_call_cap": 2} for side, b in self.bases.items()},
        }
        dsn = read_private(Path(config["permit_dsn_file"]), limit=16384).decode().strip()
        self.store = ExecutionPermits(dsn)

    def fresh_plan(self):
        """每次真实动作前复核规划原回执。读取操作不调用模型。"""
        config = self.config
        result = load_handoff(Path(config["runtime_dsn_file"]), config["run_id"], config["baseline_sha"],
                              config["candidate_sha"], registered_local_project=self.project)
        require(result["scope"] == "REGISTERED_LOCAL_LEDGER_HANDOFF" and result["execution_authorized"] is False and
                result["binding_digest"] == config["plan_binding_digest"] == digest(result["binding"]),
                "ML_TRIAL_PLAN_BINDING_CHANGED")
        return result

    def admit(self):
        """登记后分配预算与两侧专有作用域。同一规划只允许一次稳定范围。"""
        self.fresh_plan()
        return self.store.admit(self.binding, actor_ref=self.config["actor_ref"], limits=LIMITS,
                                ttl_seconds=self.config["ttl_seconds"])

    def permit(self):
        row = self.store.find_binding(self.binding)
        require(row is not None and row["binding"] == self.binding, "ML_TRIAL_EXECUTION_PERMIT_REQUIRED")
        return row

    def run_side(self, side):
        """按原计划运行一次主实验与对照。动作和补偿分别持久化。"""
        permit = self.permit()
        basis = self.bases[side]
        folder = self.folder / side
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(folder.resolve() == folder, "ML_TRIAL_DIRECTORY_CHANGED")
        with (folder / ".side.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            env = LeaseLabEnvironment(basis["experiment_id"], permit["id"], basis, folder / "inputs")
            raw = folder / "receipts"
            raw.mkdir(mode=0o700, exist_ok=True)
            dispatch = LeaseLabDispatch(self.store, permit["id"], env.scope, raw, self.fresh_plan, digest(basis))
            old = self.store.action(permit["id"], env.scope, "ml.observe.pair")
            if old is not None and old["status"] == "COMPLETED":
                return {"status": "ALREADY_OBSERVED", "side": side, "cleanup": env.cleanup()}
            materialize_bytes(env.inputs, {**self.bytes[side], "model.onnx": self.model})
            try:
                self._run_actions(dispatch, env, basis)
            finally:
                cleanup = env.cleanup()
                receipt = folder / "cleanup.private.json"
                if not receipt.exists():
                    private_create(receipt, cleanup)
        return {"status": "OBSERVED", "side": side, "cleanup": cleanup}

    @staticmethod
    def _run_actions(dispatch, env, basis):
        prepared = dispatch.step("ml.prepare", {}, env.prepare)

        def in_environment(active, operation, *args):
            env.assert_current(active)
            return operation(*args)

        original = dispatch.step("ml.submit.original", prepared,
                                 lambda: in_environment(prepared, env.probe, "submit"))
        claim = dispatch.step("ml.abandon", original,
                              lambda: in_environment(prepared, env.abandon, original["job_id"]))
        before = dispatch.step("ml.witness", claim,
                               lambda: in_environment(prepared, env.probe, "witness", claim["job_id"], claim["entry_id"]))
        require(before["job"]["status"] == "processing" and before["entry"]["job_id"] == original["job_id"] and
                before["entry"]["pending"] is True and before["entry"]["consumer"] == claim["owner"],
                "ML_TRIAL_ORIGINAL_LEASE_NOT_WITNESSED")
        worker = dispatch.step("ml.worker.start", before, lambda: in_environment(prepared, env.start_replacement))
        active = {**prepared, **worker}
        control = dispatch.step("ml.submit.control", worker, lambda: in_environment(active, env.probe, "submit"))

        def observe():
            result = in_environment(active, env.probe, "observe", original["job_id"], claim["entry_id"],
                                    control["job_id"], claim["held_at_ns"], claim["boot_id"], basis["deadline_ms"])
            env.assert_current(active)
            return result

        dispatch.step("ml.observe.pair", {"claim": claim, "control": control, "worker": worker}, observe)

    def verify(self, actor):
        """独立 QA 根据实时许可快照和封存原件裁决，拒绝读到另一候选或重用旧结果。"""
        require(actor == self.qa_actor and actor != self.config["actor_ref"], "ML_TRIAL_QA_ACTOR_MISMATCH")
        permit = self.permit()
        snapshot = self.store.snapshot(permit["id"])
        evidence = {side: side_evidence(snapshot, self.folder / side / "receipts", b["experiment_id"],
                                       digest(b), b["deadline_ms"]) for side, b in self.bases.items()}
        checked = {side: record_qa(self.store, permit, b["experiment_id"], actor, evidence[side])
                   for side, b in self.bases.items()}
        fixture = self.contract["fixture"]
        oracle_basis = {"authority": "LOCAL_SYNTHETIC_RELEASE_EXPERIMENT", "upstream_commit": upstream_lock()["upstream_commit"],
                        "baseline_materialization_commit": self.config["baseline_sha"], "candidate_commit": self.config["candidate_sha"],
                        "model_sha256": fixture["model_sha256"], "lease_ms": fixture["worker_lease_ms"],
                        "same_job_recovery_deadline_seconds": fixture["observation_seconds"]}
        report = {"status": compare(oracle_basis, evidence["baseline"], evidence["candidate"]),
                  "scope": "REGISTERED_LOCAL_ML_LEASE_RECOVERY", "run_id": self.config["run_id"],
                  "permit_id": str(permit["id"]), "basis": oracle_basis, "plan_binding_digest": self.binding["plan_binding_digest"],
                  "qa": checked, "observations": {side: result["facts"] for side, result in evidence.items()},
                  "current_candidate_coverage": [], "final_eligible": False, "release_authorized": False}
        path = self.folder / "independent-qa.private.json"
        if path.exists():
            require(json.loads(read_private(path)) == report, "ML_TRIAL_QA_REPORT_CONFLICT")
        else:
            private_create(path, report)
        return {k: report[k] for k in ("status", "scope", "run_id", "permit_id", "final_eligible")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("admit")
    sub.add_parser("status")
    run = sub.add_parser("run")
    run.add_argument("--side", choices=SIDES, required=True)
    verify = sub.add_parser("verify")
    verify.add_argument("--actor-ref", required=True)
    args = parser.parse_args()
    trial = RegisteredLeaseTrial(load_config(args.config))
    if args.command in {"admit", "status"}:
        permit = trial.admit() if args.command == "admit" else trial.permit()
        result = {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                  "used": permit["used"], "run_id": trial.config["run_id"]}
    elif args.command == "run":
        result = trial.run_side(args.side)
    else:
        result = trial.verify(args.actor_ref)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, PermitError, OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        code = error.code if isinstance(error, (EvidenceError, PermitError)) else type(error).__name__
        print(json.dumps({"status": "NOT_COMPLETED", "error_code": code}))
        sys.exit(2)
