#!/usr/bin/env python3
"""受信操作员入口：实时计划 → 两侧实物预检 → 许可 → 单侧受控阶段执行。

该入口只消费 Agent 已接受的固定阶段计划，不能由 Agent 提供 URL、命令或凭据。
prepare/build/deploy 仍由独立的原平台工具完成；本入口不会隐式补建缺失资源。
模型计划、技术准入、独立 QA 判定与发布资格分别保存，不把它们互相替代。
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import json
from pathlib import Path
import re
from uuid import UUID, uuid4

from execution_permits import ExecutionPermits, require
from guarded_phase import GuardedPhaseExecution, executor_digest
from phase_evidence import digest, read_private
from phase_experiment import PhaseSource, bind_candidate, experiment_directory, private, product
from phase_observe import PhaseObserver
from phase_qa import fetch_bundle, reuse_checker
from pristine_submit import POLICY_DIGEST, observe_snapshot
from release_seed import fresh_usage_specs, phase_usage_recipe
from review_handoff import ROOT, load_handoff
from seed import save_private

SIDES = ("baseline", "candidate")
SIDE_KEYS = {"directory", "platform_repo", "platform_project", "product_repo", "access_id",
             "commercial_project", "rules_reader_config", "rules_repo", "rules_commit", "deployment"}
PATH_KEYS = {"directory", "platform_repo", "product_repo", "rules_reader_config", "rules_repo"}
CONFIG_KEYS = {"schema_version", "run_id", "baseline_sha", "candidate_sha", "runtime_dsn_file",
               "experiment_dsn_file", "source_reader_configs", "baseline", "candidate", "qa", "actor_ref", "limits", "ttl_seconds"}


def load_config(path, *, check_resources=True):
    """私有配置只允许登记过的参数名；秘密由独立配置文件加载，不接受内联 token。"""
    value = json.loads(read_private(path, limit=65536))
    require(isinstance(value, dict) and set(value) == CONFIG_KEYS and value["schema_version"] == 1,
            "PHASE_REVIEW_CONFIG_INVALID")
    require(str(UUID(value["run_id"])) == value["run_id"] and
            all(re.fullmatch(r"[a-f0-9]{40}", value[k] or "") for k in ("baseline_sha", "candidate_sha")),
            "PHASE_REVIEW_EXACT_VERSIONS_REQUIRED")
    require(isinstance(value["source_reader_configs"], list) and len(value["source_reader_configs"]) <= 4,
            "PHASE_REVIEW_SOURCE_CONFIG_INVALID")
    for key in (("runtime_dsn_file", "experiment_dsn_file") if check_resources else ("experiment_dsn_file",)):
        read_private(Path(value[key]), limit=16384)
    for side in SIDES:
        row = value[side]
        require(isinstance(row, dict) and set(row) == SIDE_KEYS, "PHASE_REVIEW_SIDE_CONFIG_INVALID")
        for key in PATH_KEYS:
            path_value = Path(row[key])
            require(path_value.is_absolute() and (not check_resources or
                    (path_value.resolve() == path_value and path_value.exists())),
                    "PHASE_REVIEW_EXISTING_ABSOLUTE_PATH_REQUIRED")
        require(Path(row["directory"]).parent == ROOT / "artifacts/phase-experiments",
                "PHASE_REVIEW_EXPERIMENT_SCOPE_INVALID")
    qa = value["qa"]
    require(isinstance(qa, dict) and set(qa) == {"repository", "commit", "reader_config", "checker_build"} and
            re.fullmatch(r"[a-f0-9]{40}", qa["commit"] or ""), "PHASE_REVIEW_QA_CONFIG_INVALID")
    return value


def side_args(config, side):
    """只装配既有 PhaseExecution 的固定参数；不传透任意额外命令行或故障注入。"""
    return argparse.Namespace(**{k: Path(v) if k in PATH_KEYS else v for k, v in config[side].items()},
                              ledger_dsn_file=Path(config["experiment_dsn_file"]), interrupt_after=None)


@contextmanager
def experiment_locks(config):
    """与旧准备/执行 CLI 共用同一锁；按路径排序，避免 B/C 相反顺序死锁。"""
    with ExitStack() as stack:
        for directory in sorted(Path(config[side]["directory"]) for side in SIDES):
            directory = experiment_directory(directory)
            lock = stack.enter_context((directory / ".preparation.lock").open("a"))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def current_plan(config):
    """重读 Run 的一致性快照并重编译；磁盘交接件和历史 ACL 不具备执行权。"""
    return load_handoff(Path(config["runtime_dsn_file"]), config["run_id"], config["baseline_sha"],
                        config["candidate_sha"], [Path(p) for p in config["source_reader_configs"]])


def qa_identity(config, directory):
    """准入与每次恢复都重新读取 QA 五份原件和 ACL，再核验固定镜像。

    只复用准确构建，不复用旧 verdict；来源故障或工具漂移时不继续派发业务。
    完整回执留在私有目录，许可只绑定稳定身份摘要，不包含 token/访问码。
    """
    qa = config["qa"]
    publication = fetch_bundle(Path(qa["repository"]), qa["commit"], Path(qa["reader_config"]), directory)
    build = reuse_checker(directory, qa["commit"], Path(qa["checker_build"]))
    return {"publication": publication, "image_id": build["image_id"], "inputs": build["inputs"]}


def inspect_side(config, side, *, fresh):
    """身份与实际初态分开核对；已有 candidate-binding 文件不能代替当前空态。"""
    args = side_args(config, side)
    bind_candidate(args)
    basis = private(args.directory / "candidate-binding.json")["basis"]
    seed = private(args.directory / "native/seed.json")
    require(basis["experiment_id"] == args.directory.name and basis["candidate"]["sut_commit"] == config[side + "_sha"],
            "PHASE_REVIEW_DEPLOYED_VERSION_MISMATCH")
    require(seed["run_id"] == args.directory.name and seed.get("history_reuse") is None and
            {c["label"] for c in seed["bindings"]["cases"]} == {"late_usage", "post_claim_usage"} and
            len(seed["bindings"]["cases"]) == 2, "PHASE_REVIEW_FRESH_PROFILE_REQUIRED")
    observation = None
    snapshots = None
    if fresh:
        observer = PhaseObserver(args.directory, product.registered_directory(args.deployment), args.platform_repo, basis)
        counts = observer.counts()
        require(set(counts) == {"jobs", "deliveries", "model_calls"} and all(isinstance(v, list) for v in counts.values())
                and not any(counts.values()), "PHASE_REVIEW_PRODUCT_ALREADY_USED")
        # Job、交付和模型计数是另一个初态条件。快照通过工单范围的只读查询确认。
        snapshots = {case["label"]: observe_snapshot(observer, case) for case in seed["bindings"]["cases"]}
        require(all(row["snapshot_present"] is False for row in snapshots.values()), "PHASE_REVIEW_FIRST_SUBMIT_SNAPSHOT_EXISTS")
        source = PhaseSource(args)
        require(not source.state.get("usage_dispatches") and not source.state.get("usage_completions"),
                "PHASE_REVIEW_SOURCE_ALREADY_ADVANCED")
        # GET 观察保留新身份；没有 POST、模型调用或把历史 READY 当成当前 READY。
        observation = {label: source.observe_initial_state(label, observation_id="admission-" + uuid4().hex)
                       for label in ("late_usage", "post_claim_usage")}
        require(all(row["status"] == "READY" for row in observation.values()), "PHASE_REVIEW_INITIAL_STATE_CHANGED")
    return {"basis": basis, "seed": seed, "initial_observations": observation, "first_submit_observations": snapshots}


def pair_binding(config, handoff, sides, qa):
    """同一受信平台和模型、不同业务对象/访问入口/部署，才是可解释的 B/C 对照。

    这里只检查实验可比性和计划身份，不替模型改预期，也不裁决业务正确性。
    原生 customer/invoice/subscription/conversation 不允许在两侧串用。
    """
    require(handoff.get("status") == "ACCEPTED_PHASE_PLAN_REVALIDATED" and
            handoff["binding"]["run_id"] == config["run_id"] and
            all(handoff["binding"][side + "_sha"] == config[side + "_sha"] for side in SIDES),
            "PHASE_REVIEW_HANDOFF_MISMATCH")
    plan = handoff["binding"]["plan"]
    require({plan["main_case"], plan["control_case"]} == {"late_usage", "post_claim_usage"} and
            plan["contract_ref"] == "phase-review-plan.v2", "PHASE_REVIEW_PLAN_NOT_IMPLEMENTED")
    recipe = phase_usage_recipe()
    require(plan.get("fixture_digest") == digest(recipe), "PHASE_REVIEW_FIXTURE_IDENTITY_MISMATCH")
    require(plan.get("first_submit_policy_digest") == POLICY_DIGEST, "PHASE_REVIEW_FIRST_SUBMIT_POLICY_MISMATCH")
    b, c = (sides[s]["basis"] for s in SIDES)
    specs = sides["baseline"]["seed"]["scenario_specs"]
    require(b["platform"] == c["platform"] and digest(specs) == digest(sides["candidate"]["seed"]["scenario_specs"]),
            "PHASE_REVIEW_PAIR_ENVIRONMENT_MISMATCH")
    # 两侧相等只能说明对照用了同一输入。要使计划假设可复核，还须匹配计划绑定的正式 fixture。
    require(isinstance(specs, list) and len(specs) == 2 and isinstance(specs[0], dict) and
            digest(specs) == digest(fresh_usage_specs(specs[0].get("period_start"))),
            "PHASE_REVIEW_FIXTURE_INPUT_DRIFT")
    for field in ("model", "outlet_image_id", "outlet_source_sha256", "max_calls", "max_output_tokens"):
        require(b["model"][field] == c["model"][field], "PHASE_REVIEW_PAIR_MODEL_MISMATCH")
    require(b["experiment_id"] != c["experiment_id"] and b["candidate"]["deployment_id"] != c["candidate"]["deployment_id"] and
            b["experiment_access"]["project"] != c["experiment_access"]["project"] and
            b["commercial_source"]["project"] != c["commercial_source"]["project"], "PHASE_REVIEW_PAIR_RESOURCES_REUSED")
    for field in ("customer_id", "invoice_id", "subscription_id", "conversation_id"):
        ids = [{str(row[field]) for row in sides[s]["seed"]["bindings"]["cases"]} for s in SIDES]
        require(not ids[0].intersection(ids[1]), "PHASE_REVIEW_PAIR_OBJECTS_REUSED")
    return {"run_id": config["run_id"], "plan_binding_digest": handoff["binding_digest"],
            "execution_config_digest": digest(config), "qa_binding_digest": digest(qa), "executor_digest": executor_digest(),
            **{side: {"experiment_id": sides[side]["basis"]["experiment_id"], "candidate_sha": config[side + "_sha"],
                      "deployment_binding_digest": digest(sides[side]["basis"]),
                      "model_call_cap": sides[side]["basis"]["model"]["max_calls"]} for side in SIDES}}


def attempt_directory():
    directory = ROOT / "artifacts/phase-review-executions" / uuid4().hex
    directory.mkdir(mode=0o700, parents=True)
    return directory


def admit(config, store):
    """所有预检通过才登记许可；身份幂等重放返回原许可，不要求实验退回初态。"""
    directory = attempt_directory()
    with experiment_locks(config):
        handoff = current_plan(config)
        qa = qa_identity(config, directory)
        sides = {side: inspect_side(config, side, fresh=False) for side in SIDES}
        binding = pair_binding(config, handoff, sides, qa)
        # 先查固定绑定，防止完成后重复 admit 因空态检查误判。这个路径绝不续期。
        existing = store.find_binding(binding)
        if existing is None:
            sides = {side: inspect_side(config, side, fresh=True) for side in SIDES}
            require(pair_binding(config, current_plan(config), sides, qa) == binding, "PHASE_REVIEW_PREFLIGHT_DRIFT")
        permit = store.admit(binding, actor_ref=config["actor_ref"], limits=config["limits"], ttl_seconds=config["ttl_seconds"])
        save_private(directory / "admission.private.json", {"permit_id": str(permit["id"]), "binding": binding,
            "handoff": handoff, "qa": qa, "preflight": sides if existing is None else None,
            "replayed": existing is not None, "final_eligible": False})
    return {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
            "attempt": directory.name, "business_executed": False, "final_eligible": False}


def run_side(config, store, permit_id, side):
    """每次只执行明确的一侧；重启靠原账本恢复，UNKNOWN 不自动重发。

    单侧完整运行仍只是业务观察；独立 QA 入口必须从原 PG 账本重新组装证据。
    许可与原账本控制副作用；本地 attempt 只用于审计，不能授予恢复权限。
    """
    permit = store.snapshot(permit_id)["permit"]
    require(permit["binding"]["execution_config_digest"] == digest(config), "PHASE_REVIEW_CONFIG_CHANGED")
    directory = attempt_directory()
    save_private(directory / "attempt.private.json", {"permit_id": str(permit_id), "side": side,
                 "configuration_digest": digest(config), "status": "PREPARING"})
    try:
        with experiment_locks(config):
            qa = qa_identity(config, directory)
            require(digest(qa) == permit["binding"]["qa_binding_digest"], "PHASE_REVIEW_QA_CHANGED")
            execution = GuardedPhaseExecution(side_args(config, side), permits=store, permit_id=permit_id, side=side,
                                             fresh_authority=lambda: current_plan(config)["binding_digest"])
            result = execution.run()
        save_private(directory / "result.private.json", {"status": "OBSERVED", "result": result, "qa_tool": qa,
                     "permit_id": str(permit_id), "side": side, "final_eligible": False})
        return {"attempt": directory.name, "permit_id": str(permit_id), "side": side, **result, "independent_qa": "NOT_RUN"}
    except Exception as error:
        save_private(directory / "result.private.json", {"status": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__),
                     "permit_id": str(permit_id), "side": side, "replay_policy": "QUERY_ORIGINAL_LEDGER_NO_NEW_OPERATION_KEY"})
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "check", "results", "status", "revoke"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id")
    parser.add_argument("--side", choices=SIDES)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and
            (args.action in {"run", "check"}) == (args.side is not None), "PHASE_REVIEW_COMMAND_INVALID")
    config = load_config(args.config, check_resources=args.action in {"admit", "run"})
    store = ExecutionPermits(read_private(Path(config["experiment_dsn_file"]), limit=16384).decode().strip())
    if args.action == "admit":
        result = admit(config, store)
    else:
        permit = store.snapshot(args.permit_id)["permit"]
        require(permit["binding"]["execution_config_digest"] == digest(config), "PHASE_REVIEW_CONFIG_CHANGED")
        if args.action == "run":
            result = run_side(config, store, args.permit_id, args.side)
        elif args.action == "check":
            from phase_verification import check_side
            result = check_side(config, store, args.permit_id, args.side)
        elif args.action == "results":
            from phase_result_handoff import result_handoff
            result = result_handoff(config, store, args.permit_id)
        else:
            # 撤销/状态不依赖来源 ACL、模型服务或 Docker 在线；不能因依赖故障失去止损入口。
            if args.action == "revoke":
                store.revoke(args.permit_id, actor_ref=config["actor_ref"])
            state = store.snapshot(args.permit_id)
            result = {"permit_id": str(permit["id"]), "status": state["permit"]["status"], "used": state["permit"]["used"],
                      "limits": state["permit"]["limits"], "action_count": len(state["actions"]), "final_eligible": False}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2)
