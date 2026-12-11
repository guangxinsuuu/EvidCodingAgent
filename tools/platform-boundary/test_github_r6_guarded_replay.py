"""保护新回放时点，复用既有 QA 账本并拒绝借用旧受理批准。"""
from copy import deepcopy
import json
from unittest import TestCase
from uuid import uuid4

from execution_permits import PermitError
from github_r6_guarded_replay import CONTRACT, POLICY, bind_github_replay_plan
from phase_evidence import digest


def approved_replay():
    run = str(uuid4())
    baseline, candidate = "a" * 40, "b" * 40
    source = {"kind": "GITHUB_PULL_REQUEST", "installation_id": "12", "repository_id": "33", "pull_request": 8,
              "target_ref": "refs/heads/main", "target_commit": baseline}
    bundle = "c" * 64
    task = {"source": source, "comparison": {"baseline": {"commit": baseline, "tree": "d" * 40},
                                            "candidate": {"commit": candidate, "tree": "e" * 40}},
            "project_id": "evid-support", "tenant_id": "qa-fixture", "bundle_sha256": bundle,
            "business_pack": {"pack_id": "saas-support"}}
    basis = {"kind": "GITHUB_PHASE_PLAN_QA_PREVIEW", "run_id": run, "bundle_digest": bundle, "task": task}
    contract, policy = (json.loads(path.read_bytes()) for path in (CONTRACT, POLICY))
    expected = policy["assertion"]
    plan = {
        "contract_ref": contract["id"], "contract_digest": digest(contract), "stages": contract["stages"],
        "normative_assertion": {**expected, "policy_ref": policy["id"], "policy_digest": digest(policy),
            "authority_scope": policy["authority_scope"], "obligation_ref": expected["id"],
            "source_material_ref": policy["material_ref"], "source_fragment_sha256": policy["source_fragment_sha256"],
            "coverage_claim": "SCOPED_OBSERVATION_ONLY"},
        "fixture_digest": digest(contract["fixture"]),
        "obligation_ref": expected["id"], **{key: expected[key] for key in ("observation_field", "operator", "expected_value")},
        **{key: policy[key] for key in ("requirement_ref", "main_case", "control_case")},
        "observation_stage": "observe.original.after_replay", "required_predecessor_stage": "observe.j2",
        "dispatch_qualified": False, "baseline_sha": baseline, "candidate_sha": candidate,
    }
    binding = {"authority": "GITHUB_APP_PHASE_PLAN_QA_REVIEW", "run_id": run,
        "tenant_id": task["tenant_id"], "project_id": task["project_id"],
        "source": source, "plan_binding_sha256": digest(basis), "plan": plan, "baseline_sha": baseline, "candidate_sha": candidate}
    approved = {"status": "GITHUB_PR_PHASE_NATIVE_APPROVAL_CURRENT", "approval_current_status": "APPROVED_FOR_ADMISSION",
        "reviewer_actor_id": "qa:approved", "review_id": "c" * 64, "decision_command_id": str(uuid4()),
        "approval_binding_sha256": "f" * 64, "execution_authorized": False, "final_eligible": False, "release_authorized": False,
        "draft": {"binding": binding, "binding_digest": digest(binding),
                  "native_source": {"product_id": "evid-support", "plan_basis": basis,
                                    "repository_url": "https://github.com/example/evid-support.git"}}}
    phase = {"run_id": run, "baseline_sha": baseline, "candidate_sha": candidate, "actor_ref": "runtime:operator"}
    return approved, phase, {"accepted_plan_digest": digest(basis), "bundle_digest": bundle}


class GitHubReplayApprovalTests(TestCase):
    def test_archive_replays_exact_original_approval_but_never_restores_dispatch(self):
        approved, phase, configured = approved_replay()
        active = bind_github_replay_plan(approved, phase, configured, "c" * 64)
        archived = {**approved, "status": "GITHUB_PR_PHASE_NATIVE_APPROVAL_HISTORICAL", "approval_current_status": "REVOKED"}
        restored = bind_github_replay_plan(archived, phase, configured, "c" * 64, historical=True)
        self.assertEqual(restored["binding_digest"], active["binding_digest"])
        self.assertEqual(restored["binding"], active["binding"])
        self.assertEqual(active["binding"]["product_binding"]["candidate"]["tree"], "e" * 40)
        with self.assertRaisesRegex(PermitError, "GITHUB_R6_REPLAY_APPROVAL_SCOPE_MISMATCH"):
            bind_github_replay_plan(archived, phase, configured, "c" * 64)

    def test_other_stage_or_legacy_observation_cannot_borrow_the_approved_plan(self):
        approved, phase, configured = approved_replay()
        for patch in ({"observation_field": "new_job_created"}, {"required_predecessor_stage": "observe.j1"},
                      {"observation_stage": "retry"}, {"main_case": "before_reevaluation"},
                      {"fixture_digest": "0" * 64}, {"expected_value": "false"}):
            with self.subTest(patch=patch):
                wrong = deepcopy(approved)
                draft = wrong["draft"]
                draft["binding"]["plan"].update(patch)
                draft["binding_digest"] = digest(draft["binding"])
                with self.assertRaisesRegex(PermitError, "GITHUB_R6_REPLAY_PLAN_SCOPE_MISMATCH"):
                    bind_github_replay_plan(wrong, phase, configured, "c" * 64)

    def test_other_pr_and_same_tree_relabelled_candidate_are_denied(self):
        approved, phase, configured = approved_replay()
        for changed in ({**phase, "candidate_sha": "4" * 40}, {**phase, "actor_ref": approved["reviewer_actor_id"]}):
            with self.assertRaisesRegex(PermitError, "GITHUB_R6_REPLAY_APPROVAL_SCOPE_MISMATCH"):
                bind_github_replay_plan(approved, changed, configured, "c" * 64)
        wrong = deepcopy(approved)
        draft = wrong["draft"]
        basis = draft["native_source"]["plan_basis"]
        basis["task"]["source"]["pull_request"] = 9
        draft["binding"]["source"] = basis["task"]["source"]
        draft["binding"]["plan_binding_sha256"] = digest(basis)
        draft["binding_digest"] = digest(draft["binding"])
        with self.assertRaisesRegex(PermitError, "GITHUB_R6_REPLAY_APPROVAL_SCOPE_MISMATCH"):
            bind_github_replay_plan(wrong, phase, configured, "c" * 64)
