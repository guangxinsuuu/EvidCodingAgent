#!/usr/bin/env python3
"""原重放 Finding 的已批准修复 → 新 B/C1 整体验证与独立原件读回。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from uuid import NAMESPACE_URL, UUID, uuid5

from github_approved_phase import GitHubApprovedPhaseInstallation
from github_r6_guarded_replay import read_historical_github_replay
from github_r6_repair_recheck import GitHubRepairRecheckPermits
from github_r6_replay_comparison import compare_github_replay
from guarded_phase import executor_digest
from phase_evidence import EvidenceError, ROOT, digest, read_private, require
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import SIDES, load_config
import saas_r6_guarded_replay
from saas_r6_guarded_replay import GuardedReplayInstallation
from saas_r6_guarded_replay_readback import bind_guarded_replay
from saas_r6_plan_comparison import compare_plan
from saas_r6_post_reevaluation_originals import read_results


CUSTODY = ROOT / "apps/review-workbench/dist/github-replay-repair-custody.js"
ACTOR = "lab:github-r6-replay-recheck"
FIELDS = {"schema_version", "phase_config_file", "repair_ticket_file", "custody_reader_dsn_file"}


def recheck_run_id(subject_digest):
    """一个封存修复对象只对应一个独立复验身份，重启保持原预算和操作账本。"""
    return str(uuid5(NAMESPACE_URL, "egap.saas/github-r6-replay-recheck/1/" + subject_digest))


class GitHubReplayRepairRecheck(GuardedReplayInstallation):
    def __init__(self, filename, *, check_resources, permit_reader=None):
        self.filename = filename
        self.config_bytes = read_private(filename, limit=16384)
        settings = json.loads(self.config_bytes)
        require(isinstance(settings, dict) and set(settings) == FIELDS and settings["schema_version"] == 1 and
                all(isinstance(settings[key], str) and Path(settings[key]).is_absolute()
                    for key in FIELDS - {"schema_version"}) and (permit_reader is None or not check_resources),
                "GITHUB_R6_REPLAY_RECHECK_CONFIG_INVALID")
        self.phase_file = Path(settings["phase_config_file"])
        self.ticket_file = Path(settings["repair_ticket_file"])
        self.custody_reader = Path(settings["custody_reader_dsn_file"])
        self.permit_reader = permit_reader
        if permit_reader is None:
            self.phase = load_config(self.phase_file, check_resources=check_resources)
        else:
            self.phase, _ = load_result_phase(self.phase_file, permit_reader)
        self.ticket_bytes = read_private(self.ticket_file, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        self.subject = ticket["subject"]
        self.subject_digest = digest(self.subject)
        self.custody = self.read_custody()
        self.original_file = Path(ticket["original_comparison_config_file"])
        self.original_bytes = read_private(self.original_file, limit=16384)
        self.original_settings = json.loads(self.original_bytes)
        self.original = compare_github_replay(self.original_file)
        self.original_review = self.read_original_review()
        self.candidates = {"baseline": self.custody["baseline"], "candidate": self.custody["candidate"]}
        self.baseline_and_candidate_plan()
        # 保留原执行器身份供独立读回。新的入口和配置作为复验额外绑定。
        self.extension_digest = sha256(Path(saas_r6_guarded_replay.__file__).read_bytes()).hexdigest()
        self.code_digest = self.installed_code()
        self.binding_digest = digest({"kind": "GITHUB_R6_REPLAY_REPAIR_RECHECK_V1", "settings": settings, "phase": self.phase,
                                      "ticket": self.custody["source_ticket_sha256"], "original": self.original["readback_sha256"],
                                      "code": self.code_digest, "extension": self.extension_digest, "executor": executor_digest()})
        self.store = PhasePermitReader(permit_reader) if permit_reader is not None else GitHubRepairRecheckPermits(
            read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip())

    @staticmethod
    def installed_code():
        """把本轮新增的准入、读回和审批解释代码一起锁定，避免运行中途改用另一套裁决。"""
        python_files = ("github_r6_replay_recheck.py", "github_r6_repair_recheck.py", "github_r6_replay_comparison.py",
                        "github_r6_guarded_replay.py", "saas_r6_guarded_replay.py", "saas_r6_guarded_replay_readback.py",
                        "saas_r6_plan_comparison.py", "saas_r6_post_reevaluation_originals.py", "saas_r6_post_reevaluation_replay.py")
        js_files = ("github-replay-repair-custody.js", "github-replay-repair-source.js", "repair-candidate.js",
                    "repair-approvals.js", "repair-recheck.js")
        files = [Path(__file__).with_name(name) for name in python_files] + [CUSTODY.with_name(name) for name in js_files]
        return digest({path.name: sha256(path.read_bytes()).hexdigest() for path in files})

    def read_custody(self):
        """只读审批账本核对真实 Codex 派发和原封存包，源码负责人授权不生成实验许可。"""
        response = subprocess.run(("node", str(CUSTODY), "verify", str(self.ticket_file), str(self.custody_reader)),
                                  cwd=ROOT, stdin=subprocess.DEVNULL, capture_output=True, timeout=15, check=False)
        require(response.returncode == 0 and 0 < len(response.stdout) <= 8192, "GITHUB_R6_REPLAY_RECHECK_CUSTODY_UNVERIFIED")
        custody = json.loads(response.stdout)
        require(custody["status"] == "REPAIR_REPLAY_CUSTODY_VERIFIED" and custody["release_authorized"] is False and
                custody["subject_digest"] == self.subject_digest and
                custody["source_ticket_sha256"] == sha256(self.ticket_bytes).hexdigest(),
                "GITHUB_R6_REPLAY_RECHECK_CUSTODY_UNVERIFIED")
        return custody

    def read_original_review(self):
        settings = self.original_settings
        return read_historical_github_replay(Path(settings["github_execution_file"]), settings["plan"], settings["guarded_execution"])

    def baseline_and_candidate_plan(self):
        """复用原条款与试验坐标，只换本次研究对象。原 C0 的失败和旧预算保持原身份。"""
        origin, retained = self.subject["github_origin"], self.subject["retained_obligation"]
        original = self.original
        approved = self.original_review["authority"]
        old_plan = self.original_review["binding"]["plan"]
        baseline, candidate = self.candidates["baseline"], self.candidates["candidate"]
        repair_input = self.custody["repair_input"]
        require(original["scoped_counterexample"] is True and original["executed_by_this_plan"] is True and
                original["execution_permit_id"] == origin["permit_id"] and
                original["readback_sha256"] == origin["native_evidence_digest"] == retained["original_evidence_digest"] and
                original["accepted_plan_binding_sha256"] == retained["original_plan_binding_digest"] and
                original["run_id"] == self.subject["original_plan_run_id"] and original["run_id"] != self.phase["run_id"] and
                original["github_approval"]["source"] == origin["task"]["source"] and
                approved["draft"]["binding"]["snapshot_sha256"] == origin["snapshot_sha256"] and
                origin["task"]["comparison"]["baseline"] == baseline and origin["task"]["comparison"]["candidate"] == repair_input and
                len({baseline["commit"], repair_input["commit"], candidate["commit"]}) == 3 and
                retained["source_result_protocol"] == "saas-post-reevaluation-replay-v1" and
                retained["acceptance_assertion"] == old_plan["normative_assertion"] and
                all(retained[key] == old_plan[key] for key in ("requirement_ref", "obligation_ref", "observation_field",
                                                              "expected_value", "main_case", "control_case")),
                "GITHUB_R6_REPLAY_RECHECK_ORIGINAL_SCOPE_CHANGED")
        original_execution = json.loads(read_private(Path(self.original_settings["github_execution_file"]), limit=16384))
        original_phase = GitHubApprovedPhaseInstallation(
            Path(original_execution["github_approval_config_file"]), check_resources=False,
            permit_reader_dsn_file=Path(self.original_settings["guarded_execution"]["reader_dsn_file"])).phase
        require(self.phase["run_id"] == recheck_run_id(self.subject_digest) and self.phase["actor_ref"] == ACTOR and
                approved["reviewer_actor_id"] != ACTOR and self.phase["qa"] == original_phase["qa"] and
                self.phase["limits"] == original_phase["limits"] and 0 < self.phase["ttl_seconds"] <= original_phase["ttl_seconds"] and
                all(self.phase[key] == original_phase[key] for key in ("experiment_dsn_file", "runtime_dsn_file")) and
                all(self.phase[side+"_sha"] == self.candidates[side]["commit"] for side in SIDES) and
                all(self.phase[side][key] == original_phase[side][key] for side in SIDES for key in
                    ("platform_project", "platform_repo", "rules_reader_config", "rules_repo", "rules_commit")) and
                all({self.phase[side][key] for side in SIDES}.isdisjoint({original_phase[side][key] for side in SIDES})
                    for key in ("directory", "deployment", "commercial_project", "access_id")),
                "GITHUB_R6_REPLAY_RECHECK_EXECUTION_SCOPE_CHANGED")
        self.plan = {**old_plan, "baseline_sha": baseline["commit"], "candidate_sha": candidate["commit"],
                     "expected_baseline": "true", "expected_candidate": "true", "control_relation": "SAME"}

    def current_plan(self):
        """复查历史 QA 决定、封存票和本轮部署的 Git 树。当前业务执行另由本轮许可控制。"""
        require(self.config_bytes == read_private(self.filename, limit=16384) and
                self.phase == json.loads(read_private(self.phase_file, limit=65536)) and
                self.original_bytes == read_private(self.original_file, limit=16384) and self.code_digest == self.installed_code() and
                self.custody == self.read_custody() and self.original_review == self.read_original_review(),
                "GITHUB_R6_REPLAY_RECHECK_INSTALLATION_CHANGED")
        for side in SIDES:
            planned = json.loads(read_private(Path(self.phase[side]["directory"]) / "preparation-manifest.json",
                                              limit=524288))["inputs"]["planned_candidate"]
            require(planned["repository_url"] == self.custody["product_origin"] and
                    all(planned[key] == self.candidates[side][key] for key in ("commit", "tree")),
                    "GITHUB_R6_REPLAY_RECHECK_DEPLOYED_GIT_MISMATCH")
        binding = {"run_id": self.phase["run_id"], "baseline_sha": self.phase["baseline_sha"],
                   "candidate_sha": self.phase["candidate_sha"], "plan": self.plan, "product_binding": self.candidates,
                   "repair_subject_sha256": self.subject_digest, "original_comparison_sha256": self.original["readback_sha256"]}
        return {"status": "GITHUB_R6_REPLAY_RECHECK_PLAN_BOUND", "binding": binding, "binding_digest": digest(binding)}

    def admit(self, *, activate_side=None):
        """在原许可库登记同一份 C1，杜绝换一份空数据库重复申请相同的实验预算。"""
        require(self.permit_reader is None, "GITHUB_R6_REPLAY_RECHECK_EXECUTOR_REQUIRED")
        original = self.store.snapshot(UUID(self.original["execution_permit_id"]))["permit"]
        require(original["status"] == "REVOKED" and original["binding_digest"] == digest(original["binding"]) ==
                self.original["execution_permit_binding_sha256"], "GITHUB_R6_REPLAY_RECHECK_ORIGINAL_LEDGER_CHANGED")
        return super().admit(activate_side=activate_side)

    def results(self, permit_id):
        """结果角色重新验证两个试验的 HTTP、观察和各自操作预算，旧候选不能贡献新覆盖。"""
        require(self.permit_reader is not None, "GITHUB_R6_REPLAY_RECHECK_DISTINCT_READER_REQUIRED")
        permit = self.scoped_permit(permit_id)
        require(permit["status"] == "REVOKED" and str(permit_id) != self.original["execution_permit_id"],
                "GITHUB_R6_REPLAY_RECHECK_PERMIT_UNSETTLED")
        plan = self.current_plan()
        require(permit["binding"]["plan_binding_digest"] == plan["binding_digest"] and
                permit["binding"]["run_id"] == self.phase["run_id"], "GITHUB_R6_REPLAY_RECHECK_PLAN_CHANGED")
        trials, outcomes = {}, {}
        for side in SIDES:
            directory = Path(self.phase[side]["directory"])
            basis = json.loads(read_private(directory / "candidate-binding.json"))["basis"]
            trial = "r6-replay-" + digest([directory.name, basis])[:24]
            subject = self.candidates[side]
            bound = permit["binding"][side]
            require(bound["experiment_id"] == directory.name and bound["candidate_sha"] == subject["commit"] and
                    bound["deployment_binding_digest"] == digest(basis), "GITHUB_R6_REPLAY_RECHECK_SIDE_CHANGED")
            try:
                original = read_results(directory, subject["commit"], trial, self.permit_reader, candidate_tree=subject["tree"])
            except EvidenceError as error:
                # 许可可在任一阶段关闭。记录独立读者看到的缺项；摘要、主体、时序错误仍向上拒绝。
                if error.code != "R6_POST_REPLAY_COMPLETED_ORIGINAL_REQUIRED":
                    raise
                outcomes[side] = {"result": "INCOMPLETE", "gap": error.code, "candidate_sha": subject["commit"], "trial_id": trial}
                continue
            trials[side] = {"experiment": directory.name, "trial_id": trial, "evidence_sha256": digest(original),
                            "reader_dsn_file": str(self.permit_reader)}
            outcomes[side] = original
        comparison = None
        # 跨侧判定要求完整早期/后期回执及许可内的实际操作。503 或缺观察只保留两侧可读原件。
        if all(outcomes[side]["result"] in {"SCOPED_PRESERVED", "SCOPED_COUNTEREXAMPLE"} for side in SIDES):
            result = bind_guarded_replay(compare_plan(plan, trials), plan, trials, {"permit_id": str(permit_id),
                "permit_binding_digest": permit["binding_digest"], "reader_dsn_file": str(self.permit_reader)})
            projection = {**result, "github_approval": self.original["github_approval"]}
            comparison = {**projection, "readback_sha256": digest(projection)}
        verdict = recheck_verdict(comparison, outcomes)
        body = {"status": "GITHUB_R6_REPLAY_RECHECK_AUDITED", "schema_version": 1, "readback": comparison,
                "repair_subject_sha256": self.subject_digest, "source_finding": self.subject["retained_obligation"]["finding_ref"],
                "source_repair_approval_sha256": self.subject["reviewed_object_digest"],
                "original_comparison_sha256": self.original["readback_sha256"], "repair_input": self.custody["repair_input"],
                "run_id": self.phase["run_id"], "execution_permit_id": str(permit_id), "execution_permit_binding_sha256": permit["binding_digest"],
                "baseline": self.candidates["baseline"], "candidate": self.candidates["candidate"],
                "business_verdict": verdict, "post_replay_originals": outcomes, "execution_permission_now": permit["status"],
                "current_candidate_coverage": [], "final_eligible": False, "release_authorized": False}
        return {**body, "audit_sha256": digest(body)}


def recheck_verdict(comparison, outcomes):
    """基线或前置对照有缺口时保持未知。保留 J1 也需同时满足快照和副作用条件。"""
    if (comparison is None or comparison["before_reevaluation_control_preserved"] is not True or
            outcomes["baseline"]["result"] != "SCOPED_PRESERVED"):
        return "SCOPED_R6_REPLAY_RECHECK_INCONCLUSIVE"
    if outcomes["candidate"]["result"] == "SCOPED_COUNTEREXAMPLE":
        return "SCOPED_R6_REPLAY_RECHECK_REQUIRES_REVIEW"
    if outcomes["candidate"]["result"] == "SCOPED_PRESERVED":
        return "SCOPED_R6_REPLAY_PRESERVED"
    return "SCOPED_R6_REPLAY_RECHECK_INCONCLUSIVE"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "status", "revoke", "results"))
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    parser.add_argument("--side", choices=SIDES)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and (args.action == "run") == (args.side is not None) and
            (args.action == "results") == (args.permit_reader_dsn_file is not None), "GITHUB_R6_REPLAY_RECHECK_COMMAND_INVALID")
    installed = GitHubReplayRepairRecheck(args.config, check_resources=args.action in {"admit", "run"},
                                          permit_reader=args.permit_reader_dsn_file)
    if args.action == "admit":
        result = installed.admit()
    elif args.action == "run":
        result = installed.run(args.permit_id, args.side)
    elif args.action == "results":
        result = installed.results(args.permit_id)
    else:
        permit = installed.scoped_permit(args.permit_id)
        if args.action == "revoke":
            installed.store.revoke(args.permit_id, actor_ref=ACTOR)
            permit = installed.scoped_permit(args.permit_id)
        result = {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                  "used": permit["used"], "release_authorized": False}
    print(json.dumps(result))
    return 2 if (result.get("result") == "INCOMPLETE" or
                 result.get("business_verdict") == "SCOPED_R6_REPLAY_RECHECK_INCONCLUSIVE") else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"status": "GITHUB_R6_REPLAY_RECHECK_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
