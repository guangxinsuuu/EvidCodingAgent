#!/usr/bin/env python3
"""已封存的客服 C1 → 新许可 → 真正的 B/C1 新事实重新评估及独立 QA。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from uuid import NAMESPACE_URL, UUID, uuid5

from execution_permits import ExecutionPermits, require
import native_platform_diagnosis
import phase_approval_history
from phase_evidence import digest, read_private
from phase_result_handoff import completed_side
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import SIDES, attempt_directory, experiment_locks, load_config, qa_identity
from qa_approved_phase import ApprovedPhaseInstallation, compare_phase_axes
from review_handoff import ROOT
from saas_reevaluation_admission import phase_source
from seed import save_private

CUSTODY = ROOT / "apps/review-workbench/dist/repair-saas-custody.js"
ACTOR = "lab:saas-r6-independent-recheck"
SCOPE_PATH = "src/genai_support/integrations/persistence.py"
SHA = re.compile(r"[a-f0-9]{40}")


class SaasAdmissionRepairRecheck(ApprovedPhaseInstallation):
    """复用原真业务 Runner 和 Checker，旧 R6 材料只决定复验义务。"""

    def __init__(self, filename: Path, *, check_resources: bool,
                 permit_reader_dsn_file: Path | None = None, original_permit_reader_dsn_file: Path | None = None):
        settings = json.loads(read_private(filename, limit=65536))
        require(isinstance(settings, dict) and set(settings) ==
                {"schema_version", "phase_config_file", "repair_ticket_file"} and settings["schema_version"] == 1 and
                all(isinstance(settings[key], str) and Path(settings[key]).is_absolute()
                    for key in ("phase_config_file", "repair_ticket_file")), "SAAS_R6_RECHECK_CONFIG_INVALID")
        self.filename, self.settings = filename, settings
        self.phase_file, self.ticket_file = map(Path, (settings["phase_config_file"], settings["repair_ticket_file"]))
        require((permit_reader_dsn_file is None) == (original_permit_reader_dsn_file is None),
                "SAAS_R6_RECHECK_READER_PAIR_REQUIRED")
        if permit_reader_dsn_file is not None:
            require(not check_resources, "SAAS_R6_RECHECK_READER_IS_HISTORICAL")
            self.phase, self.result_phase = load_result_phase(self.phase_file, permit_reader_dsn_file)
        else:
            self.phase = self.result_phase = load_config(self.phase_file, check_resources=check_resources)
        self.ticket_bytes = read_private(self.ticket_file, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        require(set(ticket) == {"classification", "subject", "subject_digest", "verified_git_repository",
                                "original_phase_file", "original_permit_id", "workbench_dsn_file"} and
                ticket["classification"] == "LOCAL_LIVE_CODEX_SAAS_R6_RECHECK", "SAAS_R6_RECHECK_TICKET_INVALID")
        self.subject = subject = ticket["subject"]
        self.subject_digest = ticket["subject_digest"]
        require(subject["schema_version"] == 1 and subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and
                subject["provider_mode"] == "live" and digest(subject) == self.subject_digest and
                subject["current_candidate_coverage"] == [] and all(subject.get(flag) is False for flag in
                ("execution_authorized", "final_eligible", "release_authorized")), "SAAS_R6_RECHECK_SUBJECT_INVALID")
        self.check_custody()
        self.original_file = Path(ticket["original_phase_file"])
        self.original_permit = UUID(ticket["original_permit_id"])
        self.original = ApprovedPhaseInstallation(self.original_file, check_resources=False,
                                                  permit_reader_dsn_file=original_permit_reader_dsn_file)
        original = phase_source(self.original_file, self.original_permit,
                                permit_reader_dsn_file=original_permit_reader_dsn_file)
        evidence, retained = original["evidence"], subject["retained_obligation"]
        witness, plan = evidence["transition_review"], evidence["plan"]
        identities = [subject["source"][key] for key in ("comparison_baseline", "repair_input", "candidate")]
        require(all(set(row) == {"commit", "tree"} and all(SHA.fullmatch(item) for item in row.values()) for row in identities) and
                len({row["commit"] for row in identities}) == 3 and subject["source"]["changed_paths"] == [SCOPE_PATH],
                "SAAS_R6_RECHECK_GIT_IDENTITY_INVALID")
        baseline, previous, candidate = identities
        require(original["execution_permission_current_status"] == "REVOKED" and
                retained["source_result_protocol"] == "saas-reevaluation-admission-v1" and
                retained["admission_witness_digest"] == witness["witness_digest"] and
                retained["original_evidence_digest"] == original["evidence_digest"] and
                retained["original_plan_binding_digest"] == evidence["plan_binding_digest"] and
                retained["acceptance_assertion"] == plan["normative_assertion"] and
                retained["requirement_ref"] == plan["requirement_ref"] == "R6" and
                all(retained[key] == plan[key] for key in
                    ("obligation_ref", "observation_field", "expected_value", "main_case", "control_case")) and
                evidence["baseline_sha"] == baseline["commit"] and evidence["candidate_sha"] == previous["commit"],
                "SAAS_R6_RECHECK_ORIGINAL_SCOPE_CHANGED")
        self.run_id = str(uuid5(NAMESPACE_URL, "egap.saas/local-r6-repair-recheck/1/" + self.subject_digest))
        require(self.phase["run_id"] == self.run_id and self.phase["actor_ref"] == ACTOR and
                self.phase["baseline_sha"] == baseline["commit"] and self.phase["candidate_sha"] == candidate["commit"] and
                self.phase["qa"] == self.original.phase["qa"] and
                self.phase["limits"] == self.original.phase["limits"] and
                self.phase["ttl_seconds"] <= self.original.phase["ttl_seconds"], "SAAS_R6_RECHECK_EXECUTION_SCOPE_CHANGED")
        # 同一正式规则和控制例，预期使用验收要求。旧模型预测无权给新的 C1 定性。
        self.plan = {key: value for key, value in plan.items() if key not in ("phase_control_forecast", "planning_semantics")}
        self.plan.update(baseline_sha=baseline["commit"], candidate_sha=candidate["commit"],
                         expected_baseline="true", expected_candidate="true", control_relation="SAME")
        self.origin_plan_digest = evidence["plan_binding_digest"]
        self.config_digest = digest({"settings": settings, "phase": self.phase, "subject": self.subject_digest,
                                     "runner": sha256(Path(__file__).read_bytes()).hexdigest(),
                                     "platform_diagnosis": sha256(Path(native_platform_diagnosis.__file__).read_bytes()).hexdigest(),
                                     "approval_history": sha256(Path(phase_approval_history.__file__).read_bytes()).hexdigest(),
                                     "custody": sha256(CUSTODY.read_bytes()).hexdigest()})
        self.store = (PhasePermitReader(permit_reader_dsn_file) if permit_reader_dsn_file is not None else
                      ExecutionPermits(read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip()))

    def check_custody(self):
        """只读核对真正派发的批准和 Git 封存，不能仅重算提交者自己的 ticket 摘要。"""
        value = subprocess.run(("node", str(CUSTODY), str(self.ticket_file)), cwd=ROOT,
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=False)
        require(value.returncode == 0 and json.loads(value.stdout) == {
            "status": "REPAIR_SAAS_CUSTODY_VERIFIED", "subject_digest": self.subject_digest, "release_authorized": False},
            "SAAS_R6_RECHECK_CUSTODY_UNVERIFIED")

    def current_plan(self, *, historical=False):
        """每次派发都复核规则资料的现时读权限。原执行批准保持历史身份。"""
        require(read_private(self.ticket_file, limit=65536) == self.ticket_bytes and
                json.loads(read_private(self.filename, limit=65536)) == self.settings and
                json.loads(read_private(self.phase_file, limit=65536)) == self.phase,
                "SAAS_R6_RECHECK_INSTALLATION_CHANGED")
        authority = phase_approval_history.verify_phase_approval_binding(
            self.origin_plan_digest, self.original.current_plan(historical=True), historical=True)
        require(authority["approval"]["binding"]["reviewer_actor_id"] != ACTOR, "SAAS_R6_RECHECK_ORIGINAL_AUTHORITY_CHANGED")
        binding = {"run_id": self.run_id, "baseline_sha": self.phase["baseline_sha"], "candidate_sha": self.phase["candidate_sha"],
                   "plan": self.plan, "basis": self.subject_digest, "original_plan_binding_digest": self.origin_plan_digest}
        return {"status": "ACCEPTED_PHASE_PLAN_REVALIDATED", "binding": binding,
                "binding_digest": digest(binding), "execution_authorized": False}

    def read_original_results(self, permit_id):
        """只用同一许可快照及两侧原 QA 回执重建当前 C1 的限定结论。"""
        with experiment_locks(self.phase):
            self.check_custody()
            snapshot = self.store.snapshot(permit_id)
            permit = snapshot["permit"]
            binding = permit["binding"]
            require(permit["id"] == permit_id and permit["actor_ref"] == ACTOR and
                    binding["execution_config_digest"] == self.config_digest and
                    permit["binding_digest"] == digest(binding), "QA_PHASE_PERMIT_SCOPE_MISMATCH")
            self.verified_plan(binding, historical=True)
            directory = attempt_directory()
            qa = qa_identity(self.phase, directory)
            require(digest(qa) == binding["qa_binding_digest"], "SAAS_R6_RECHECK_QA_CHANGED")
            originals = {side: completed_side(self.result_phase, snapshot, permit_id, side, self.plan, qa) for side in SIDES}
            sides = {side: originals[side][0] for side in SIDES}
            comparison = compare_phase_axes(self.plan, sides)
            actual = comparison.get("actual")
            passed = actual == {side: {"main": True, "control": True} for side in SIDES} and all(
                sides[side]["scoped_result"] == "PASS_SCOPED_DETERMINISTIC_CHECKS" for side in SIDES)
            return {"run_id": self.run_id, "permit_id": str(permit_id), "permit_binding_digest": permit["binding_digest"],
                    "subject_digest": self.subject_digest, "candidate_sha": self.phase["candidate_sha"],
                    "requirement_ref": "R6", "plan": self.plan, "comparison": comparison,
                    "independent_qa": {side: originals[side][1] for side in SIDES}, "sides": sides,
                    "verdict": "SCOPED_REEVALUATION_ADMISSION_PRESERVED" if passed else "SCOPED_R6_RECHECK_REQUIRES_REVIEW",
                    "full_requirement_verified": False, "current_candidate_coverage_updated": False,
                    "final_eligible": False, "release_authorized": False}

    def results(self, permit_id):
        """操作员结果命令复用原件复核，并单独保存结果文件。"""
        evidence = self.read_original_results(permit_id)
        output = attempt_directory() / "saas-r6-recheck.private.json"
        save_private(output, evidence)
        return {key: evidence[key] for key in ("run_id", "permit_id", "candidate_sha", "verdict",
                                               "final_eligible", "release_authorized")} | {
            "output": str(output.relative_to(ROOT)), "evidence_digest": digest(evidence),
            "actual": evidence["comparison"].get("actual"), "new_business_executed_during_results_read": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "check", "results", "revoke"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--side", choices=SIDES)
    args = parser.parse_args()
    require(bool(args.permit_id) == (args.action != "admit") and bool(args.side) == (args.action in ("run", "check")),
            "SAAS_R6_RECHECK_ACTION_ARGUMENTS_INVALID")
    recheck = SaasAdmissionRepairRecheck(args.config, check_resources=args.action not in ("results", "revoke"))
    if args.action in ("admit", "run"):
        # 仅对将要使用的实时平台做身份读回。历史证据与撤回仍走原只读或账本入口。
        sides = SIDES if args.action == "admit" else (args.side,)
        targets = {(recheck.phase[side]["platform_repo"], recheck.phase[side]["platform_project"]) for side in sides}
        observed = [native_platform_diagnosis.diagnose_native_platform(Path(repo), project) for repo, project in sorted(targets)]
        gaps = [row for row in observed if row["status"] != "PLATFORM_BINDING_OBSERVED"]
        if gaps:
            print(json.dumps({"status": "SAAS_R6_RECHECK_ENVIRONMENT_BLOCKED", "platforms": gaps,
                              "execution_authorized": False, "final_eligible": False, "release_authorized": False}))
            raise SystemExit(2)
    if args.action == "admit":
        result = recheck.admit()
    elif args.action == "revoke":
        recheck.permit(args.permit_id)
        recheck.store.revoke(args.permit_id, actor_ref=ACTOR)
        result = {"status": "REVOKED", "permit_id": str(args.permit_id)}
    elif args.action == "results":
        result = recheck.results(args.permit_id)
    else:
        result = (recheck.run if args.action == "run" else recheck.check)(args.permit_id, args.side)
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "SAAS_R6_RECHECK_UNAVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
