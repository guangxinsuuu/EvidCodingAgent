#!/usr/bin/env python3
"""从 GitHub C1 的独立失败和新批准的 C2，开启另一组实际 B/C2 复验。"""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from uuid import NAMESPACE_URL, uuid5

from execution_permits import require
from github_r6_recheck_readback import open_readback, read_closed_recheck
from github_r6_repair_recheck import CUSTODY as C1_CUSTODY, GitHubR6RepairRecheck, GitHubRepairRecheckPermits
from phase_evidence import digest, read_private
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import ROOT, SIDES, load_config
from saas_r6_recheck_originals import project_originals
from saas_r6_repair_recheck import ACTOR, SCOPE_PATH

FOLLOWUP_CUSTODY = C1_CUSTODY.with_name("repair-follow-up-custody.js")
SETTINGS = {"schema_version", "phase_config_file", "repair_ticket_file", "prior_registered_audit_file"}
TICKET = {"classification", "subject", "subject_digest", "verified_git_repository", "original_phase_file",
          "original_permit_id", "workbench_dsn_file", "prior_recheck_ticket_file", "prior_recheck_permit_id",
          "prior_recheck_result_config_file", "prior_recheck_worker_config_file"}


class GitHubR6FollowUpRecheck(GitHubR6RepairRecheck):
    """沿用原生执行、观察和门禁。线性继承前驱的 QA 身份，只接受新 Git 实物和新许可。"""

    def __init__(self, filename, *, check_resources, permit_reader_dsn_file=None):
        self.filename = filename
        self.settings = settings = json.loads(read_private(filename, limit=65536))
        require(isinstance(settings, dict) and set(settings) == SETTINGS and settings["schema_version"] == 1 and
                all(isinstance(settings[k], str) and Path(settings[k]).is_absolute() for k in SETTINGS - {"schema_version"}),
                "GITHUB_R6_FOLLOWUP_INSTALLATION_INVALID")
        self.phase_file, self.ticket_file = map(Path, (settings["phase_config_file"], settings["repair_ticket_file"]))
        self.ticket_bytes = read_private(self.ticket_file, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        require(isinstance(ticket, dict) and set(ticket) == TICKET and
                ticket["classification"] == "LOCAL_LIVE_CODEX_SAAS_R6_FOLLOW_UP" and
                ticket["prior_recheck_result_config_file"] == settings["prior_registered_audit_file"],
                "GITHUB_R6_FOLLOWUP_TICKET_INVALID")
        self.subject, self.subject_digest = ticket["subject"], ticket["subject_digest"]
        require(digest(self.subject) == self.subject_digest and self.subject["schema_version"] == 2 and
                self.subject["provider_mode"] == "live" and self.subject["source"]["changed_paths"] == [SCOPE_PATH] and
                self.subject["current_candidate_coverage"] == [] and all(self.subject[key] is False for key in
                  ("execution_authorized", "final_eligible", "release_authorized")), "GITHUB_R6_FOLLOWUP_SUBJECT_INVALID")
        self.check_custody()

        previous_file = Path(settings["prior_registered_audit_file"])
        # 首次复验是 C2 的直接前驱。禁止把本轮配置再次递归当作已关闭的前驱读取。
        prior, previous_permit = open_readback(previous_file, expected_version=1)
        require(all(action["status"] == "COMPLETED" for action in prior.store.snapshot(previous_permit)["actions"]),
                "GITHUB_R6_FOLLOWUP_PREDECESSOR_UNSETTLED")
        recheck = project_originals(read_closed_recheck(prior, previous_permit), prior.subject,
                                    json.loads(prior.ticket_bytes)["verified_git_repository"])
        previous = self.subject["prior_recheck"]
        before, after = prior.subject["source"], self.subject["source"]
        require(ticket["original_phase_file"] == str(prior.original.filename) and
                ticket["original_permit_id"] == str(prior.original_permit) and
                ticket["prior_recheck_ticket_file"] == str(prior.ticket_file) and
                ticket["prior_recheck_permit_id"] == previous["permit_id"] == str(previous_permit) and
                previous["previous_repair_input"] == before["repair_input"] and
                previous["experiment_run_id"] == prior.run_id and previous["subject_digest"] == prior.subject_digest and
                previous["evidence_digest"] == digest(recheck) and recheck["verdict"] == "SCOPED_R6_RECHECK_REQUIRES_REVIEW" and
                after["comparison_baseline"] == before["comparison_baseline"] and after["repair_input"] == before["candidate"] and
                after["candidate"]["commit"] not in {entry["commit"] for entry in (
                    before["comparison_baseline"], before["repair_input"], before["candidate"])} and
                self.subject["retained_obligation"] == prior.subject["retained_obligation"] and
                self.subject["project"] == prior.subject["project"], "GITHUB_R6_FOLLOWUP_PREDECESSOR_CHANGED")
        require(permit_reader_dsn_file is None or not check_resources, "GITHUB_R6_FOLLOWUP_READER_IS_HISTORICAL")
        if permit_reader_dsn_file is not None:
            self.phase, self.result_phase = load_result_phase(self.phase_file, permit_reader_dsn_file)
        else:
            self.phase = self.result_phase = load_config(self.phase_file, check_resources=check_resources)
        self.run_id = str(uuid5(NAMESPACE_URL, "egap.saas/github-r6-followup-recheck/1/" + self.subject_digest))
        self.candidates = {"baseline": after["comparison_baseline"], "candidate": after["candidate"]}
        require(self.phase["run_id"] == self.run_id and self.phase["actor_ref"] == ACTOR and
                all(self.phase[side + "_sha"] == self.candidates[side]["commit"] for side in SIDES) and
                self.phase["qa"] == prior.phase["qa"] and self.phase["limits"] == prior.phase["limits"] and
                self.phase["ttl_seconds"] <= prior.phase["ttl_seconds"], "GITHUB_R6_FOLLOWUP_EXECUTION_SCOPE_CHANGED")
        self.origin, self.original, self.original_binding = prior.origin, prior.original, prior.original_binding
        self.repository, self.origin_plan_digest = prior.repository, prior.origin_plan_digest
        self.plan = {**prior.plan, "candidate_sha": self.candidates["candidate"]["commit"]}
        self.config_digest = digest({"settings": settings, "phase": self.phase, "subject": self.subject_digest,
                                     "prior": prior.config_digest, "c1_evidence": previous["evidence_digest"],
                                     "runner": sha256(Path(__file__).read_bytes()).hexdigest(),
                                     "custody": sha256(FOLLOWUP_CUSTODY.read_bytes()).hexdigest()})
        self.store = (PhasePermitReader(permit_reader_dsn_file) if permit_reader_dsn_file is not None else
                      GitHubRepairRecheckPermits(read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip()))

    def check_custody(self):
        """复验端核对新批准对应的已结算派发和封存 Git 对象。"""
        run = subprocess.run(("node", str(FOLLOWUP_CUSTODY), str(self.ticket_file)), cwd=ROOT, stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=20, check=False)
        require(run.returncode == 0 and json.loads(run.stdout) == {"status": "REPAIR_FOLLOWUP_CUSTODY_VERIFIED",
                "subject_digest": self.subject_digest, "release_authorized": False} and
                read_private(self.ticket_file, limit=65536) == self.ticket_bytes, "GITHUB_R6_FOLLOWUP_CUSTODY_UNVERIFIED")
