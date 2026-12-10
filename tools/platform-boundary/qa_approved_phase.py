#!/usr/bin/env python3
"""本地 SaaS 实验读取一份已由指定 QA 审过的绑定草案。

沿用版本固定的业务执行器、独立预检和许可账本。原 Agent STOP 及原评分保留。
启动器只能使用操作员安装的配置，候选目录和模型均无权选择授权来源。
"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

from execution_permits import ExecutionPermits, require
from guarded_phase import GuardedPhaseExecution, executor_digest
from phase_approval_history import verify_phase_approval_binding
from phase_evidence import digest, load_live, read_private
from phase_qa import run_checker
from phase_result_handoff import compare_observations, completed_side
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import (ROOT, SIDES, attempt_directory, experiment_locks, inspect_side,
                          load_config, pair_binding, qa_identity, side_args)
from phase_verification import completed_checker, result_document
from seed import save_private


INSTALLATION_FIELDS = {"schema_version", "phase_config_file", "review_config_file",
                       "workbench_dsn_file", "review_id", "expected_draft_digest"}
CONFIG_PATHS = ("phase_config_file", "review_config_file", "workbench_dsn_file")
WORKBENCH_FILES = ("apps/review-workbench/dist/phase-plan-admission-cli.js",
                   "apps/review-workbench/dist/phase-plan-source.js",
                   "apps/review-workbench/dist/phase-plan-reviews.js",
                   "packages/verify-runtime/dist/phase-handoff.js")
HASH = re.compile(r"^[a-f0-9]{64}$")


def side_plan(plan, side):
    """业务期望仍来自原规则。独立投影只给这一侧正确的主组/对照预测。"""
    forecast = plan.get("phase_control_forecast")
    return plan | {"control_relation": forecast[side]} if forecast else plan


def compare_phase_axes(plan, originals):
    """区分 B 内、C 内和对照跨版本。未完成时不从缺失观察推出相等。"""
    comparison = compare_observations(plan, originals)
    forecast = plan.get("phase_control_forecast")
    if forecast and comparison["status"] == "OBSERVED_PAIR":
        values = comparison["actual"]
        actual = {side: "SAME" if values[side]["main"] == values[side]["control"] else "DIFFERENT" for side in SIDES}
        actual["control_across_versions"] = "SAME" if values["baseline"]["control"] == values["candidate"]["control"] else "DIFFERENT"
        comparison["control_relation_matches"] = {side: actual[side] == forecast[side] for side in SIDES}
        comparison["phase_control_observations"] = {"actual": actual, "forecast_matches": {
            axis: relation == forecast[axis] for axis, relation in actual.items()}}
    return comparison


class ApprovedPhaseInstallation:
    """装配原预检、QA 决定和两侧固定版本。每次准入前重新读取实时决定和原草案。"""

    def __init__(self, filename, *, check_resources, permit_reader_dsn_file=None):
        settings = json.loads(read_private(filename, limit=65536))
        require(isinstance(settings, dict) and set(settings) == INSTALLATION_FIELDS and
                settings["schema_version"] == 1 and all(isinstance(settings[key], str) for key in INSTALLATION_FIELDS - {"schema_version"}) and
                all(HASH.fullmatch(settings[key]) for key in ("review_id", "expected_draft_digest")) and
                all(Path(settings[key]).is_absolute() for key in CONFIG_PATHS),
                "QA_PHASE_PRIVATE_INSTALLATION_INVALID")
        self.filename, self.settings = filename, settings
        self.phase_file = Path(settings["phase_config_file"])
        if permit_reader_dsn_file is not None:
            require(not check_resources, "QA_PHASE_RESULT_READER_IS_HISTORICAL")
            self.phase, self.result_phase = load_result_phase(self.phase_file, permit_reader_dsn_file)
            self.store = PhasePermitReader(permit_reader_dsn_file)
        else:
            self.phase = self.result_phase = load_config(self.phase_file, check_resources=check_resources)
            self.store = ExecutionPermits(read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip())
        self.config_digest = digest({"protocol": "QA_APPROVED_PHASE_V1", "installation": settings, "phase": self.phase})

    def current_plan(self, *, historical=False):
        """真实 QA 决定 → 重新编译原模型草案 → 当前允许进入原预检的一份可控计划。"""
        require(json.loads(read_private(self.filename, limit=65536)) == self.settings and
                json.loads(read_private(self.phase_file, limit=65536)) == self.phase,
                "QA_PHASE_INSTALLATION_CHANGED")
        settings = self.settings
        try:
            mode = ["--history"] if historical else []
            result = subprocess.run(["node", WORKBENCH_FILES[0], *mode, "--review-config", settings["review_config_file"],
                                     "--workbench-dsn-file", settings["workbench_dsn_file"], "--review-id", settings["review_id"],
                                     "--expected-draft-digest", settings["expected_draft_digest"]],
                                    cwd=ROOT, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")}, stdin=subprocess.DEVNULL,
                                    capture_output=True, timeout=25, check=False)
            require(result.returncode == 0 and len(result.stdout) <= 524288, "QA_PHASE_APPROVAL_UNAVAILABLE")
            approval = json.loads(result.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            require(False, "QA_PHASE_APPROVAL_UNAVAILABLE")
        expected_status = "SCOPED_PHASE_APPROVAL_HISTORY_REVALIDATED" if historical else "SCOPED_PHASE_APPROVAL_REVALIDATED"
        expected_scope = "HISTORICAL_OWNED_RESULTS_ONLY" if historical else "EXECUTION_ADMISSION_ONLY"
        require(isinstance(approval, dict) and approval.get("status") == expected_status and
                approval.get("handoff_scope") == expected_scope and approval.get("execution_authorized") is False and
                approval.get("release_authorized") is False and HASH.fullmatch(approval.get("binding_digest", "")),
                "QA_PHASE_APPROVAL_INVALID")
        origin = approval["binding"]
        plan = origin["draft"]
        require(origin["authority"] == "LOCAL_QA_REVIEWED_SCOPED_PHASE" and origin["review_id"] == settings["review_id"] and
                origin["draft_binding_digest"] == settings["expected_draft_digest"] and origin["reviewer_actor_id"] != self.phase["actor_ref"] and
                plan["run_id"] == self.phase["run_id"] and
                all(plan[side + "_sha"] == self.phase[side + "_sha"] for side in SIDES) and
                plan["plan"]["normative_assertion"]["authority_scope"] == "LOCAL_CALIBRATION",
                "QA_PHASE_APPROVAL_SCOPE_MISMATCH")
        adapter = digest({name: sha256((ROOT / name).read_bytes()).hexdigest()
                          for name in (*WORKBENCH_FILES, "tools/platform-boundary/qa_approved_phase.py")})
        # pair_binding 消费同一种计划形状。QA 决定与原接受或停止回执各有独立身份，
        # 读取准入交接不修改原 Run。
        return {"status": "ACCEPTED_PHASE_PLAN_REVALIDATED", "binding": plan,
                "binding_digest": digest({"authority": approval["binding_digest"], "adapter": adapter}),
                "approval": approval, "adapter_digest": adapter, "execution_authorized": False}

    def admit(self):
        """受信操作员确认当前批准后，先检查 B/C 与独立 QA，再原子登记唯一许可。"""
        directory = attempt_directory()
        with experiment_locks(self.phase):
            handoff = self.current_plan()
            qa = qa_identity(self.phase, directory)
            sides = {side: inspect_side(self.phase, side, fresh=False) for side in SIDES}
            binding = pair_binding(self.phase, handoff, sides, qa) | {"execution_config_digest": self.config_digest}
            previous = self.store.find_binding(binding)
            if previous is None:
                sides = {side: inspect_side(self.phase, side, fresh=True) for side in SIDES}
            checked = pair_binding(self.phase, self.current_plan(), sides, qa) | {"execution_config_digest": self.config_digest}
            require(checked == binding, "QA_PHASE_ADMISSION_DRIFT")
            permit = self.store.admit(binding, actor_ref=self.phase["actor_ref"], limits=self.phase["limits"],
                                      ttl_seconds=self.phase["ttl_seconds"])
            save_private(directory / "admission.private.json", {"permit_id": str(permit["id"]), "binding": binding,
                         "local_qa_handoff": handoff, "qa": qa, "preflight": sides if previous is None else None,
                         "replayed": previous is not None, "final_eligible": False})
        return {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                "attempt": directory.name, "business_executed": False, "final_eligible": False}

    def permit(self, permit_id):
        permit = self.store.snapshot(permit_id)["permit"]
        require(permit["binding"]["execution_config_digest"] == self.config_digest, "QA_PHASE_PERMIT_SCOPE_MISMATCH")
        return permit

    def verified_plan(self, binding, *, historical=False):
        handoff = self.current_plan(historical=historical)
        require(binding["executor_digest"] == executor_digest(), "QA_PHASE_EXECUTION_BASIS_CHANGED")
        return verify_phase_approval_binding(binding["plan_binding_digest"], handoff, historical=historical)

    def run(self, permit_id, side):
        """现时批准 → 独立运行 QA 版本预检 → 原 Runner 的逐步授权与对账。"""
        permit = self.permit(permit_id)
        directory = attempt_directory()
        try:
            with experiment_locks(self.phase):
                qa = qa_identity(self.phase, directory)
                require(digest(qa) == permit["binding"]["qa_binding_digest"], "QA_PHASE_CHECKER_CHANGED")
                executor = GuardedPhaseExecution(side_args(self.phase, side), permits=self.store, permit_id=permit_id,
                                                 side=side, fresh_authority=lambda: self.current_plan()["binding_digest"])
                result = executor.run()
            save_private(directory / "result.private.json", {"status": "OBSERVED", "result": result,
                         "permit_id": str(permit_id), "side": side, "final_eligible": False})
            return {"status": "OBSERVED", "permit_id": str(permit_id), "side": side, "attempt": directory.name,
                    "independent_qa": "NOT_RUN", "final_eligible": False}
        except Exception as error:
            save_private(directory / "result.private.json", {"status": "INCOMPLETE", "permit_id": str(permit_id), "side": side,
                         "error_code": getattr(error, "code", type(error).__name__)})
            raise

    def check(self, permit_id, side):
        """独立 Checker 只使用原动作与观察。崩溃恢复时回读原检查，保留 UNKNOWN。"""
        binding = self.permit(permit_id)["binding"]
        experiment = binding[side]["experiment_id"]
        with experiment_locks(self.phase):
            plan = side_plan(self.verified_plan(binding)["binding"]["plan"], side)
            request, provenance, snapshot = load_live(Path(self.phase[side]["directory"]),
                Path(self.phase["experiment_dsn_file"]), binding[side]["candidate_sha"],
                first_submit_policy=plan.get("first_submit_policy_digest"))
            require(request["basis"]["experiment_id"] == experiment and
                    digest(request["basis"]) == binding[side]["deployment_binding_digest"], "QA_PHASE_CHECK_DEPLOYMENT_MISMATCH")
            qa = qa_identity(self.phase, attempt_directory())
            require(digest(qa) == binding["qa_binding_digest"], "QA_PHASE_CHECKER_CHANGED")
            prior = self.store.action(permit_id, experiment, "verify.qa")
            attempt = prior["descriptor"]["attempt_id"] if prior else attempt_directory().name
            require(re.fullmatch(r"[a-f0-9]{32}", attempt or ""), "QA_PHASE_CHECK_ATTEMPT_INVALID")
            directory = ROOT / "artifacts/phase-review-executions" / attempt
            require(directory.resolve() == directory and directory.is_dir(), "QA_PHASE_CHECK_DIRECTORY_INVALID")
            action = self.store.reserve(permit_id, experiment, "verify.qa", pool="qa_checks", descriptor={
                "kind": "INDEPENDENT_PHASE_QA", "method": "READ_ONLY_CHECKER", "qa_binding_digest": digest(qa),
                "input_digest": digest(request), "attempt_id": attempt})
            try:
                if action["status"] == "RESERVED":
                    save_private(directory / "ledger-snapshot.private.json", snapshot)
                    save_private(directory / "qa-identity.private.json", qa)
                    save_private(directory / "evidence-provenance.private.json", provenance)
                    self.verified_plan(binding)
                    self.store.begin_dispatch(permit_id, action["id"])
                    run_checker(directory, qa["image_id"], request)
                verdict, receipt = completed_checker(directory, request, qa["image_id"])
            except Exception:
                current = self.store.action(permit_id, experiment, "verify.qa")
                if current["status"] in {"DISPATCHED", "UNKNOWN"}:
                    self.store.record_outcome(permit_id, action["id"], status="UNKNOWN",
                        receipt={"attempt_id": attempt, "source": "ORIGINAL_QA_COMPLETION_REQUIRED"})
                raise
            result = result_document(binding, permit_id, side, action, plan, request, verdict, receipt)
            self.store.record_outcome(permit_id, action["id"], status="COMPLETED",
                receipt={"attempt_id": attempt, "result_digest": digest(result), **receipt})
            save_private(directory / "phase-result.private.json", result)
        return {"status": result["scoped_result"], "permit_id": str(permit_id), "side": side, "attempt": attempt,
                "final_eligible": False}

    def results(self, permit_id):
        """只读重建两份独立原件。审批撤销后仍可核对之前已经结算的证据。"""
        with experiment_locks(self.phase):
            snapshot = self.store.snapshot(permit_id)
            permit = snapshot["permit"]
            binding = permit["binding"]
            require(binding["execution_config_digest"] == self.config_digest and permit["binding_digest"] == digest(binding),
                    "QA_PHASE_PERMIT_SCOPE_MISMATCH")
            handoff = self.verified_plan(binding, historical=True)
            plan = handoff["binding"]["plan"]
            directory = attempt_directory()
            qa = qa_identity(self.phase, directory)
            require(digest(qa) == binding["qa_binding_digest"], "QA_PHASE_CHECKER_CHANGED")
            originals = {side: completed_side(self.result_phase, snapshot, permit_id, side, side_plan(plan, side), qa) for side in SIDES}
            sides = {side: originals[side][0] for side in SIDES}
            comparison = compare_phase_axes(plan, sides)
            approved = handoff["approval"]["binding"]
            evidence = {"schema_version": 1, "kind": "PAIRED_PHASE_OBSERVATIONS", "run_id": binding["run_id"],
                "parent_bundle_digest": handoff["binding"]["bundle_digest"], "permit_id": str(permit_id),
                "permit_binding_digest": permit["binding_digest"], "plan_binding_digest": binding["plan_binding_digest"],
                "qa_binding_digest": binding["qa_binding_digest"], "baseline_sha": binding["baseline"]["candidate_sha"],
                "candidate_sha": binding["candidate"]["candidate_sha"], "plan": plan, "sides": sides, "comparison": comparison,
                "qa_follow_up": {side: originals[side][1] for side in SIDES},
                "plan_approval": {key: approved[key] for key in ("authority", "review_id", "decision_command_id", "draft_binding_digest")},
                "authority": "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS", "business_reexecuted": False,
                "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False}
            result = {"status": "PHASE_RESULT_HANDOFF_READY", "evidence": evidence, "evidence_digest": digest(evidence),
                      "plan_approval_authority": "LOCAL_QA_REVIEWED_SCOPED_PHASE",
                      "plan_approval_current_status": handoff["approval"]["approval_current_status"],
                      "execution_permission_current_status": permit["status"], "source_access": "REAUTHORIZED_FOR_THIS_READ_ONLY",
                      "original_qa_receipts_revalidated": True, "fresh_business_execution": False}
            output = directory / "paired-result.private.json"
            save_private(output, result)
        return {key: value for key, value in result.items() if key != "evidence"} | {
            "run_id": binding["run_id"], "comparison_status": comparison["status"], "output": str(output.relative_to(ROOT)),
            "output_sha256": sha256(output.read_bytes()).hexdigest(), "agent_coverage_updated": False,
            "final_eligible": False, "release_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "check", "results", "status", "revoke"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--side", choices=SIDES)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and
            (args.action in {"run", "check"}) == (args.side is not None) and
            (args.permit_reader_dsn_file is None or args.action == "results"), "QA_PHASE_COMMAND_INVALID")
    installation = ApprovedPhaseInstallation(args.config.absolute(), check_resources=args.action in {"admit", "run"},
                                             permit_reader_dsn_file=args.permit_reader_dsn_file)
    if args.action == "admit":
        result = installation.admit()
    elif args.action == "run":
        result = installation.run(args.permit_id, args.side)
    elif args.action == "check":
        result = installation.check(args.permit_id, args.side)
    elif args.action == "results":
        result = installation.results(args.permit_id)
    else:
        installation.permit(args.permit_id)
        if args.action == "revoke":
            installation.store.revoke(args.permit_id, actor_ref=installation.phase["actor_ref"])
        saved = installation.store.snapshot(args.permit_id)
        result = {"permit_id": str(args.permit_id), "status": saved["permit"]["status"], "used": saved["permit"]["used"],
                  "action_count": len(saved["actions"]), "final_eligible": False}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2)
