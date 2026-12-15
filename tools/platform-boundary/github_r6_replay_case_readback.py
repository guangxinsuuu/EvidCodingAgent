"""从同一已关闭复验许可逐工况核对证据，允许已成立的局部反例与其他缺项并存。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

from github_r6_replay_recheck import GitHubReplayRepairRecheck
from github_r6_replay_observation_settlement import observation_receipt
from guarded_phase import step_pool
from phase_action_settlement import completed_original
from phase_evidence import digest, read_private, require
from phase_review import SIDES
from saas_r6_guarded_replay import POST_ACTIONS, replay_step_pool
from saas_r6_post_reevaluation_originals import ReplayLedgerReader, read_case
from saas_r6_post_reevaluation_replay import PROFILE, SCOPE_KEYS, completed_job
from saas_r6_replay_settlement import replay_original


CASES = ("late_usage", "post_claim_usage")
BASE_STAGES = ("initial", "submit", "dispatch", "aggregate", "receive", "reconcile", "seal", "retry", "reevaluate", "observe.old")


def case_verdict(baseline, candidate):
    """任一侧缺观测或基线未守约时，这一对照不能归为候选退化。其余工况单独计算。"""
    if baseline["status"] != "SCOPED_PRESERVED" or baseline["before_reevaluation"] is not True:
        return "INCONCLUSIVE"
    if candidate["before_reevaluation"] is False:
        return "COUNTEREXAMPLE"
    if candidate["before_reevaluation"] is not True:
        return "INCONCLUSIVE"
    return {"SCOPED_PRESERVED": "PRESERVED", "SCOPED_COUNTEREXAMPLE": "COUNTEREXAMPLE"}.get(candidate["status"], "INCONCLUSIVE")


def verified_actions(ledger, expected, actions, extension, permit_id):
    """只接受本侧许可里真实结算的操作，按原请求与磁盘原件重建回执。其他未结算操作仍会阻止所属工况作结。"""
    experiment = expected["experiment_id"]
    snapshot = {"experiment": ledger.experiments[experiment],
                "operations": [row for (identity, _), row in ledger.operations.items() if identity == experiment]}
    verified, unsettled, seen = {}, set(), set()
    for action in actions:
        if action["experiment_id"] != experiment or action["purpose"] != "EXECUTE":
            continue
        key = action["operation_key"]
        is_post = key.startswith("post-replay.")
        name = key.removeprefix("post-replay.")
        label = name.partition(".")[0]
        descriptor = action["descriptor"]
        pool_for = replay_step_pool if is_post else step_pool
        require(label in CASES and name not in seen and action["permit_id"] == permit_id and
                action["target_id"] is None and action["units"] == 1 and action["descriptor_digest"] == digest(descriptor) and
                descriptor["basis_digest"] == expected["deployment_binding_digest"] and
                action["pool"] == pool_for(name, descriptor["kind"], descriptor["effect"]), "REPLAY_CASE_ACTION_SCOPE_CHANGED")
        seen.add(name)
        if action["status"] != "COMPLETED":
            unsettled.add(label)
            continue
        if is_post:
            receipt = replay_original(ledger, expected, action, extension)
            identity = action["descriptor"]["replay_trial_id"]
        else:
            receipt = completed_original(snapshot, expected, action, ledger.directory)
            identity = experiment
            if receipt is not None and (action["receipt"] or {}).get("format") == "OBSERVATION_EVIDENCE_INDEX_V1":
                receipt = observation_receipt(action, receipt)
        require(receipt is not None and receipt == action["receipt"], "REPLAY_CASE_ACTION_RECEIPT_CHANGED")
        verified[name] = ledger.operations[(identity, name)]
    return verified, unsettled


def observed_jobs(phase, cases, actions):
    """从同一部署的独立原生观察认领 Job。只在租户、发票、会话和版本都相符时标为另一工况的 Job。"""
    result = {}
    for case in cases:
        label = case["label"]
        for role in ("j1", "j2"):
            for key, op in actions.items():
                facts = op["result"]
                if not key.startswith(label + ".observe." + role + ".") or not completed_job(facts):
                    continue
                job = facts["requested_job_id"]
                require(facts["experiment_id"] == phase.experiment and facts["candidate_sha"] == phase.basis["candidate"]["sut_commit"] and
                        facts["scope"] == {field: case[field] for field in SCOPE_KEYS} and facts["result"]["job"]["job_id"] == job and
                        result.get(job, (label, role)) == (label, role), "REPLAY_CASE_JOB_OWNER_CHANGED")
                result[job] = (label, role)
    return result


def job_role(job, owners, label):
    found = owners.get(job)
    if found is None:
        return "OTHER_UNATTRIBUTED_JOB"
    case, role = found
    return role.upper() if case == label else "OTHER_CASE_" + role.upper()


def original_case(phase, case, trial, verified, unsettled, jobs):
    """先绑定早期 HTTP 重试，再审查后置 J2。缺一阶段保留 null 和最后的可信观察。"""
    label = case["label"]
    rows = {key[len(label)+1:]: row for key, row in verified.items() if key.startswith(label + ".")}
    before, before_role = None, None
    if "submit" in rows and "retry" in rows:
        first = phase.ledger.completed(phase.experiment, label + ".submit", "PRODUCT_REQUEST", "WRITE")
        early = phase.ledger.completed(phase.experiment, label + ".retry", "PRODUCT_REQUEST", "WRITE")
        require(first["request"] == early["request"] and first["updated_at"] <= early["created_at"], "REPLAY_CASE_EARLY_CONTROL_CHANGED")
        reply = early["result"].get("response") or {}
        original = first["result"].get("response") or {}
        if (early["result"]["status"] == first["result"]["status"] == 202 and isinstance(original.get("job_id"), str) and
                isinstance(reply.get("job_id"), str) and type(reply.get("reused")) is bool):
            before = reply["reused"] and reply["job_id"] == original["job_id"]
            # 即便 Job 观察尚未完成，原受理与重放两个 HTTP 回执仍能直接证明同一 Job ID。
            before_role = "J1" if reply["job_id"] == original["job_id"] else job_role(reply["job_id"], jobs, label)
    gaps = []
    for stage in BASE_STAGES:
        if not any(key == stage or key.startswith(stage + ".") for key in rows):
            gaps.append(stage)
    for stage in ("observe.j1", "observe.j2"):
        if not any(key.startswith(stage + ".") and completed_job(row["result"]) for key, row in rows.items()):
            gaps.append(stage)
    gaps.extend(stage for stage in POST_ACTIONS if stage not in rows)
    if label in unsettled:
        gaps.append("unsettled_permit_action")
    if before is None:
        gaps.append("early_http_control")
    observation = {"case": label, "before_reevaluation": before, "after_reevaluation": None,
                   "early_job_role": before_role, "observed_job_role": None,
                   "failed_checks": ["early_retry_reuses_original_job"] if before is False else [], "gaps": gaps,
                   "receipt_set_sha256": digest({key: [row["operation_id"], digest(row["result"])] for key, row in rows.items()})}
    if gaps:
        return {**observation, "status": "INCOMPLETE"}
    observed, _ = read_case(phase, case, trial)
    late = rows["retry_after_reevaluation"]
    require(rows["reevaluate"]["created_at"] >= rows["retry"]["updated_at"] and
            rows["submit"]["request"] == late["request"]["request"] and observed["operation_ref"] == late["operation_id"],
            "REPLAY_CASE_POST_CONTROL_CHANGED")
    if observed["status"] == "INCOMPLETE":
        return {**observation, "status": "INCOMPLETE", "gaps": [observed["gap"]]}
    failed = sorted(key for key, value in observed["checks"].items() if value is False)
    if not observed["no_new_jobs_deliveries_or_model_calls"]:
        failed.append("no_new_jobs_deliveries_or_model_calls")
    role = job_role(late["result"]["response"]["job_id"], jobs, label)
    require(observed["observed_job_role"] == (role if role in {"J1", "J2"} else "UNRESOLVED") and
            observed["status"] == ("SCOPED_COUNTEREXAMPLE" if failed else "SCOPED_PRESERVED"), "REPLAY_CASE_POST_RESULT_CHANGED")
    failed = observation["failed_checks"] + failed
    return {**observation, "status": "SCOPED_COUNTEREXAMPLE" if failed else "SCOPED_PRESERVED", "observed_job_role": role,
            "after_reevaluation": observed["checks"]["ordinary_retries_reuse_original_job"], "failed_checks": failed}


def read_side(controller, permit, actions, side, reader_dsn):
    directory = Path(controller.phase[side]["directory"])
    basis = json.loads(read_private(directory / "candidate-binding.json"))["basis"]
    signed = permit["binding"][side]
    git = controller.candidates[side]
    require(basis["experiment_id"] == directory.name == signed["experiment_id"] and digest(basis) == signed["deployment_binding_digest"]
            and basis["candidate"]["sut_commit"] == git["commit"] == signed["candidate_sha"] and
            basis["candidate"]["sut_tree"] == git["tree"], "REPLAY_CASE_DEPLOYMENT_CHANGED")
    seed_bytes = read_private(directory / "native/seed.json")
    require(sha256(seed_bytes).hexdigest() == basis["native_seed_sha256"], "REPLAY_CASE_SEED_CHANGED")
    seed = json.loads(seed_bytes)
    trial = "r6-replay-" + digest([directory.name, basis])[:24]
    ledger = ReplayLedgerReader(reader_dsn, directory.name, trial, directory)
    expected_inputs = {directory.name: {"scenario_specs": seed["scenario_specs"], "plan_version": "KNOWN_PHASE_SEQUENCE_V1"},
                       trial: {"original_experiment_id": directory.name, "profile": PROFILE, "executor_sha256": controller.extension_digest}}
    require(sorted(c["label"] for c in seed["bindings"]["cases"]) == list(CASES) and
            all(row["candidate"] == basis["candidate"] and row["configuration"] == basis and row["inputs"] == expected_inputs[name]
                and all(row[key + "_sha256"] == digest(row[key]) for key in ("candidate", "configuration", "inputs"))
                for name, row in ledger.experiments.items()), "REPLAY_CASE_REGISTRATION_CHANGED")
    rows, unsettled = verified_actions(ledger, signed, actions, controller.extension_digest, permit["id"])
    phase = SimpleNamespace(experiment=directory.name, basis=basis, ledger=ledger)
    cases = sorted(seed["bindings"]["cases"], key=lambda c: c["label"])
    jobs = observed_jobs(phase, cases, rows)
    observations = [original_case(phase, case, trial, rows, unsettled, jobs) for case in cases]
    return {**git, "trial_id": trial, "originals_sha256": digest(observations), "scenario_specs_sha256": digest(seed["scenario_specs"]),
            "recorded_executor_sha256": controller.extension_digest, "observations": observations}


def read_cases(config, permit_id, reader):
    """只读入口重用原封存/审批核验；同一受信数据库里的一侧或一案缺证，不会替其他工况生成事实。"""
    controller = GitHubReplayRepairRecheck(config, check_resources=False, permit_reader=reader)
    plan = controller.current_plan()
    permit = controller.scoped_permit(permit_id)
    snapshot = controller.store.snapshot(permit_id)
    require(permit == snapshot["permit"] and permit["status"] == "REVOKED" and str(permit_id) != controller.original["execution_permit_id"] and
            permit["binding"]["plan_binding_digest"] == plan["binding_digest"] and permit["binding"]["run_id"] == controller.phase["run_id"],
            "REPLAY_CASE_SETTLED_PERMIT_REQUIRED")
    dsn = read_private(reader, limit=16384).decode().strip()
    sides = {side: read_side(controller, permit, snapshot["actions"], side, dsn) for side in SIDES}
    b, c = sides["baseline"], sides["candidate"]
    require(b["scenario_specs_sha256"] == c["scenario_specs_sha256"] and b["trial_id"] != c["trial_id"], "REPLAY_CASE_PAIR_CHANGED")
    verdicts = {label: case_verdict(b["observations"][n], c["observations"][n]) for n, label in enumerate(CASES)}
    body = {"schema_version": 1, "status": "SEALED_REPAIR_CASES_READ_FROM_NATIVE_ORIGINALS", "run_id": controller.phase["run_id"],
            "accepted_plan_binding_sha256": plan["binding_digest"], "baseline_sha": b["commit"], "candidate_sha": c["commit"],
            "sides": sides, "case_verdicts": verdicts, "scope": "GUARDED_NATIVE_REPAIR_CASE_COMPARISON",
            "repair_subject_sha256": controller.subject_digest, "repair_input": controller.custody["repair_input"],
            "source_finding": controller.subject["retained_obligation"]["finding_ref"], "original_comparison_sha256": controller.original["readback_sha256"],
            "source_approval_sha256": controller.subject["reviewed_object_digest"], "execution_permit_id": str(permit_id),
            "execution_permit_binding_sha256": permit["binding_digest"], "execution_permission_now": permit["status"],
            "used": permit["used"], "current_candidate_coverage": [], "release_authorized": False, "final_eligible": False}
    return {**body, "readback_sha256": digest(body)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", required=True, type=UUID)
    parser.add_argument("--permit-reader-dsn-file", required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(read_cases(args.config, args.permit_id, args.permit_reader_dsn_file)))
    except Exception as error:
        print(json.dumps({"status": "REPLAY_CASE_READ_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
