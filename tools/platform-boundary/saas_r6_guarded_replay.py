#!/usr/bin/env python3
"""接受的 R6 时序计划经独立本地准入后驱动专属 B/C 试验。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
from uuid import UUID

from execution_permits import ExecutionPermits, PermitError, require
from guarded_phase import GuardedPhaseExecution, executor_digest
from phase_evidence import digest, read_private
from phase_experiment import bind_candidate
from phase_review import SIDES, attempt_directory, experiment_locks, inspect_side, load_config, qa_identity, side_args
from release_seed import fresh_usage_specs
from saas_r6_plan_comparison import accepted_plan
from saas_r6_post_reevaluation_replay import PROFILE, PostReevaluationReplay
from seed import save_private
from experiment_ledger import NotSentError


HASH = re.compile(r"^[a-f0-9]{64}$")
POST_ACTIONS = {
    "read_before_replay": ("OBSERVE_REPLAY_COUNTS", "READ", "observations"),
    "retry_after_reevaluation": ("REPLAY_ORIGINAL_REQUEST", "WRITE", "product_requests"),
    "read_old_after_replay": ("OBSERVE_POST_REPLAY_STATE", "READ", "observations"),
}


def replay_step_pool(key, kind, effect):
    """阶段扩展仅开放现有两种用量工况的三个固定动作。"""
    label, dot, stage = key.partition(".")
    registered = POST_ACTIONS.get(stage)
    require(label in {"late_usage", "post_claim_usage"} and dot and registered and registered[:2] == (kind, effect),
            "R6_REPLAY_PERMIT_STEP_UNKNOWN")
    return registered[2]


class GuardedPostReplay(PostReevaluationReplay):
    """原生 runner 保持旧字节，扩展复用原阶段执行与新增时点的分开操作身份。"""

    def __init__(self, phase, extension_digest):
        self.phase = phase
        self.ledger = phase.ledger
        self.identity = "r6-replay-" + digest([phase.experiment, phase.basis])[:24]
        # 比较需要两侧使用同一扩展。已被旧 operator runner 注册过的试验不能换执行器。
        require(self.ledger.get_experiment(self.identity) is not None or not self.ledger.list_operations(phase.experiment),
                "R6_POST_REPLAY_FRESH_TRIAL_REQUIRED")
        self.ledger.register_experiment(self.identity, candidate=phase.basis["candidate"], configuration=phase.basis,
                                        inputs={"profile": PROFILE, "executor_sha256": extension_digest,
                                                "original_experiment_id": phase.experiment})

    def step(self, key, kind, effect, subject, callback):
        """原操作 callback 中完成逐步许可。完成回放只结算原许可，在途或未知动作禁止另起派发。"""
        phase, pool = self.phase, replay_step_pool(key, kind, effect)
        permit_key = "post-replay." + key
        bind_candidate(phase.args)
        phase.check_basis()
        action = phase.permits.action(phase.permit_id, phase.experiment, permit_key)

        def authorized(dispatch):
            nonlocal action
            try:
                phase.check_basis()
                action = phase.permits.reserve(phase.permit_id, phase.experiment, permit_key, pool=pool, descriptor={
                    "kind": kind, "effect": effect, "request_digest": digest(subject),
                    "basis_digest": digest(phase.basis), "replay_trial_id": self.identity})
                phase.permits.begin_dispatch(phase.permit_id, action["id"])
            except PermitError as error:
                # 仍在网络调用之前。撤销保留这次未发送事实和已有消耗。
                raise NotSentError(error.code) from None
            dispatch.record_evidence("post_reevaluation_subject", subject)
            return callback(dispatch)

        try:
            result = self.ledger.execute(self.identity, key, kind=kind, effect=effect,
                                         request=subject, callback=authorized)
        except BaseException:
            current = phase.permits.action(phase.permit_id, phase.experiment, permit_key) if action else None
            if current and current["status"] in {"DISPATCHED", "UNKNOWN"}:
                phase.permits.record_outcome(phase.permit_id, current["id"], status="UNKNOWN",
                    receipt={"trial_id": self.identity, "operation_key": key, "source": "ORIGINAL_REPLAY_LEDGER_RECONCILIATION_REQUIRED"})
            raise
        action = phase.permits.action(phase.permit_id, phase.experiment, permit_key)
        require(action and result["status"] == "COMPLETED" and result["evidence_refs"] and
                all(self.ledger.verify_evidence(ref) for ref in result["evidence_refs"]), "R6_REPLAY_PERMIT_RECEIPT_UNCONFIRMED")
        phase.permits.record_outcome(phase.permit_id, action["id"], status="COMPLETED", receipt={
            "trial_id": self.identity, "phase_operation_id": result["operation_id"],
            "result_digest": digest(result["result"]), "evidence_refs": result["evidence_refs"]})
        return result["result"]


class GuardedReplayInstallation:
    """本地操作员安装准确计划摘要和部署范围。每个新动作复查父账本、文件和独立许可。"""

    def __init__(self, config_path, *, check_resources):
        self.config_path = config_path
        self.config = json.loads(read_private(config_path, limit=16384))
        require(isinstance(self.config, dict) and set(self.config) ==
                {"schema_version", "phase_config_file", "bundle_digest", "accepted_plan_digest"} and
                self.config["schema_version"] == 1 and Path(self.config["phase_config_file"]).is_absolute() and
                all(HASH.fullmatch(self.config[field]) for field in ("bundle_digest", "accepted_plan_digest")),
                "R6_REPLAY_PERMIT_CONFIG_INVALID")
        self.phase_path = Path(self.config["phase_config_file"])
        self.phase = load_config(self.phase_path, check_resources=check_resources)
        # 两侧各两组工况。每组包含首次受理、前置重放、重评和后置重放四个产品请求。
        request_budget = self.phase["limits"].get("product_requests")
        require(type(request_budget) is int and request_budget >= 16, "R6_REPLAY_PERMIT_PRODUCT_BUDGET_INCOMPLETE")
        self.runtime_file = Path(self.phase["runtime_dsn_file"])
        self.experiment_file = Path(self.phase["experiment_dsn_file"])
        self.runtime_bytes = read_private(self.runtime_file, limit=16384)
        self.dsn_bytes = read_private(self.experiment_file, limit=16384)
        self.store = ExecutionPermits(self.dsn_bytes.decode().strip())
        self.extension_digest = sha256(Path(__file__).read_bytes()).hexdigest()
        self.binding_digest = digest({"protocol": "GUARDED_NATIVE_R6_REPLAY_V1", "settings": self.config,
                                      "phase": self.phase, "extension_digest": self.extension_digest,
                                      "executor_digest": executor_digest()})

    def current_plan(self):
        """从实时账本读回已接受动作。配置和执行器变化需要重新准入。"""
        require(json.loads(read_private(self.config_path, limit=16384)) == self.config and
                json.loads(read_private(self.phase_path, limit=65536)) == self.phase and
                read_private(self.runtime_file, limit=16384) == self.runtime_bytes and
                read_private(self.experiment_file, limit=16384) == self.dsn_bytes and
                sha256(Path(__file__).read_bytes()).hexdigest() == self.extension_digest, "R6_REPLAY_PERMIT_INSTALLATION_CHANGED")
        expected = {key: self.phase[key] for key in ("run_id", "baseline_sha", "candidate_sha")}
        review = accepted_plan(self.runtime_file, expected | {"bundle_digest": self.config["bundle_digest"]})
        require(review["binding_digest"] == self.config["accepted_plan_digest"], "R6_REPLAY_PERMIT_ACCEPTED_PLAN_CHANGED")
        plan = review["binding"]["plan"]
        require(plan["observation_field"] == "original_job_reused" and plan["required_predecessor_stage"] == "observe.j2" and
                plan["main_case"] == "after_reevaluation" and plan["control_case"] == "before_reevaluation",
                "R6_REPLAY_PERMIT_PLAN_SCOPE_MISMATCH")
        return review

    def pair_binding(self, review, sides, qa):
        """同一运行配置、固定模型、独立业务对象及准确 Git 树，才可对照两次重放。"""
        subjects = review["binding"]["product_binding"]
        b, c = (sides[side]["basis"] for side in SIDES)
        specs = sides["baseline"]["seed"]["scenario_specs"]
        require(len(specs) == 2 and digest(specs) == digest(fresh_usage_specs(specs[0]["period_start"])) and
                digest(specs) == digest(sides["candidate"]["seed"]["scenario_specs"]) and b["platform"] == c["platform"],
                "R6_REPLAY_PERMIT_PAIR_FIXTURE_MISMATCH")
        require(all(b["model"][key] == c["model"][key] for key in
                    ("model", "outlet_image_id", "outlet_source_sha256", "max_calls", "max_output_tokens")),
                "R6_REPLAY_PERMIT_PAIR_MODEL_MISMATCH")
        require(b["experiment_id"] != c["experiment_id"] and b["candidate"]["deployment_id"] != c["candidate"]["deployment_id"] and
                all(b[key]["project"] != c[key]["project"] for key in ("experiment_access", "commercial_source")),
                "R6_REPLAY_PERMIT_PAIR_RESOURCES_REUSED")
        for field in ("customer_id", "invoice_id", "subscription_id", "conversation_id"):
            rows = [{str(row[field]) for row in sides[side]["seed"]["bindings"]["cases"]} for side in SIDES]
            require(not rows[0].intersection(rows[1]), "R6_REPLAY_PERMIT_PAIR_OBJECTS_REUSED")
        for side in SIDES:
            product = sides[side]["basis"]["candidate"]
            require(product["sut_commit"] == subjects[side]["commit"] and product["sut_tree"] == subjects[side]["tree"],
                    "R6_REPLAY_PERMIT_DEPLOYMENT_MISMATCH")
        return {"run_id": self.phase["run_id"], "plan_binding_digest": review["binding_digest"],
                "execution_config_digest": self.binding_digest, "qa_binding_digest": digest(qa), "executor_digest": executor_digest(),
                **{side: {"experiment_id": sides[side]["basis"]["experiment_id"], "candidate_sha": self.phase[side + "_sha"],
                          "deployment_binding_digest": digest(sides[side]["basis"]),
                          "model_call_cap": sides[side]["basis"]["model"]["max_calls"]} for side in SIDES}}

    def admit(self, *, activate_side=None):
        """首次准入检查两侧空态。资源有限时由受信操作员串行恢复已装配的专属部署。"""
        def inspect_pair():
            inspected = {}
            for side in SIDES:
                if activate_side is not None:
                    activate_side(side)
                inspected[side] = inspect_side(self.phase, side, fresh=True)
            return inspected

        with experiment_locks(self.phase):
            review = self.current_plan()
            attempt = attempt_directory()
            qa = qa_identity(self.phase, attempt)
            # 冻结文件只确定原许可的查找身份。新许可必须现场复核同一部署与两侧空态；
            # 已有许可只返回原记录，后续运行仍会逐步复核。两侧因此无需为查找身份多启动一轮。
            sides = {}
            for side in SIDES:
                directory = Path(self.phase[side]["directory"])
                sides[side] = {"basis": json.loads(read_private(directory / "candidate-binding.json"))["basis"],
                               "seed": json.loads(read_private(directory / "native/seed.json"))}
            binding = self.pair_binding(review, sides, qa)
            if self.store.find_binding(binding) is None:
                sides = inspect_pair()
                require(self.pair_binding(self.current_plan(), sides, qa) == binding, "R6_REPLAY_PERMIT_ADMISSION_DRIFT")
            permit = self.store.admit(binding, actor_ref=self.phase["actor_ref"], limits=self.phase["limits"],
                                      ttl_seconds=self.phase["ttl_seconds"])
            save_private(attempt / "admission.private.json", {"permit_id": str(permit["id"]), "accepted_plan": review,
                         "binding": binding, "qa_inputs": qa, "execution_observed": False})
        return {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                "admission_attempt": attempt.name, "business_executed": False, "final_eligible": False}

    def scoped_permit(self, permit_id):
        permit = self.store.snapshot(permit_id)["permit"]
        require(permit["binding"]["execution_config_digest"] == self.binding_digest and
                permit["binding_digest"] == digest(permit["binding"]), "R6_REPLAY_PERMIT_SCOPE_MISMATCH")
        return permit

    def run(self, permit_id, side):
        """获取原运行许可后，单侧推进固定受理与重放。不同侧按资源容量分别启动。"""
        with experiment_locks(self.phase):
            permit = self.scoped_permit(permit_id)
            qa = qa_identity(self.phase, attempt_directory())
            require(digest(qa) == permit["binding"]["qa_binding_digest"], "R6_REPLAY_PERMIT_QA_SOURCE_CHANGED")
            phase = GuardedPhaseExecution(side_args(self.phase, side), permits=self.store, permit_id=permit_id, side=side,
                                          fresh_authority=lambda: self.current_plan()["binding_digest"])
            runner = GuardedPostReplay(phase, self.extension_digest)
            report = runner.run()
            status = "NATIVE_REPLAY_TRIAL_INCOMPLETE" if report["result"] == "INCOMPLETE" else "NATIVE_REPLAY_TRIAL_SETTLED"
            return {"status": status, "side": side, "permit_id": str(permit_id), **report,
                    "independent_qa": "NOT_RUN", "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "status", "revoke"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--side", choices=SIDES)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and
            (args.action == "run") == (args.side is not None), "R6_REPLAY_PERMIT_COMMAND_INVALID")
    installation = GuardedReplayInstallation(args.config, check_resources=args.action in {"admit", "run"})
    if args.action == "admit":
        result = installation.admit()
    elif args.action == "run":
        result = installation.run(args.permit_id, args.side)
    else:
        permit = installation.scoped_permit(args.permit_id)
        if args.action == "revoke":
            installation.store.revoke(args.permit_id, actor_ref=installation.phase["actor_ref"])
            permit = installation.scoped_permit(args.permit_id)
        result = {"status": permit["status"], "permit_id": str(args.permit_id), "binding_digest": permit["binding_digest"],
                  "used": permit["used"], "release_authorized": False}
    print(json.dumps(result))
    return 2 if result.get("result") == "INCOMPLETE" else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"status": "NATIVE_REPLAY_PERMIT_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
