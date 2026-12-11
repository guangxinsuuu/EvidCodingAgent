"""后续复验沿用真实客服 Runner 与 QA，准入前重验直接前驱、新源码批准和原义务。"""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
import subprocess
from uuid import NAMESPACE_URL, UUID, uuid5

from execution_permits import ExecutionPermits
from phase_evidence import digest, read_private, require
from phase_result_reader import PhasePermitReader, load_result_phase
from phase_review import load_config
from saas_r6_followup_source import open_prior_recheck, prove_closed_counterexample
from saas_r6_repair_recheck import ACTOR, ROOT, SCOPE_PATH, SHA, SaasAdmissionRepairRecheck


TICKET_KIND = "LOCAL_LIVE_CODEX_SAAS_R6_FOLLOW_UP"
CUSTODY = ROOT / "apps/review-workbench/dist/repair-follow-up-custody.js"


class SaasAdmissionFollowUpRecheck(SaasAdmissionRepairRecheck):
    """每次复验登记自己的执行器及许可。前驱审查保留原摘要、数据和独立结果。"""

    def __init__(self, filename, *, lineage, check_resources, permit_reader_dsn_file=None, original_permit_reader_dsn_file=None):
        self.filename = filename
        self.settings = json.loads(read_private(filename, limit=65536))
        require(set(self.settings) == {"schema_version", "phase_config_file", "repair_ticket_file"} and
                self.settings["schema_version"] == 1 and all(Path(self.settings[key]).is_absolute() for key in
                    ("phase_config_file", "repair_ticket_file")), "SAAS_R6_FOLLOWUP_RECHECK_CONFIG_INVALID")
        self.phase_file = Path(self.settings["phase_config_file"])
        self.ticket_file = Path(self.settings["repair_ticket_file"])
        self.ticket_bytes = read_private(self.ticket_file, limit=65536)
        ticket = json.loads(self.ticket_bytes)
        require(ticket["classification"] == TICKET_KIND and set(ticket) == {"classification", "subject", "subject_digest",
                "verified_git_repository", "original_phase_file", "original_permit_id", "workbench_dsn_file",
                "prior_recheck_ticket_file", "prior_recheck_permit_id", "prior_recheck_result_config_file",
                "prior_recheck_worker_config_file"}, "SAAS_R6_FOLLOWUP_RECHECK_TICKET_INVALID")
        self.subject = subject = ticket["subject"]
        self.subject_digest = ticket["subject_digest"]
        require(subject["schema_version"] == 2 and subject["kind"] == "LOCAL_REPAIR_RECHECK_SOURCE" and
                subject["provider_mode"] == "live" and digest(subject) == self.subject_digest and
                subject["current_candidate_coverage"] == [] and all(subject.get(flag) is False for flag in
                ("execution_authorized", "final_eligible", "release_authorized")), "SAAS_R6_FOLLOWUP_RECHECK_SUBJECT_INVALID")
        self.check_custody()

        source_config = Path(ticket["prior_recheck_result_config_file"])
        prior = open_prior_recheck(source_config, lineage)
        self.original_file = prior.original_file
        self.original_permit = prior.original_permit
        self.original = prior.original
        self.origin_plan_digest = prior.origin_plan_digest
        # 每一环都核对直接前驱的两侧 QA。逐层回到最初失败，候选的 Git 父对象始终是直接前驱。
        previous = subject["prior_recheck"]
        previous_permit = UUID(previous["permit_id"])
        closed = prove_closed_counterexample(prior, previous_permit)
        identities = [subject["source"][key] for key in ("comparison_baseline", "repair_input", "candidate")]
        require(all(set(row) == {"commit", "tree"} and all(SHA.fullmatch(item) for item in row.values()) for row in identities) and
                len({row["commit"] for row in identities}) == 3 and subject["source"]["changed_paths"] == [SCOPE_PATH],
                "SAAS_R6_FOLLOWUP_RECHECK_GIT_IDENTITY_INVALID")
        baseline, repair_input, candidate = identities
        require(ticket["original_phase_file"] == str(prior.original_file) and ticket["original_permit_id"] == str(prior.original_permit) and
                ticket["prior_recheck_ticket_file"] == str(prior.ticket_file) and ticket["prior_recheck_permit_id"] == str(previous_permit) and
                all(previous[key] == closed[key] for key in ("permit_id", "experiment_run_id", "subject_digest", "evidence_digest")) and
                baseline == prior.subject["source"]["comparison_baseline"] and repair_input == closed["candidate"] and
                previous["previous_repair_input"] == prior.subject["source"]["repair_input"] and
                subject["retained_obligation"] == prior.subject["retained_obligation"] and subject["project"] == prior.subject["project"],
                "SAAS_R6_FOLLOWUP_RECHECK_C1_ORIGINALS_CHANGED")

        require((permit_reader_dsn_file is None) == (original_permit_reader_dsn_file is None),
                "SAAS_R6_FOLLOWUP_RECHECK_READER_PAIR_REQUIRED")
        if permit_reader_dsn_file is not None:
            require(not check_resources and str(original_permit_reader_dsn_file) ==
                    json.loads(read_private(source_config, limit=16384))["original_permit_reader_dsn_file"],
                    "SAAS_R6_FOLLOWUP_RECHECK_ORIGINAL_READER_CHANGED")
            self.phase, self.result_phase = load_result_phase(self.phase_file, permit_reader_dsn_file)
        else:
            self.phase = self.result_phase = load_config(self.phase_file, check_resources=check_resources)
        self.run_id = str(uuid5(NAMESPACE_URL, "egap.saas/local-r6-repair-recheck/2/" + self.subject_digest))
        require(self.phase["run_id"] == self.run_id and self.phase["actor_ref"] == ACTOR and
                self.phase["baseline_sha"] == baseline["commit"] and self.phase["candidate_sha"] == candidate["commit"] and
                self.phase["qa"] == prior.phase["qa"] and self.phase["limits"] == prior.phase["limits"] and
                self.phase["ttl_seconds"] <= prior.phase["ttl_seconds"], "SAAS_R6_FOLLOWUP_RECHECK_EXECUTION_SCOPE_CHANGED")
        self.plan = {**prior.plan, "candidate_sha": candidate["commit"]}
        self.config_digest = digest({"settings": self.settings, "phase": self.phase, "subject": self.subject_digest,
                                     "prior": prior.config_digest, "previous_evidence": closed["evidence_digest"],
                                     "runner": sha256(Path(__file__).read_bytes()).hexdigest(),
                                     "custody": sha256(CUSTODY.read_bytes()).hexdigest()})
        self.store = (PhasePermitReader(permit_reader_dsn_file) if permit_reader_dsn_file is not None else
                      ExecutionPermits(read_private(Path(self.phase["experiment_dsn_file"]), limit=16384).decode().strip()))

    def check_custody(self):
        """C2 必须在新批准的精确派发中结算，并提供同一独立 Git 封存。"""
        value = subprocess.run(("node", str(CUSTODY), str(self.ticket_file)), cwd=ROOT,
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=False)
        require(value.returncode == 0 and json.loads(value.stdout) == {
            "status": "REPAIR_FOLLOWUP_CUSTODY_VERIFIED", "subject_digest": self.subject_digest, "release_authorized": False},
            "SAAS_R6_FOLLOWUP_RECHECK_CUSTODY_UNVERIFIED")


def open_r6_recheck(filename, *, lineage=(), **options):
    """正式入口选择登记的协议。票型不能在同一实例存续期间发生变化。"""
    raw = read_private(filename, limit=65536)
    ticket_path = Path(json.loads(raw)["repair_ticket_file"])
    ticket = read_private(ticket_path, limit=65536)
    kind = json.loads(ticket)["classification"]
    identity = ticket_path.resolve(strict=True)
    require(identity not in lineage, "SAAS_R6_FOLLOWUP_RECHECK_LINEAGE_CYCLE")
    trial = (SaasAdmissionFollowUpRecheck(filename, lineage=(*lineage, identity), **options) if kind == TICKET_KIND else
             SaasAdmissionRepairRecheck(filename, **options))
    require(trial.ticket_bytes == ticket and read_private(filename, limit=65536) == raw,
            "SAAS_R6_RECHECK_INSTALLATION_CHANGED")
    return trial
