#!/usr/bin/env python3
"""从 GitHub 审批后的本机封存候选准入独立 B/C1 实验。"""
from __future__ import annotations

import argparse
from contextlib import nullcontext
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from uuid import NAMESPACE_URL, UUID, uuid5

from execution_permits import ExecutionPermits, require
from github_approved_phase import GitHubApprovedPhaseInstallation
from github_phase_result_witness import admission_witness
import native_platform_diagnosis
import phase_approval_history
from phase_action_settlement import settle_action
from phase_evidence import digest, read_private
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import ROOT, SIDES, attempt_directory, experiment_locks, inspect_side, load_config, pair_binding, qa_identity
from saas_r6_repair_recheck import ACTOR, SCOPE_PATH, SaasAdmissionRepairRecheck
from seed import save_private

CUSTODY = ROOT / "apps/review-workbench/dist/github-repair-custody.js"
FIELDS = {"schema_version", "phase_config_file", "repair_ticket_file", "original_permit_reader_dsn_file"}


class GitHubRepairRecheckPermits(ExecutionPermits):
    """每份封存 C1 票至多登记一组 B/C1，避免换实验对象重新领取执行预算。"""

    def has_run(self, run_id):
        with self.connect() as conn:
            return conn.execute(self.q("SELECT 1 FROM {s}.permits WHERE binding->>'run_id'=%s LIMIT 1"),
                                (run_id,)).fetchone() is not None

    def admit(self, binding, *, actor_ref, limits, ttl_seconds):
        # 准入按确定性 Run 串行。真正写入、限额和幂等仍由父类在原事务中完成。
        with self.connect() as conn:
            conn.execute("SET LOCAL lock_timeout = '5s'")
            conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 196513))",
                         ("egap:github-r6-recheck:" + str(UUID(binding["run_id"])),))
            existing = conn.execute(self.q("SELECT binding_digest FROM {s}.permits "
                                           "WHERE binding->>'run_id'=%s LIMIT 2"), (binding["run_id"],)).fetchall()
            require(not existing or (len(existing) == 1 and existing[0]["binding_digest"] == digest(binding)),
                    "GITHUB_R6_RECHECK_RUN_ALREADY_BOUND")
            return super().admit(binding, actor_ref=actor_ref, limits=limits, ttl_seconds=ttl_seconds)


class GitHubR6RepairRecheck(SaasAdmissionRepairRecheck):
    """只替换原始审批和候选来源。实际阶段 Runner、配对预检和独立 Checker 沿用原实现。"""

    def __init__(self, filename, *, check_resources, permit_reader_dsn_file=None):
        self.filename = filename
        self.settings = settings = json.loads(read_private(filename, limit=65536))
        require(isinstance(settings, dict) and set(settings) == FIELDS and settings["schema_version"] == 1 and
                all(isinstance(settings[key], str) and Path(settings[key]).is_absolute()
                    for key in FIELDS - {"schema_version"}), "GITHUB_R6_RECHECK_CONFIG_INVALID")
        self.phase_file, self.ticket_file = map(Path, (settings["phase_config_file"], settings["repair_ticket_file"]))
        require(permit_reader_dsn_file is None or not check_resources, "GITHUB_R6_RECHECK_READER_IS_HISTORICAL")
        if permit_reader_dsn_file is not None:
            self.phase, self.result_phase = load_result_phase(self.phase_file, permit_reader_dsn_file)
        else:
            self.phase = self.result_phase = load_config(self.phase_file, check_resources=check_resources)
        self.ticket_bytes = read_private(self.ticket_file, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        require(isinstance(ticket, dict) and set(ticket) == {"classification", "subject", "subject_digest",
                "verified_git_repository", "original_phase_file", "original_permit_id", "workbench_dsn_file"} and
                ticket["classification"] == "LOCAL_LIVE_CODEX_SAAS_R6_RECHECK", "GITHUB_R6_RECHECK_TICKET_INVALID")
        self.subject, self.subject_digest = ticket["subject"], ticket["subject_digest"]
        require(self.subject.get("schema_version") == 1 and self.subject.get("kind") == "LOCAL_REPAIR_RECHECK_SOURCE" and
                self.subject.get("provider_mode") == "live" and self.subject.get("github_origin") and
                self.subject["source"]["changed_paths"] == [SCOPE_PATH] and digest(self.subject) == self.subject_digest and
                self.subject.get("current_candidate_coverage") == [] and all(self.subject.get(flag) is False for flag in
                ("execution_authorized", "final_eligible", "release_authorized")), "GITHUB_R6_RECHECK_SUBJECT_INVALID")
        self.repository = self.check_custody()["repository"]
        self.origin = self.subject["github_origin"]
        self.original = GitHubApprovedPhaseInstallation(Path(ticket["original_phase_file"]), check_resources=False,
                                                        permit_reader_dsn_file=Path(settings["original_permit_reader_dsn_file"]))
        self.original_permit = UUID(ticket["original_permit_id"])
        self.original_binding = self.original.store.snapshot(self.original_permit)["permit"]["binding"]
        original = self.original.originals(self.original_permit)
        evidence, retained = original["evidence"], self.subject["retained_obligation"]
        witness = admission_witness(original, self.original.result_phase)
        plan = evidence["plan"]
        baseline, repair_input, candidate = (self.subject["source"][key] for key in ("comparison_baseline", "repair_input", "candidate"))
        self.candidates = {"baseline": baseline, "candidate": candidate}
        # App 把 GitHub 原件投影为结果 Worker 输入。独立重算该投影，保留原见证的确切指纹。
        projected = {**evidence, "authority": "LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS", "transition_review": witness,
                     "plan_approval": {**evidence["plan_approval"], "github_native_evidence_digest": original["evidence_digest"]}}
        require(original["execution_permission_current_status"] == "REVOKED" and witness is not None and
                retained["source_result_protocol"] == "saas-reevaluation-admission-v1" and
                plan["requirement_ref"] == "R6" and len({row["commit"] for row in (baseline, repair_input, candidate)}) == 3 and
                self.origin["native_evidence_digest"] == original["evidence_digest"] and
                evidence["run_id"] == self.subject["original_plan_run_id"] and
                evidence["github_source"] == self.origin["task"]["source"] and
                self.origin["task"]["comparison"]["baseline"] == baseline and self.origin["task"]["comparison"]["candidate"] == repair_input and
                evidence["baseline_sha"] == baseline["commit"] and evidence["candidate_sha"] == repair_input["commit"] and
                retained["original_evidence_digest"] == digest(projected) and retained["admission_witness_digest"] == witness["witness_digest"] and
                retained["original_plan_binding_digest"] == evidence["plan_binding_digest"] and
                retained["acceptance_assertion"] == plan["normative_assertion"] and
                all(retained[key] == plan[key] for key in ("requirement_ref", "obligation_ref", "observation_field", "expected_value",
                                                         "main_case", "control_case")), "GITHUB_R6_RECHECK_ORIGINAL_SCOPE_CHANGED")
        self.run_id = str(uuid5(NAMESPACE_URL, "egap.saas/github-r6-repair-recheck/1/" + self.subject_digest))
        require(self.phase["run_id"] == self.run_id and self.phase["actor_ref"] == ACTOR and
                all(self.phase[side + "_sha"] == self.candidates[side]["commit"] for side in SIDES) and
                self.phase["qa"] == self.original.phase["qa"] and self.phase["limits"] == self.original.phase["limits"] and
                self.phase["ttl_seconds"] <= self.original.phase["ttl_seconds"], "GITHUB_R6_RECHECK_EXECUTION_SCOPE_CHANGED")
        self.plan = {key: value for key, value in plan.items() if key not in ("phase_control_forecast", "planning_semantics")}
        self.plan.update(baseline_sha=baseline["commit"], candidate_sha=candidate["commit"],
                         expected_baseline="true", expected_candidate="true", control_relation="SAME")
        self.origin_plan_digest = evidence["plan_binding_digest"]
        trusted_files = (Path(__file__), Path(__file__).with_name("saas_r6_repair_recheck.py"),
                         Path(native_platform_diagnosis.__file__), Path(phase_approval_history.__file__),
                         CUSTODY, CUSTODY.with_name("repair-saas-custody.js"), CUSTODY.with_name("github-repair-source.js"))
        self.config_digest = digest({"settings": settings, "phase": self.phase, "subject": self.subject_digest,
                                     "original_config": self.original.config_digest, "recheck_code": {
                                         path.name: sha256(path.read_bytes()).hexdigest() for path in trusted_files}})
        self.store = (PhasePermitReader(permit_reader_dsn_file) if permit_reader_dsn_file is not None else
                      GitHubRepairRecheckPermits(read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip()))

    def check_custody(self):
        """独立侧只核对历史批准和已结算派发。新实验仍须取得新许可。"""
        proc = subprocess.run(("node", str(CUSTODY), str(self.ticket_file)), cwd=ROOT, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=20, check=False)
        require(proc.returncode == 0 and len(proc.stdout) <= 4096, "GITHUB_R6_RECHECK_CUSTODY_UNVERIFIED")
        verified = json.loads(proc.stdout)
        require(verified["status"] == "GITHUB_REPAIR_CUSTODY_VERIFIED" and verified["subject_digest"] == self.subject_digest and
                verified["release_authorized"] is False and read_private(self.ticket_file, limit=65536) == self.ticket_bytes,
                "GITHUB_R6_RECHECK_CUSTODY_UNVERIFIED")
        return verified

    def current_plan(self, *, historical=False):
        """再次核对历史 QA、仓库读权及实际封存树。当前候选 C1 有独立计划和执行预算。"""
        require(json.loads(read_private(self.filename, limit=65536)) == self.settings and
                json.loads(read_private(self.phase_file, limit=65536)) == self.phase,
                "GITHUB_R6_RECHECK_INSTALLATION_CHANGED")
        self.check_custody()
        verified = self.original.verified_plan(self.original_binding, historical=True)
        require(verified["binding"]["snapshot_sha256"] == self.origin["snapshot_sha256"] and
                verified["authority"]["reviewer_actor_id"] != ACTOR, "GITHUB_R6_RECHECK_APPROVAL_SCOPE_MISMATCH")
        for side in SIDES:
            planned = json.loads(read_private(Path(self.phase[side]["directory"]) / "preparation-manifest.json",
                                              limit=524288))["inputs"]["planned_candidate"]
            require(planned["repository_url"] == self.repository and all(planned[key] == self.candidates[side][key]
                    for key in ("commit", "tree")), "GITHUB_R6_RECHECK_DEPLOYED_GIT_MISMATCH")
        binding = {"run_id": self.run_id, "baseline_sha": self.phase["baseline_sha"], "candidate_sha": self.phase["candidate_sha"],
                   "plan": self.plan, "basis": self.subject_digest, "original_plan_binding_digest": self.origin_plan_digest}
        return {"status": "ACCEPTED_PHASE_PLAN_REVALIDATED", "binding": binding, "binding_digest": digest(binding),
                "execution_authorized": False}

    def admit(self, *, side_ready=None):
        """操作员可逐侧启动环境。每侧仍执行原生实物和初态检查，只有全部合格才能领取同一许可。"""
        ready = side_ready if side_ready is not None else lambda side: nullcontext()
        directory = attempt_directory()
        with experiment_locks(self.phase):
            handoff, qa = self.current_plan(), qa_identity(self.phase, directory)
            first = not self.store.has_run(self.run_id)
            sides = {}
            for side in SIDES:
                # 始终从受信观察端检查候选，即使只暂停另一侧。准备回执无权替代本次观察。
                with ready(side):
                    sides[side] = inspect_side(self.phase, side, fresh=first)
            # 检查期间源权限可能变化。两个观察同时绑定本次规则、持有的 Git 树和部署 ID。
            require(self.current_plan() == handoff and qa_identity(self.phase, attempt_directory()) == qa,
                    "GITHUB_R6_RECHECK_ADMISSION_DRIFT")
            binding = pair_binding(self.phase, handoff, sides, qa) | {"execution_config_digest": self.config_digest}
            permit = self.store.admit(binding, actor_ref=ACTOR, limits=self.phase["limits"], ttl_seconds=self.phase["ttl_seconds"])
            save_private(directory / "admission.private.json", {"permit_id": str(permit["id"]), "binding": binding,
                         "local_qa_handoff": handoff, "qa": qa, "preflight": sides if first else None,
                         "replayed": not first, "final_eligible": False})
        return {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                "attempt": directory.name, "business_executed": False, "final_eligible": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "check", "read", "revoke", "settle-original"))
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--side", choices=SIDES)
    parser.add_argument("--action-id", type=UUID)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and
            (args.action in {"run", "check"}) == (args.side is not None) and
            (args.action == "read") == (args.permit_reader_dsn_file is not None) and
            (args.action == "settle-original") == (args.action_id is not None), "GITHUB_R6_RECHECK_COMMAND_INVALID")
    controller = GitHubR6RepairRecheck(args.config.absolute(), check_resources=args.action == "admit",
                                       permit_reader_dsn_file=args.permit_reader_dsn_file)
    if args.action in {"admit", "run"}:
        # 回读实际运行的商业和身份平台。历史读取、回执对账与撤回不依赖服务在线。
        sides = SIDES if args.action == "admit" else (args.side,)
        platforms = {(controller.phase[side]["platform_repo"], controller.phase[side]["platform_project"]) for side in sides}
        for repo, project in sorted(platforms):
            observed = native_platform_diagnosis.diagnose_native_platform(Path(repo), project)
            require(observed["status"] == "PLATFORM_BINDING_OBSERVED", "GITHUB_R6_RECHECK_NATIVE_PLATFORM_UNAVAILABLE")
    if args.action == "admit":
        answer = controller.admit()
    elif args.action in {"run", "check"}:
        answer = getattr(controller, args.action)(args.permit_id, args.side)
    elif args.action == "read":
        answer = controller.results(args.permit_id)
    elif args.action == "settle-original":
        answer = settle_action(controller, args.permit_id, args.action_id)
    else:
        controller.permit(args.permit_id)
        controller.store.revoke(args.permit_id, actor_ref=ACTOR)
        answer = {"status": "REVOKED", "permit_id": str(args.permit_id), "release_authorized": False}
    print(json.dumps(answer, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "GITHUB_R6_RECHECK_NOT_COMPLETED", "code": getattr(error, "code", type(error).__name__)}), file=sys.stderr)
        raise SystemExit(2) from None
