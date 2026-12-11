#!/usr/bin/env python3
"""从当前 PR 与原 QA 决定给原键重放准入。原本机许可协议保持原字节和身份。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
from uuid import UUID

from execution_permits import require
from github_approved_phase import GitHubApprovedPhaseInstallation, GitHubPhasePermits
from guarded_phase import executor_digest
from phase_evidence import ROOT, digest, read_private
from phase_result_reader import PhasePermitReader
from saas_r6_guarded_replay import GuardedReplayInstallation, HASH, SIDES


AUTHORITY = "GITHUB_QA_REVIEWED_GUARDED_R6_REPLAY_V1"
CONTRACT = ROOT / "protocols/verify-agent/capabilities/phase-post-reevaluation-replay.v1.json"
POLICY = ROOT / "protocols/verify-agent/assertions/saas-post-reevaluation-replay.v1.json"
ARCHIVE = ROOT / "artifacts/github-r6-guarded-approvals"
CORE = Path(__file__).with_name("saas_r6_guarded_replay.py")


def configuration(filename):
    settings = json.loads(read_private(filename, limit=16384))
    fields = {"guarded_replay_config_file", "github_approval_config_file"}
    require(isinstance(settings, dict) and set(settings) == fields | {"schema_version"} and
            settings["schema_version"] == 1 and all(isinstance(settings[key], str) and Path(settings[key]).is_absolute()
                                                   for key in fields), "GITHUB_R6_REPLAY_INSTALLATION_INVALID")
    return settings


def execution_digest(core_digest, settings, adapter_digest, approval):
    return digest({"authority": AUTHORITY, "core": core_digest, "installation": settings, "adapter": adapter_digest,
                   "approval_installation": approval.config_digest})


def bind_github_replay_plan(approved, phase, configured, adapter_digest, *, historical=False):
    """受信审批读取器 → 绑定原 PR、验收规则与唯一可执行的 J2 后置测量。

    approved 必须来自 GitHub QA CLI。这里校验特定能力和它对应的执行身份，
    不把同一条 R6 的其它观察、人审预览或被拒绝的计划当成本动作的许可。
    """
    draft = approved["draft"]
    binding = draft["binding"]
    native = draft["native_source"]
    basis = native["plan_basis"]
    task = basis["task"]
    source = task["source"]
    compared = task["comparison"]
    plan = binding["plan"]
    current = "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL" if historical else "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT"
    require(approved["status"] == current and approved["approval_current_status"] in
            ({"APPROVED_FOR_ADMISSION", "REVOKED"} if historical else {"APPROVED_FOR_ADMISSION"}) and
            all(approved[key] is False for key in ("execution_authorized", "release_authorized", "final_eligible")) and
            binding["authority"] == "GITHUB_APP_PHASE_PLAN_QA_REVIEW" and
            draft["binding_digest"] == digest(binding) and
            approved["reviewer_actor_id"] != phase["actor_ref"] and
            binding["run_id"] == basis["run_id"] == phase["run_id"] and
            binding["source"] == source and source["kind"] == "GITHUB_PULL_REQUEST" and
            binding["tenant_id"] == task["tenant_id"] and binding["project_id"] == task["project_id"] and
            task["business_pack"]["pack_id"] == "saas-support" and native["product_id"] == "evid-support" and
            digest(basis) == binding["plan_binding_sha256"] == configured["accepted_plan_digest"] and
            basis["bundle_digest"] == task["bundle_sha256"] == configured["bundle_digest"] and
            all(binding[side + "_sha"] == compared[side]["commit"] == phase[side + "_sha"] for side in SIDES),
            "GITHUB_R6_REPLAY_APPROVAL_SCOPE_MISMATCH")
    contract, policy = (json.loads(path.read_bytes()) for path in (CONTRACT, POLICY))
    expected_assertion = {
        **policy["assertion"], "policy_ref": policy["id"], "policy_digest": digest(policy),
        "authority_scope": policy["authority_scope"], "obligation_ref": policy["assertion"]["id"],
        "source_material_ref": policy["material_ref"], "source_fragment_sha256": policy["source_fragment_sha256"],
        "coverage_claim": "SCOPED_OBSERVATION_ONLY",
    }
    require(plan["contract_ref"] == contract["id"] and plan["contract_digest"] == digest(contract) ==
            policy["capability_contract_digest"] and plan["stages"] == contract["stages"] and
            plan["fixture_digest"] == digest(contract["fixture"]) and
            plan["normative_assertion"] == expected_assertion and plan["obligation_ref"] == expected_assertion["id"] and
            all(plan[key] == policy[key] for key in ("requirement_ref", "main_case", "control_case")) and
            all(plan[key] == expected_assertion[key] for key in ("observation_field", "operator", "expected_value")) and
            plan["required_predecessor_stage"] == "observe.j2" and
            plan["observation_stage"] == "observe.original.after_replay" and plan["dispatch_qualified"] is False and
            plan["baseline_sha"] == phase["baseline_sha"] and plan["candidate_sha"] == phase["candidate_sha"],
            "GITHUB_R6_REPLAY_PLAN_SCOPE_MISMATCH")
    authority = {key: approved[key] for key in ("review_id", "decision_command_id", "reviewer_actor_id",
                                               "approval_binding_sha256", "draft")}
    return {"status": "GITHUB_R6_REPLAY_PLAN_AUTHORITY_BOUND",
            "binding": {"run_id": binding["run_id"], "bundle_digest": basis["bundle_digest"],
                        "baseline_sha": phase["baseline_sha"], "candidate_sha": phase["candidate_sha"],
                        "product_binding": {side: compared[side] for side in SIDES}, "plan": plan},
            "binding_digest": digest({"authority": AUTHORITY, "approval": authority, "adapter": adapter_digest}),
            "authority": approved}


class GitHubGuardedReplayInstallation(GuardedReplayInstallation):
    """复用本地重放的隔离资源、动作账本和预算，单独读取 GitHub 的人审与源端权限。"""

    def __init__(self, filename, *, check_resources):
        self.github_replay_file = filename
        settings = self.github_replay_config = configuration(filename)
        super().__init__(Path(settings["guarded_replay_config_file"]), check_resources=check_resources)
        self.approval = GitHubApprovedPhaseInstallation(Path(settings["github_approval_config_file"]), check_resources=False)
        self.approval.archive = ARCHIVE
        require(self.approval.phase_file == self.phase_path and self.approval.phase == self.phase,
                "GITHUB_R6_REPLAY_PHASE_CONFIG_MISMATCH")
        self.adapter_source = sha256(Path(__file__).read_bytes()).hexdigest()
        self.adapter_digest = digest({"source": self.adapter_source, "approval": self.approval.adapter_digest})
        self.binding_digest = execution_digest(self.binding_digest, settings, self.adapter_digest, self.approval)
        self.store = GitHubPhasePermits(self.store.dsn, self.current_plan)
        self.admitting_binding = None

    def current_plan(self):
        """实际派发前重读原 PR、原草案和 QA 决定，原许可仅覆盖该决定批准的精确试验。"""
        require(configuration(self.github_replay_file) == self.github_replay_config and
                json.loads(read_private(self.config_path, limit=16384)) == self.config and
                read_private(self.runtime_file, limit=16384) == self.runtime_bytes and
                read_private(self.experiment_file, limit=16384) == self.dsn_bytes and
                sha256(Path(__file__).read_bytes()).hexdigest() == self.adapter_source and
                sha256(CORE.read_bytes()).hexdigest() == self.extension_digest,
                "GITHUB_R6_REPLAY_INSTALLATION_CHANGED")
        handoff = bind_github_replay_plan(self.approval._read_authority(), self.phase, self.config, self.adapter_digest)
        require(self.admitting_binding in (None, handoff["binding_digest"]), "GITHUB_R6_REPLAY_APPROVAL_CHANGED")
        return handoff

    def pair_binding(self, review, sides, qa):
        """独立装配证明来自批准的仓库，同树的其它 Git 提交与跨仓库副本均不能继承许可。"""
        repository = review["authority"]["draft"]["native_source"]["repository_url"]
        for side in SIDES:
            directory = Path(self.phase[side]["directory"])
            prepared = json.loads(read_private(directory / "preparation-manifest.json"))
            require(prepared["inputs"]["planned_candidate"]["repository_url"] == repository,
                    "GITHUB_R6_REPLAY_DEPLOYED_REPOSITORY_MISMATCH")
        return super().pair_binding(review, sides, qa)

    def admit(self, *, activate_side=None):
        """先封存准确人审身份，再进入已部署环境和共享预算的准入事务。"""
        approval = self.current_plan()
        self.approval._seal_authority(approval)
        self.admitting_binding = approval["binding_digest"]
        try:
            return super().admit(activate_side=activate_side)
        finally:
            self.admitting_binding = None


def read_historical_github_replay(filename, expected, guarded):
    """闭合许可 → 已封存人审 → 只读比较。读取端只持有许可账本的查询凭据。"""
    settings = configuration(filename)
    reader_file = Path(guarded["reader_dsn_file"])
    permit_id = UUID(guarded["permit_id"])
    permit = PhasePermitReader(reader_file).snapshot(permit_id)["permit"]
    binding = permit["binding"]
    require(permit["id"] == permit_id and permit["status"] == "REVOKED" and
            permit["binding_digest"] == digest(binding) == guarded["permit_binding_digest"],
            "GITHUB_R6_REPLAY_HISTORY_PERMIT_UNSETTLED")
    approval = GitHubApprovedPhaseInstallation(Path(settings["github_approval_config_file"]), check_resources=False,
                                                permit_reader_dsn_file=reader_file)
    approval.archive = ARCHIVE
    core = json.loads(read_private(Path(settings["guarded_replay_config_file"]), limit=16384))
    require(Path(core["phase_config_file"]) == approval.phase_file and core["bundle_digest"] == expected["bundle_digest"],
            "GITHUB_R6_REPLAY_HISTORY_SOURCE_MISMATCH")
    authority_adapter = digest({"source": sha256(Path(__file__).read_bytes()).hexdigest(), "approval": approval.adapter_digest})
    core_identity = digest({"protocol": "GUARDED_NATIVE_R6_REPLAY_V1", "settings": core, "phase": approval.phase,
                            "extension_digest": sha256(CORE.read_bytes()).hexdigest(), "executor_digest": executor_digest()})
    require(binding["execution_config_digest"] == execution_digest(core_identity, settings, authority_adapter, approval),
            "GITHUB_R6_REPLAY_HISTORY_INSTALLATION_CHANGED")
    archive = approval._archive_file(binding["plan_binding_digest"])
    review = bind_github_replay_plan(approval._read_authority(archive), approval.phase, core, authority_adapter, historical=True)
    require(review["binding_digest"] == binding["plan_binding_digest"] and
            all(review["binding"][key] == expected[key] for key in ("run_id", "baseline_sha", "candidate_sha")),
            "GITHUB_R6_REPLAY_HISTORY_SOURCE_MISMATCH")
    return review


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("admit", "run", "status", "revoke"))
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", type=UUID)
    parser.add_argument("--side", choices=SIDES)
    args = parser.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and
            (args.action == "run") == (args.side is not None), "GITHUB_R6_REPLAY_COMMAND_INVALID")
    driver = GitHubGuardedReplayInstallation(args.config, check_resources=args.action in {"admit", "run"})
    if args.action == "admit":
        result = driver.admit()
    elif args.action == "run":
        result = driver.run(args.permit_id, args.side)
    else:
        permit = driver.scoped_permit(args.permit_id)
        if args.action == "revoke":
            driver.store.revoke(args.permit_id, actor_ref=driver.phase["actor_ref"])
            permit = driver.scoped_permit(args.permit_id)
        result = {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                  "used": permit["used"], "release_authorized": False}
    print(json.dumps(result))
    return 2 if result.get("result") == "INCOMPLETE" else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"status": "GITHUB_R6_REPLAY_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
