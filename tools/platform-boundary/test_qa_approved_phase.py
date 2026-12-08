"""验证 QA 交接的固定业务范围及撤回后对账资格。"""
from contextlib import nullcontext
from copy import deepcopy
import json
from pathlib import Path
from subprocess import CompletedProcess
import tempfile
from unittest import TestCase
from unittest.mock import Mock, patch

import qa_approved_phase as trial
from execution_permits import PermitError
from test_phase_review import fixture


class QaApprovedPhaseTests(TestCase):
    def test_evidence_compares_each_version_and_the_same_control_across_versions(self):
        plan = {"expected_baseline": "true", "expected_candidate": "false", "control_relation": "DIFFERENT",
                "phase_control_forecast": {"baseline": "SAME", "candidate": "DIFFERENT", "control_across_versions": "SAME"}}
        observations = {side: {"plan_observations": {"actual": {"main": side == "baseline", "control": True},
                        "assertion": {"satisfied": side == "baseline"}}} for side in trial.SIDES}
        pair = trial.compare_phase_axes(plan, observations)
        self.assertEqual(pair["phase_control_observations"]["actual"], plan["phase_control_forecast"])
        self.assertEqual(pair["control_relation_matches"], {"baseline": True, "candidate": True})
        self.assertEqual(trial.side_plan(plan, "baseline")["control_relation"], "SAME")
        self.assertEqual(plan["control_relation"], "DIFFERENT")
        observations["candidate"]["plan_observations"]["actual"]["control"] = None
        incomplete = trial.compare_phase_axes(plan, observations)
        self.assertEqual(incomplete["status"], "INCOMPLETE_PAIR")
        self.assertNotIn("phase_control_observations", incomplete)

    def test_historical_receipt_cannot_authorize_dispatch_or_cross_candidate(self):
        installation = trial.ApprovedPhaseInstallation.__new__(trial.ApprovedPhaseInstallation)
        installation.phase, child, _, _ = fixture()
        installation.filename, installation.phase_file = Path("/private/approval"), Path("/private/phase")
        installation.settings = {"review_config_file": "/private/review", "workbench_dsn_file": "/private/dsn",
                                 "review_id": "e" * 64, "expected_draft_digest": "f" * 64}
        child["binding"]["plan"]["normative_assertion"] = {"authority_scope": "LOCAL_CALIBRATION"}
        frozen = {"status": "SCOPED_PHASE_APPROVAL_REVALIDATED", "handoff_scope": "EXECUTION_ADMISSION_ONLY",
                  "binding_digest": "b" * 64, "execution_authorized": False, "release_authorized": False,
                  "binding": {"authority": "LOCAL_QA_REVIEWED_SCOPED_PHASE", "review_id": "e" * 64,
                              "reviewer_actor_id": "lab:qa", "draft_binding_digest": "f" * 64, "draft": child["binding"]}}
        def original(path, **_):
            return json.dumps(installation.phase if path == installation.phase_file else installation.settings).encode()
        def response(value):
            return CompletedProcess([], 0, stdout=json.dumps(value).encode())
        with patch.object(trial, "read_private", side_effect=original), patch.object(trial.subprocess, "run") as native:
            native.return_value = response(frozen)
            active = installation.current_plan()
            self.assertNotIn("--history", native.call_args.args[0])
            history = frozen | {"status": "SCOPED_PHASE_APPROVAL_HISTORY_REVALIDATED", "handoff_scope": "HISTORICAL_OWNED_RESULTS_ONLY"}
            native.return_value = response(history)
            self.assertEqual(installation.current_plan(historical=True)["binding_digest"], active["binding_digest"])
            self.assertIn("--history", native.call_args.args[0])
            with self.assertRaisesRegex(PermitError, "QA_PHASE_APPROVAL_INVALID"):
                installation.current_plan()
            other = deepcopy(frozen)
            other["binding"]["draft"]["candidate_sha"] = "0" * 40
            native.return_value = response(other)
            with self.assertRaisesRegex(PermitError, "QA_PHASE_APPROVAL_SCOPE_MISMATCH"):
                installation.current_plan()

    def test_recheck_between_preflight_and_permit_aborts_without_admission(self):
        config, handoff, sides, qa = fixture()
        installation = trial.ApprovedPhaseInstallation.__new__(trial.ApprovedPhaseInstallation)
        installation.phase, installation.config_digest, installation.store = config, "0" * 64, Mock()
        installation.store.find_binding.return_value = None
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(trial, "attempt_directory", return_value=Path(folder)),
              patch.object(trial, "experiment_locks", return_value=nullcontext()),
              patch.object(trial, "qa_identity", return_value=qa),
              patch.object(trial, "inspect_side", side_effect=lambda _config, side, **_options: sides[side]),
              patch.object(installation, "current_plan", side_effect=[handoff, PermitError("QA_PHASE_APPROVAL_UNAVAILABLE")])):
            with self.assertRaisesRegex(PermitError, "QA_PHASE_APPROVAL_UNAVAILABLE"):
                installation.admit()
        installation.store.admit.assert_not_called()
