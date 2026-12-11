#!/usr/bin/env python3
"""当前 PR 的 QA 决定 → 原生两侧准入 → 按动作核验 → 独立 QA 和历史结果。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import NamedTemporaryFile
from uuid import UUID

from execution_permits import ExecutionPermits, PermitError, require
from guarded_phase import GuardedPhaseExecution, executor_digest
from phase_evidence import canonical, digest, read_private
from phase_experiment import private
from phase_result_handoff import completed_side
from phase_review import ROOT, SIDES, attempt_directory, experiment_locks, inspect_side, pair_binding, qa_identity, side_args
from qa_approved_phase import ApprovedPhaseInstallation, compare_phase_axes, side_plan
from seed import save_private


AUTHORITY = "GITHUB_QA_REVIEWED_NATIVE_PHASE_V1"
CLI = ROOT / "apps/review-workbench/dist/github-phase-approval-cli.js"
SHA256 = re.compile(r"^[a-f0-9]{64}$")


class GitHubPhasePermits(ExecutionPermits):
    """只在实际派发口读当前 PR 与 QA。完成回放和历史只读验证走原许可账本。"""

    def __init__(self, dsn, read_active_authority, **options):
        super().__init__(dsn, **options)
        self.read_active_authority = read_active_authority

    def begin_dispatch(self, permit_id, action_id):
        with self.connect() as conn:
            conn.execute("SET TRANSACTION READ ONLY")
            action = conn.execute(self.q("SELECT a.purpose,a.status,p.binding->>'plan_binding_digest' AS authority "
                                         "FROM {s}.actions a JOIN {s}.permits p ON p.id=a.permit_id "
                                         "WHERE a.id=%s AND p.id=%s"), (action_id, permit_id)).fetchone()
        require(action is not None and action["status"] == "RESERVED", "PERMIT_ACTION_NOT_DISPATCHABLE")
        if action["purpose"] == "EXECUTE":
            # 网络与账本没有共享事务。源端已观察到的换版/撤回拒绝派发；本机许可行锁决定在途边界。
            require(self.read_active_authority()["binding_digest"] == action["authority"],
                    "GITHUB_NATIVE_PHASE_DISPATCH_AUTHORITY_CHANGED")
        return super().begin_dispatch(permit_id, action_id)


class GitHubApprovedPhaseInstallation(ApprovedPhaseInstallation):
    """复用既有实物预检、独立 QA 与有限预算，单独绑定 GitHub 的历史审批与执行器版本。"""

    def __init__(self, filename, *, check_resources, permit_reader_dsn_file=None):
        super().__init__(filename, check_resources=check_resources, permit_reader_dsn_file=permit_reader_dsn_file)
        self.adapter_digest = digest({str(path.relative_to(ROOT)): sha256(path.read_bytes()).hexdigest()
                                      for path in (Path(__file__).resolve(), CLI,
                                                   CLI.with_name("github-phase-plan-source.js"),
                                                   CLI.with_name("phase-plan-reviews.js"),
                                                   Path(__file__).with_name("qa_approved_phase.py").resolve())})
        self.config_digest = digest({"authority": AUTHORITY, "config": self.config_digest, "adapter": self.adapter_digest})
        self.archive = ROOT / "artifacts/github-native-phase-approvals"
        if permit_reader_dsn_file is None:
            self.store = GitHubPhasePermits(self.store.dsn, self.current_plan)

    def _read_authority(self, archive=None):
        require(json.loads(read_private(self.filename, limit=65536)) == self.settings and
                json.loads(read_private(self.phase_file, limit=65536)) == self.phase,
                "GITHUB_NATIVE_PHASE_INSTALLATION_CHANGED")
        settings = self.settings
        mode = ["--native-history", str(archive)] if archive else ["--native-authority"]
        try:
            process = subprocess.run(["node", str(CLI), *mode, "--review-config", settings["review_config_file"],
                                      "--workbench-dsn-file", settings["workbench_dsn_file"], "--review-id", settings["review_id"],
                                      "--expected-draft-digest", settings["expected_draft_digest"]], cwd=ROOT,
                                     env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")}, stdin=subprocess.DEVNULL,
                                     capture_output=True, timeout=34, check=False)
            if process.returncode != 0:
                failure = json.loads(process.stderr) if len(process.stderr) <= 4096 else {}
                code = failure.get("code") if isinstance(failure, dict) else None
                allowed = {"PHASE_PLAN_ADMISSION_APPROVAL_INACTIVE", "PHASE_PLAN_REVIEW_SOURCE_UNAVAILABLE"}
                raise PermitError(code if code in allowed else "GITHUB_NATIVE_PHASE_APPROVAL_UNAVAILABLE")
            require(len(process.stdout) <= 524288, "GITHUB_NATIVE_PHASE_APPROVAL_TOO_LARGE")
            value = json.loads(process.stdout)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            raise PermitError("GITHUB_NATIVE_PHASE_APPROVAL_UNAVAILABLE") from None
        status = "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL" if archive else "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT"
        require(isinstance(value, dict) and value.get("status") == status and
                all(value.get(key) is False for key in ("execution_authorized", "final_eligible", "release_authorized")) and
                value.get("review_id") == settings["review_id"] and
                SHA256.fullmatch(value.get("approval_binding_sha256") or "") and
                value.get("approval_current_status") in ({"APPROVED_FOR_ADMISSION", "REVOKED"} if archive else {"APPROVED_FOR_ADMISSION"}),
                "GITHUB_NATIVE_PHASE_APPROVAL_MISMATCH")
        return value

    def _handoff(self, authority):
        frozen = authority["draft"]
        binding = frozen["binding"]
        native = frozen["native_source"]
        source = native["plan_basis"]
        task = source["task"]
        plan = binding["plan"]
        require(binding["authority"] == "GITHUB_APP_PHASE_PLAN_QA_REVIEW" and
                frozen["binding_digest"] == self.settings["expected_draft_digest"] and
                authority["reviewer_actor_id"] != self.phase["actor_ref"] and
                binding["run_id"] == source["run_id"] == self.phase["run_id"] and task["source"] == binding["source"] and
                task["source"]["kind"] == "GITHUB_PULL_REQUEST" and task["business_pack"]["pack_id"] == "saas-support" and
                native["product_id"] == "evid-support" and SHA256.fullmatch(source["bundle_digest"]) and
                all(binding[side + "_sha"] == task["comparison"][side]["commit"] == self.phase[side + "_sha"] for side in SIDES) and
                plan["normative_assertion"]["authority_scope"] == "LOCAL_CALIBRATION" and
                plan["obligation_ref"] == "R6:NEW_FACTS_NEW_ASSESSMENT" and plan["observation_field"] == "new_job_created",
                "GITHUB_NATIVE_PHASE_APPROVED_SCOPE_MISMATCH")
        # 只用稳定身份计算执行摘要。撤回状态改变历史可用性，不能换掉已派发操作的计划身份。
        identity = {key: authority[key] for key in ("review_id", "decision_command_id", "reviewer_actor_id",
                                                   "approval_binding_sha256", "draft")}
        return {"status": "ACCEPTED_PHASE_PLAN_REVALIDATED", "binding": {**binding, "bundle_digest": source["bundle_digest"]},
                "binding_digest": digest({"authority": AUTHORITY, "approval": identity, "adapter": self.adapter_digest}),
                "authority": authority}

    def current_plan(self):
        return self._handoff(self._read_authority())

    def _archive_file(self, binding_digest):
        require(isinstance(binding_digest, str) and SHA256.fullmatch(binding_digest), "GITHUB_NATIVE_PHASE_ARCHIVE_ID_INVALID")
        return self.archive / (binding_digest + ".private.json")

    def _seal_authority(self, handoff):
        """先封存、再签发许可；原子创建同内容的记录，准入重试不能覆盖原审批。"""
        self.archive.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(self.archive.resolve() == self.archive and not self.archive.stat().st_mode & 0o077,
                "GITHUB_NATIVE_PHASE_ARCHIVE_DIRECTORY_INVALID")
        path = self._archive_file(handoff["binding_digest"])
        raw = canonical(handoff["authority"]) + b"\n"
        temporary = None
        try:
            with NamedTemporaryFile(dir=self.archive, delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            try:
                os.link(temporary, path)
            except FileExistsError:
                pass
            require(read_private(path, limit=524288) == raw, "GITHUB_NATIVE_PHASE_ARCHIVE_CONFLICT")
            fd = os.open(self.archive, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def _pair(self, handoff, sides, qa):
        native = handoff["authority"]["draft"]["native_source"]
        compared = native["plan_basis"]["task"]["comparison"]
        for side in SIDES:
            planned = private(Path(self.phase[side]["directory"]) / "preparation-manifest.json")["inputs"]["planned_candidate"]
            observed = sides[side]["basis"]["candidate"]
            require(planned["repository_url"] == native["repository_url"] and
                    observed["sut_commit"] == compared[side]["commit"] and observed["sut_tree"] == compared[side]["tree"],
                    "GITHUB_NATIVE_PHASE_DEPLOYED_GIT_MISMATCH")
        return pair_binding(self.phase, handoff, sides, qa) | {"execution_config_digest": self.config_digest}

    def admit(self):
        """准入前后均需当前同意。先对照已部署实物，只有首次准入消耗初态预检。"""
        handoff = self.current_plan()
        directory = attempt_directory()
        with experiment_locks(self.phase):
            qa = qa_identity(self.phase, directory)
            sides = {side: inspect_side(self.phase, side, fresh=False) for side in SIDES}
            binding = self._pair(handoff, sides, qa)
            previous = self.store.find_binding(binding)
            if previous is None:
                sides = {side: inspect_side(self.phase, side, fresh=True) for side in SIDES}
            current = self.current_plan()
            require(self._pair(current, sides, qa) == binding, "GITHUB_NATIVE_PHASE_ADMISSION_DRIFT")
            self._seal_authority(current)
            permit = self.store.admit(binding, actor_ref=self.phase["actor_ref"], limits=self.phase["limits"],
                                      ttl_seconds=self.phase["ttl_seconds"])
            save_private(directory / "admission.private.json", {"permit_id": str(permit["id"]), "binding": binding,
                         "authority": AUTHORITY, "qa": qa, "preflight": sides if previous is None else None,
                         "replayed": previous is not None, "final_eligible": False})
        return {"status": permit["status"], "permit_id": str(permit["id"]), "binding_digest": permit["binding_digest"],
                "attempt": directory.name, "business_executed": False, "final_eligible": False}

    def run(self, permit_id, side):
        """启动时核对当前决定，已有完成动作按原账本恢复。任何新动作在 begin_dispatch 再核验。"""
        binding = self.permit(permit_id)["binding"]
        require(binding["plan_binding_digest"] == self.current_plan()["binding_digest"], "GITHUB_NATIVE_PHASE_PLAN_CHANGED")
        directory = attempt_directory()
        with experiment_locks(self.phase):
            qa = qa_identity(self.phase, directory)
            require(digest(qa) == binding["qa_binding_digest"], "QA_PHASE_CHECKER_CHANGED")
            # GuardedPhaseExecution 复用冻结后的执行身份。GitHubPhasePermits 单独负责外部动作的实时授权。
            executor = GuardedPhaseExecution(side_args(self.phase, side), permits=self.store, permit_id=permit_id,
                                             side=side, fresh_authority=lambda: binding["plan_binding_digest"])
            result = executor.run()
        save_private(directory / "result.private.json", {"status": "OBSERVED", "result": result, "permit_id": str(permit_id),
                     "side": side, "final_eligible": False})
        return {"status": "OBSERVED", "permit_id": str(permit_id), "side": side, "attempt": directory.name,
                "independent_qa": "NOT_RUN", "final_eligible": False}

    def verified_plan(self, binding, *, historical=True):
        """基类的独立 `check` 仅使用原件，可在撤回后使用历史审批。`run` 有独立的当前决定校验。"""
        require(binding["executor_digest"] == executor_digest(), "QA_PHASE_EXECUTION_BASIS_CHANGED")
        archive = self._archive_file(binding["plan_binding_digest"]) if historical else None
        handoff = self._handoff(self._read_authority(archive))
        require(handoff["binding_digest"] == binding["plan_binding_digest"], "GITHUB_NATIVE_PHASE_ARCHIVE_CONFLICT")
        return handoff

    def originals(self, permit_id):
        """读取原许可与双侧检查回执。当前 PR 可以演进，原件仍绑定此前实际执行的候选。"""
        with experiment_locks(self.phase):
            snapshot = self.store.snapshot(permit_id)
            permit = snapshot["permit"]
            binding = permit["binding"]
            require(binding["execution_config_digest"] == self.config_digest and permit["binding_digest"] == digest(binding),
                    "GITHUB_NATIVE_PHASE_RESULT_PERMIT_MISMATCH")
            handoff = self.verified_plan(binding)
            approved = handoff["authority"]
            plan = handoff["binding"]["plan"]
            qa = qa_identity(self.phase, attempt_directory())
            require(digest(qa) == binding["qa_binding_digest"], "QA_PHASE_CHECKER_CHANGED")
            sides = {side: completed_side(self.result_phase, snapshot, permit_id, side, side_plan(plan, side), qa) for side in SIDES}
            evidence = {"schema_version": 1, "kind": "PAIRED_PHASE_OBSERVATIONS", "authority": AUTHORITY,
                        "run_id": binding["run_id"], "parent_bundle_digest": handoff["binding"]["bundle_digest"],
                        "permit_id": str(permit_id), "permit_binding_digest": permit["binding_digest"],
                        "plan_binding_digest": binding["plan_binding_digest"], "qa_binding_digest": binding["qa_binding_digest"],
                        "baseline_sha": binding["baseline"]["candidate_sha"], "candidate_sha": binding["candidate"]["candidate_sha"],
                        "plan": plan, "github_source": handoff["binding"]["source"],
                        "sides": {side: sides[side][0] for side in SIDES}, "qa_follow_up": {side: sides[side][1] for side in SIDES},
                        "plan_approval": {key: approved[key] for key in ("review_id", "decision_command_id", "approval_binding_sha256")},
                        "business_reexecuted": False, "agent_coverage_updated": False, "final_eligible": False, "release_authorized": False}
            evidence["comparison"] = compare_phase_axes(plan, evidence["sides"])
            return {"status": "GITHUB_NATIVE_PHASE_RESULT_HANDOFF_READY", "evidence": evidence, "evidence_digest": digest(evidence),
                    "plan_approval_current_status": approved["approval_current_status"],
                    "execution_permission_current_status": permit["status"], "original_qa_receipts_revalidated": True,
                    "fresh_business_execution": False, "final_eligible": False, "release_authorized": False}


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
            (args.action == "results") == bool(args.permit_reader_dsn_file), "GITHUB_NATIVE_PHASE_COMMAND_INVALID")
    controller = GitHubApprovedPhaseInstallation(args.config.absolute(), check_resources=args.action in {"admit", "run"},
                                                 permit_reader_dsn_file=args.permit_reader_dsn_file)
    if args.action == "admit":
        result = controller.admit()
    elif args.action in {"run", "check"}:
        result = controller.run(args.permit_id, args.side) if args.action == "run" else controller.check(args.permit_id, args.side)
    elif args.action == "results":
        original = controller.originals(args.permit_id)
        path = attempt_directory() / "github-paired-result.private.json"
        save_private(path, original)
        result = {key: value for key, value in original.items() if key != "evidence"} | {"output": str(path.relative_to(ROOT))}
    else:
        controller.permit(args.permit_id)
        if args.action == "revoke":
            controller.store.revoke(args.permit_id, actor_ref=controller.phase["actor_ref"])
        snapshot = controller.store.snapshot(args.permit_id)
        result = {"status": snapshot["permit"]["status"], "permit_id": str(args.permit_id),
                  "used": snapshot["permit"]["used"], "action_count": len(snapshot["actions"]), "final_eligible": False}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
