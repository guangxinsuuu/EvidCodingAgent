"""准入组合边界；模型计划不能自行补建资源、替换版本或继承归档业务效果。"""
from contextlib import nullcontext
from copy import deepcopy
from pathlib import Path
import json
import tempfile
from unittest import TestCase
from unittest.mock import Mock, patch
from uuid import uuid4

import phase_review as review
from execution_permits import PermitError


def fixture():
    config = {"run_id": str(uuid4()), "baseline_sha": "a" * 40, "candidate_sha": "b" * 40,
              "actor_ref": "lab:review", "limits": {"product_requests": 12, "source_steps": 16, "observations": 40, "reconciliation": 4, "qa_checks": 2},
              "ttl_seconds": 3600}
    handoff = {"status": "ACCEPTED_PHASE_PLAN_REVALIDATED", "binding_digest": "c" * 64,
        "binding": {k: config[k] for k in ("run_id", "baseline_sha", "candidate_sha")}}
    handoff["binding"]["plan"] = {"main_case": "late_usage", "control_case": "post_claim_usage", "contract_ref": "phase-review-plan.v2",
                                   "fixture_digest": review.digest(review.phase_usage_recipe()),
                                   "first_submit_policy_digest": review.POLICY_DIGEST}
    sides = {}
    for side in review.SIDES:
        sides[side] = {"basis": {"experiment_id": side + "_fresh", "candidate": {"deployment_id": side + "_deployment"},
            "platform": {"project": "shared-trusted-native-platform"}, "experiment_access": {"project": side + "_access"},
            "commercial_source": {"project": side + "_source"}, "model": {"model": {"name": "local-model", "digest": "d" * 64},
                "outlet_image_id": "sha256:" + "e" * 64, "outlet_source_sha256": "f" * 64, "max_calls": 6, "max_output_tokens": 1024}},
            "seed": {"scenario_specs": review.fresh_usage_specs("2026-11-19T00:00:00Z"), "bindings": {"cases": [
                {"label": label, **{key: side + "_" + label + "_" + key for key in
                 ("customer_id", "invoice_id", "subscription_id", "conversation_id")}}
                for label in ("late_usage", "post_claim_usage")]}}}
    return config, handoff, sides, {"image_id": "qa-exact", "publication": {"commit": "fixed"}}


class PhaseReviewTests(TestCase):
    def test_stop_control_does_not_require_deleted_deployments_or_runtime_connection(self):
        config, _, _, _ = fixture()
        config.update(schema_version=1, runtime_dsn_file="/missing/runtime.private", experiment_dsn_file="/private/permits.private",
                      source_reader_configs=["/missing/source.private"], qa={"repository":"/missing/qa", "commit":"a" * 40,
                      "reader_config":"/missing/qa.private", "checker_build":"/missing/build.json"})
        for side in review.SIDES:
            config[side]={key: "/missing/" + key if key in review.PATH_KEYS else "fixed-local-id" for key in review.SIDE_KEYS}
            config[side]["directory"]=str(review.ROOT / "artifacts/phase-experiments" / (side + "_removed"))
        def read(path, **kwargs):
            if path == Path("/private/config.json"): return json.dumps(config).encode()
            if path == Path("/private/permits.private"): return b"private-test-dsn"
            raise AssertionError("stop control must not read unavailable Runtime or source credentials")
        with patch.object(review, "read_private", side_effect=read):
            self.assertEqual(review.load_config(Path("/private/config.json"), check_resources=False), config)

    def test_pair_binds_actual_resources_configuration_and_exact_plan(self):
        config, handoff, sides, qa = fixture()
        result = review.pair_binding(config, handoff, sides, qa)
        self.assertEqual(result["execution_config_digest"], review.digest(config))
        self.assertEqual(result["plan_binding_digest"], handoff["binding_digest"])
        self.assertEqual(result["candidate"]["model_call_cap"], 6)
        self.assertEqual(result["candidate"]["deployment_binding_digest"], review.digest(sides["candidate"]["basis"]))

    def test_swapped_version_model_input_and_reused_objects_are_not_comparable(self):
        for case in ("version", "model", "input", "deployment", "access", "source", "object", "plan"):
            config, handoff, sides, qa = fixture()
            with self.subTest(case=case):
                b, c = (sides[s] for s in review.SIDES)
                if case == "version": handoff["binding"]["candidate_sha"] = config["baseline_sha"]
                if case == "model": c["basis"]["model"]["model"]["digest"] = "9" * 64
                if case == "input": c["seed"]["scenario_specs"][0]["kind"] = "different-input"
                if case == "deployment": c["basis"]["candidate"] = b["basis"]["candidate"]
                if case == "access": c["basis"]["experiment_access"] = b["basis"]["experiment_access"]
                if case == "source": c["basis"]["commercial_source"] = b["basis"]["commercial_source"]
                if case == "object": c["seed"]["bindings"]["cases"][0]["invoice_id"] = b["seed"]["bindings"]["cases"][1]["invoice_id"]
                if case == "plan": handoff["binding"]["plan"]["control_case"] = "unknown"
                with self.assertRaises(PermitError): review.pair_binding(config, handoff, sides, qa)

    def test_pair_rejects_an_equal_but_unregistered_seed_and_a_different_fixture_identity(self):
        config, handoff, sides, qa = fixture()
        different = deepcopy(sides)
        for side in review.SIDES:
            different[side]["seed"]["scenario_specs"][0]["usage_events"][0]["units"] = "7"
        with self.assertRaisesRegex(PermitError, "PHASE_REVIEW_FIXTURE_INPUT_DRIFT"):
            review.pair_binding(config, handoff, different, qa)
        handoff["binding"]["plan"]["fixture_digest"] = "0" * 64
        with self.assertRaisesRegex(PermitError, "PHASE_REVIEW_FIXTURE_IDENTITY_MISMATCH"):
            review.pair_binding(config, handoff, sides, qa)

    def test_first_admission_requires_fresh_preflight_but_replay_does_not_reset_objects(self):
        config, handoff, sides, qa = fixture()
        for replay in (False, True):
            with self.subTest(replay=replay), tempfile.TemporaryDirectory() as folder:
                store = Mock()
                store.find_binding.return_value = {"status": "REVOKED"} if replay else None
                store.admit.return_value = {"id": str(uuid4()), "status": "REVOKED" if replay else "ACTIVE", "binding_digest": "f" * 64}
                with patch.object(review, "attempt_directory", return_value=Path(folder)), \
                     patch.object(review, "experiment_locks", return_value=nullcontext()), \
                     patch.object(review, "current_plan", return_value=handoff) as plan, \
                     patch.object(review, "qa_identity", return_value=qa), \
                     patch.object(review, "inspect_side", side_effect=lambda _, side, **kw: sides[side]) as inspect:
                    result = review.admit(config, store)
                self.assertEqual(plan.call_count, 1 if replay else 2)
                self.assertEqual([c.kwargs["fresh"] for c in inspect.call_args_list], [False, False] if replay else [False, False, True, True])
                self.assertEqual(result["status"], "REVOKED" if replay else "ACTIVE")
                store.admit.assert_called_once()

    def test_changed_plan_between_preflight_and_admission_never_issues_permit(self):
        config, handoff, sides, qa = fixture()
        changed = deepcopy(handoff); changed["binding_digest"] = "9" * 64
        store = Mock();store.find_binding.return_value = None
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(review, "attempt_directory", return_value=Path(folder)), \
             patch.object(review, "experiment_locks", return_value=nullcontext()), \
             patch.object(review, "current_plan", side_effect=[handoff, changed]), \
             patch.object(review, "qa_identity", return_value=qa), \
             patch.object(review, "inspect_side", side_effect=lambda _, side, **kw: sides[side]):
            with self.assertRaisesRegex(PermitError, "PREFLIGHT_DRIFT"): review.admit(config, store)
        store.admit.assert_not_called()

    def test_revoked_qa_or_changed_configuration_cannot_construct_executor(self):
        config, handoff, sides, qa = fixture()
        for failure in ("config", "qa"):
            store = Mock(); binding = review.pair_binding(config, handoff, sides, qa)
            if failure == "config": binding["execution_config_digest"] = "9" * 64
            store.snapshot.return_value = {"permit": {"binding": binding}}
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as folder, \
                 patch.object(review, "attempt_directory", return_value=Path(folder)), \
                 patch.object(review, "experiment_locks", return_value=nullcontext()), \
                 patch.object(review, "qa_identity", side_effect=PermitError("SOURCE_ACCESS_DENIED")), \
                 patch.object(review, "GuardedPhaseExecution") as executor:
                with self.assertRaises(PermitError): review.run_side(config, store, str(uuid4()), "candidate")
                executor.assert_not_called()

    def test_old_binding_with_actual_jobs_is_rejected_before_source_access(self):
        config, _, sides, _ = fixture()
        args = Mock(directory=Path("/private/candidate_fresh"), deployment="candidate_deployment")
        basis = sides["candidate"]["basis"]
        basis["candidate"]["sut_commit"] = config["candidate_sha"]
        seed = sides["candidate"]["seed"]; seed.update(run_id="candidate_fresh", history_reuse=None)
        with patch.object(review, "side_args", return_value=args), patch.object(review, "bind_candidate"), \
             patch.object(review, "private", side_effect=[{"basis": basis}, seed]), \
             patch.object(review.product, "registered_directory", return_value=Path("/private/deployment")), \
             patch.object(review, "PhaseObserver") as observer, patch.object(review, "PhaseSource") as source:
            observer.return_value.counts.return_value = {"jobs": [{"job_id": "already-used"}], "deliveries": [], "model_calls": []}
            with self.assertRaisesRegex(PermitError, "ALREADY_USED"): review.inspect_side(config, "candidate", fresh=True)
            source.assert_not_called()
