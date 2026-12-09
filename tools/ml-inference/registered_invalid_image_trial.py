#!/usr/bin/env python3
"""已接受的 ML 计划 → 共享许可账本 → 隔离 B/C → 独立坏图片验收。"""
from __future__ import annotations

import argparse
from collections import Counter
import fcntl
import json
from pathlib import Path
import re
from uuid import UUID

from invalid_image_oracle import assess
from lease_lab_assets import ARTIFACTS, REDIS_BASE, ROOT, approved_dependency_lock, digest, docker, git_bytes
from lease_lab_assets import image_receipt, private_create, read_private, require, sha256, upstream_lock, within_assets
from lease_lab_environment import LABEL, PROBE, LeaseLabEnvironment, materialize_bytes, source_bytes
from lease_lab_qa import record_qa
from lease_lab_receipts import STAGES, LeaseLabDispatch, read_step
from lease_result_handoff import completed_qa, read_completed_operations
from registered_lease_trial import SIDES, RegisteredLeaseTrial, files_digest, load_config
from execution_permits import ExecutionPermits

CAPABILITY = "protocols/verify-agent/capabilities/ml-invalid-image-plan.v1.json"
ASSERTIONS = "protocols/verify-agent/assertions/ml-invalid-image.v1.json"
PROBE_FILE = Path(__file__).with_name("invalid_image_probe.py")
SUBNETS = {"baseline": "10.246.62.0/27", "candidate": "10.246.62.32/27"}
# 两侧共享原生许可和 QA 预留。此实验的阶段集合、源码和原件身份由自己的摘要限定。
OBSERVED_STAGES = ("ml.prepare", "ml.submit.original", "ml.worker.start", "ml.witness", "ml.submit.control", "ml.observe.pair")


class InvalidImageEnvironment(LeaseLabEnvironment):
    """复用隔离容器、Worker 探活与按准确 ID 回收；探针只挂受信观察代码。"""

    def _run(self, role, image, command, *, mounts=(), environment=(), memory="256m"):
        if role == "probe":
            mounts = (*self._mount(PROBE_FILE, "/trusted/probe.py"), *self._mount(PROBE, "/trusted/lease_lab_probe.py"))
        return super()._run(role, image, command, mounts=mounts, environment=environment, memory=memory)

    def submit_control(self, active):
        """暂停同一 Worker 以观察真实新条目，结束后恢复准确容器。

        暂停、受理、识别条目和恢复属于一次受限提交。中断后保留原操作 UNKNOWN，
        回收只作用在已登记实例。控制器不会重新提交。
        """
        self.assert_current(active)
        worker = active["worker"]
        docker("container", "pause", worker)
        try:
            result = self.probe("submit-invalid-image", "valid")
        finally:
            docker("container", "unpause", worker)
        self.assert_current(active)
        return {**result, "worker_id": worker}


def assert_accepted(result):
    require(result.get("http_status") == 202 and isinstance(result.get("job_id"), str)
            and isinstance(result.get("entry_id"), str) and type(result.get("accepted_ns")) is int,
            "ML_INVALID_IMAGE_NO_BOUND_ACCEPTANCE")


def side_evidence(snapshot, folder, scope, basis, fixture):
    """从 PostgreSQL 的已结算动作和同身份原件核验单侧。QA 不接受 Runner 的布尔结论。"""
    actions = {row["operation_key"]: row for row in snapshot["actions"]
               if row["experiment_id"] == scope and row["operation_key"] in OBSERVED_STAGES}
    require(set(actions) == set(OBSERVED_STAGES), "ML_INVALID_IMAGE_QA_ACTIONS_MISSING")
    originals = {}
    for stage in OBSERVED_STAGES:
        row = actions[stage]
        pool, method = STAGES[stage]
        require(row["purpose"] == "EXECUTE" and row["pool"] == pool and row["descriptor"]["method"] == method
                and row["descriptor"]["basis_digest"] == basis and digest(row["descriptor"]) == row["descriptor_digest"],
                "ML_INVALID_IMAGE_QA_STAGE_MISMATCH")
        originals[stage] = read_step(folder, row)
    prepared, initial, worker, failed, control, healthy = (originals[key]["result"] for key in OBSERVED_STAGES)
    require(prepared["initial"] == {"gateway": "READY", "redis": "READY", "queue_entries": 0},
            "ML_INVALID_IMAGE_FRESH_QUEUE_REQUIRED")
    assert_accepted(initial)
    assert_accepted(control)
    require(initial["fixture"] == "invalid" and control["fixture"] == "valid" and
            initial["job_id"] != control["job_id"] and initial["entry_id"] != control["entry_id"] and
            failed["worker_id"] == control["worker_id"] == healthy["worker_id"] == worker["worker"] and
            failed["boot_id"] == healthy["boot_id"] == initial["boot_id"] == control["boot_id"] and
            initial["accepted_ns"] <= failed["observed_ns"] <= control["accepted_ns"] <= healthy["observed_ns"],
            "ML_INVALID_IMAGE_PHASE_ORDER_MISMATCH")
    for accepted, measured in ((initial, failed), (control, healthy)):
        require(measured["elapsed_ms"] == (measured["observed_ns"] - accepted["accepted_ns"]) // 1_000_000,
                "ML_INVALID_IMAGE_ELAPSED_TIME_MISMATCH")
    facts = {"invalid": {"accepted": initial, "observed": failed}, "valid": {"accepted": control, "observed": healthy}}
    return {"facts": facts, "references": {stage: {"action_id": row["action_id"], "source_digest": digest(row)}
                                           for stage, row in originals.items()},
            "worker": worker["worker"], "model_sha256": fixture["model_sha256"]}


class RegisteredInvalidImageTrial(RegisteredLeaseTrial):
    """保留共同的规划复核、许可准入、预算与历史对账，绑定坏图片专用候选和独立 QA。"""

    def __init__(self, config, *, read_only=False):
        self.config = config
        self.project = json.loads(read_private(within_assets(config["registered_project_file"]), limit=32768))
        self.handoff = self.fresh_plan()
        accepted = self.handoff["binding"]
        pack, plan = accepted["registered_task"]["business_pack"], accepted["plan"]
        self.contract = json.loads((ROOT / CAPABILITY).read_bytes())
        assertion = json.loads((ROOT / ASSERTIONS).read_bytes())
        self.fixture = self.contract["fixture"]
        require(pack["pack_id"] == "ml-inference" and pack["revision"] == "local-advisory.v2" and
                accepted["contract_digest"] == plan["contract_digest"] == digest(self.contract) and
                plan["requirement_ref"] == assertion["requirement_ref"] and
                plan["main_case"] == assertion["main_case"] and plan["control_case"] == assertion["control_case"] and
                plan["observation_field"] == assertion["observation_field"] and plan["stages"] == self.contract["stages"] and
                plan["fixture_digest"] == digest(self.fixture) and plan["estimated_cost"] == self.contract["cost"] and
                plan["normative_assertion"]["policy_digest"] == digest(assertion) and plan["dispatch_qualified"] is False,
                "ML_INVALID_IMAGE_WRONG_PLAN")
        self.qa_actor = pack["acceptance"]["publisher_ref"]
        self.repo = within_assets(config["git_repository"])
        self.model = read_private(within_assets(config["model_file"]), limit=32 * 1024 * 1024)
        require(sha256(self.model).hexdigest() == self.fixture["model_sha256"] and
                accepted["product_binding"]["baseline"]["tree"] == upstream_lock()["upstream_tree"] and
                git_bytes(self.repo, "merge-base", config["baseline_sha"], config["candidate_sha"]).decode().strip()
                == config["baseline_sha"], "ML_INVALID_IMAGE_MATERIALIZATION_MISMATCH")
        runtime_file = within_assets(config["runtime_image_receipt"])
        build = json.loads(read_private(runtime_file, limit=16384))
        lock = approved_dependency_lock(self.repo, config["baseline_sha"])
        require(build["status"] == "REGISTERED_ML_RUNTIME_IMAGE" and build["runtime"] == image_receipt(build["runtime"]["image_id"])
                and build["redis"] == image_receipt(REDIS_BASE)
                and build["runtime"]["ml_dependency_lock_sha256"] == sha256(lock).hexdigest()
                and build["runtime"]["ml_requirements_sha256"] == sha256((runtime_file.parent / "requirements.txt").read_bytes()).hexdigest()
                and build["dockerfile_sha256"] == sha256((runtime_file.parent / "Dockerfile").read_bytes()).hexdigest(),
                "ML_INVALID_IMAGE_RUNTIME_IMAGE_CHANGED")
        self.scope = "mi-" + UUID(config["run_id"]).hex
        self.folder = ARTIFACTS / "registered-invalid-image-runs" / self.scope
        self.bases, self.bytes = {}, {}
        for side in SIDES:
            commit = config[side + "_sha"]
            tree = git_bytes(self.repo, "rev-parse", commit + "^{tree}").decode().strip()
            require(tree == accepted["product_binding"][side]["tree"], "ML_INVALID_IMAGE_GIT_TREE_CHANGED")
            files = self.bytes[side] = source_bytes(self.repo, commit)
            self.bases[side] = {
                "commit": commit, "tree": tree, "source_hashes": {name: sha256(raw).hexdigest() for name, raw in files.items()},
                "experiment_id": self.scope + "-" + side[0], "runtime_image": build["runtime"]["image_id"],
                "redis_image": build["redis"]["image_id"], "model_sha256": self.fixture["model_sha256"],
                "lease_ms": self.fixture["worker_lease_ms"], "deadline_ms": 1000 * self.fixture["observation_seconds"],
                "subnet": SUBNETS[side],
            }
        entrypoint = str(Path(__file__).relative_to(ROOT))
        self.binding = {
            "run_id": config["run_id"], "plan_binding_digest": self.handoff["binding_digest"],
            # 沿用 PG 对配对 ML 观察的就绪条件。本业务的裁决身份来自单独的 QA 摘要。
            "qa_profile": "ml-lease-v1", "qa_binding_digest": files_digest((
                entrypoint, "tools/ml-inference/invalid_image_oracle.py", "tools/ml-inference/lease_lab_qa.py", ASSERTIONS)),
            "executor_digest": files_digest((entrypoint, str(PROBE_FILE.relative_to(ROOT)),
                "tools/ml-inference/lease_lab_probe.py", "tools/ml-inference/lease_lab_environment.py",
                "tools/ml-inference/lease_lab_assets.py", "tools/ml-inference/lease_lab_receipts.py",
                "tools/platform-boundary/execution_permits.py", "tools/platform-boundary/phase_evidence.py",
                "tools/platform-boundary/review_handoff.py", CAPABILITY)),
            "execution_config_digest": digest(config),
            **{side: {"experiment_id": basis["experiment_id"], "candidate_sha": basis["commit"],
                      "deployment_binding_digest": digest(basis), "model_call_cap": 2}
               for side, basis in self.bases.items()},
        }
        if not read_only:
            self.store = ExecutionPermits(read_private(Path(config["permit_dsn_file"]), limit=16384).decode().strip())

    def run_side(self, side):
        """只向同侧已登记网关提交两个固定案例。同一计划重放读取旧回执。"""
        permit, basis = self.permit(), self.bases[side]
        folder = self.folder / side
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(folder.resolve() == folder, "ML_INVALID_IMAGE_DIRECTORY_CHANGED")
        with (folder / ".side.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            env = InvalidImageEnvironment(basis["experiment_id"], permit["id"], basis, folder / "inputs")
            raw = folder / "receipts"
            raw.mkdir(mode=0o700, exist_ok=True)
            dispatch = LeaseLabDispatch(self.store, permit["id"], env.scope, raw, self.fresh_plan, digest(basis))
            terminal = self.store.action(permit["id"], env.scope, "ml.observe.pair")
            if terminal and terminal["status"] == "COMPLETED":
                read_step(raw, terminal)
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
        def start():
            env.assert_current(prepared)
            return env.start_replacement()
        def submit_invalid():
            env.assert_current(prepared)
            return env.probe("submit-invalid-image", "invalid")
        primary = dispatch.step("ml.submit.original", prepared, submit_invalid)
        assert_accepted(primary)
        worker = dispatch.step("ml.worker.start", primary, start)
        active = {**prepared, **worker}

        def observation(accepted):
            env.assert_current(active)
            fact = env.probe("observe-invalid-image", accepted["job_id"], accepted["entry_id"], accepted["accepted_ns"],
                             accepted["boot_id"], basis["deadline_ms"])
            env.assert_current(active)
            return {**fact, "worker_id": worker["worker"]}

        failed = dispatch.step("ml.witness", {"accepted": primary, "worker": worker}, lambda: observation(primary))
        control = dispatch.step("ml.submit.control", {"prior_observation": failed, "worker": worker},
                                lambda: env.submit_control(active))
        assert_accepted(control)
        dispatch.step("ml.observe.pair", {"accepted": control, "primary": failed, "worker": worker}, lambda: observation(control))

    def settlement(self, kind, actor, *, permit_id=None):
        """QA 回读与记录分开。审计走只读原件路径，可用于撤销后的历史核对。"""
        require(actor == self.qa_actor and actor != self.config["actor_ref"], "ML_INVALID_IMAGE_QA_ACTOR_MISMATCH")
        if kind == "verify":
            permit_id = self.permit()["id"]
        require(permit_id is not None, "ML_INVALID_IMAGE_PERMIT_REQUIRED")
        snapshot = read_completed_operations(self.config["permit_dsn_file"], permit_id)
        permit = snapshot["permit"]
        require(permit["id"] == permit_id and permit["binding_digest"] == digest(self.binding)
                and permit["binding"] == self.binding and permit["actor_ref"] == self.config["actor_ref"],
                "ML_INVALID_IMAGE_PERMIT_CHANGED")
        evidence = {side: side_evidence(snapshot, self.folder / side / "receipts", basis["experiment_id"], digest(basis), self.fixture)
                    for side, basis in self.bases.items()}
        for profile in ("invalid", "valid"):
            require(evidence["baseline"]["facts"][profile]["accepted"]["fixture_sha256"] ==
                    evidence["candidate"]["facts"][profile]["accepted"]["fixture_sha256"], "ML_INVALID_IMAGE_FIXTURE_DRIFT")
        jobs = {row["facts"][profile]["accepted"]["job_id"] for row in evidence.values() for profile in ("invalid", "valid")}
        require(len(jobs) == 4 and evidence["baseline"]["worker"] != evidence["candidate"]["worker"],
                "ML_INVALID_IMAGE_SCOPE_COLLISION")
        if kind == "verify":
            for side, basis in self.bases.items():
                record_qa(self.store, permit, basis["experiment_id"], actor, evidence[side])
            snapshot = read_completed_operations(self.config["permit_dsn_file"], permit["id"])
        qa = {side: completed_qa(snapshot, basis["experiment_id"], actor, evidence[side])[0]
              for side, basis in self.bases.items()}
        result = assess(evidence["baseline"]["facts"], evidence["candidate"]["facts"], self.fixture)
        details = {
            side: {case: {key: fact["observed"][key] for key in ("status", "error_present", "prediction_count",
                                                               "entry_pending", "entry_present", "elapsed_ms")}
                   for case, fact in row["facts"].items()}
            for side, row in evidence.items()
        }
        return {"status":result["independent_verdict"], "actual":result["actual"], "qa":qa,
                "observations":details,
                "observation_digest":digest(evidence), "run_id":self.config["run_id"], "permit_id":str(permit["id"]),
                "requirement_ref":"ML.INVALID_IMAGE", "independent_evidence_revalidated":True,
                "current_candidate_coverage":[], "final_eligible":False, "release_authorized":False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    steps = parser.add_subparsers(dest="command", required=True)
    for mode in ("admit", "status", "revoke"):
        steps.add_parser(mode)
    side = steps.add_parser("run")
    side.add_argument("--side", choices=SIDES, required=True)
    steps.add_parser("verify").add_argument("--actor-ref", required=True)
    audit = steps.add_parser("audit")
    audit.add_argument("--actor-ref", required=True)
    audit.add_argument("--permit-id", type=UUID, required=True)
    args = parser.parse_args()
    trial = RegisteredInvalidImageTrial(load_config(args.config), read_only=args.command == "audit")
    if args.command == "run":
        answer = trial.run_side(args.side)
    elif args.command in {"verify", "audit"}:
        answer = trial.settlement(args.command, args.actor_ref, permit_id=getattr(args, "permit_id", None))
    else:
        permit = trial.admit() if args.command == "admit" else trial.permit()
        if args.command == "revoke" and permit["status"] == "ACTIVE":
            trial.store.revoke(permit["id"], actor_ref=trial.config["actor_ref"])
            permit = trial.permit()
        snapshot = trial.store.snapshot(permit["id"])
        answer = {"permit_id":str(permit["id"]), "status":permit["status"],
                  "actions":Counter(row["status"] for row in snapshot["actions"])}
    print(json.dumps(answer))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", str(error))
        print(json.dumps({"status":"ML_INVALID_IMAGE_TRIAL_BLOCKED",
                          "code":code if re.fullmatch(r"[A-Z_0-9]{1,100}", code) else type(error).__name__}))
        raise SystemExit(2) from None
